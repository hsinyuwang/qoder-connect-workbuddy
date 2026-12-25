#!/usr/bin/env node
/**
 * Repository privacy gate: block anything that could identify a real person,
 * account or machine from being committed or published.
 *
 *   node scripts/check-pii.mjs              # scan the working tree
 *   node scripts/check-pii.mjs --stdin      # scan stdin (e.g. a commit message)
 *   node scripts/check-pii.mjs --quiet      # only failures
 *
 * Rules (values written with placeholders like `<you>`, `someone@example.com`,
 * `1XX****XXXX`, `100000000001` are fine):
 *   1. mainland mobile numbers (11 digits starting 1[3-9], full-width normalized)
 *   2. e-mail addresses outside example/test domains
 *   3. personal OS user paths like `C:\Users\...`, `/Users/...`, `/home/...` (pii-allow: rule description)
 *   4. long numeric uin/uid/phone fields next to their names
 *   5. long bearer / sk- style secrets
 *
 * A line can opt out explicitly with `pii-allow` (used only for this scanner's
 * own test text, never for real data).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const args = process.argv.slice(2)
const QUIET = args.includes('--quiet')
const STDIN = args.includes('--stdin')
const root = resolve(import.meta.dirname, '..')

const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', 'dist'])
const SKIP_DIR_PREFIX = ['.tmp']
const TEXT_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.txt', '.mts', '.cmd', '.ps1', '.sh', '.html', '.css'])

const EMAIL_ALLOW = /@(?:example\.(?:com|org|net)|test\.local|localhost)$/iu
const USER_ALLOW = new Set(['you', '<you>', 'public', 'default', 'all users', 'shared', '%username%', 'user', 'username', 'someone', 'currentuser'])

function normalize(text) {
  return text
    .replace(/[\uFF10-\uFF19]/gu, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\u200B-\u200D\uFEFF\u2060]/gu, '')
}

const RULES = [
  {
    name: 'mainland-mobile',
    test: line => [...line.matchAll(/(?<![0-9A-Za-z])1[3-9][0-9]{9}(?![0-9A-Za-z])/gu)].map(match => match[0]),
  },
  {
    name: 'email',
    test: line => [...line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu)]
      .map(match => match[0])
      .filter(value => !EMAIL_ALLOW.test(value)),
  },
  {
    name: 'personal-path',
    test: line => {
      const out = []
      for (const match of line.matchAll(/[A-Za-z]:[\\/]Users[\\/]([^\\/\s"'`]+)/gu)) {
        if (!USER_ALLOW.has(match[1].toLowerCase())) out.push(match[0])
      }
      for (const match of line.matchAll(/\/(?:Users|home)\/([^/\s"'`]+)/gu)) {
        if (!USER_ALLOW.has(match[1].toLowerCase())) out.push(match[0])
      }
      return out
    },
  },
  {
    name: 'account-number',
    test: line => [...line.matchAll(/(?:uin|Uin|UIN|uid|Uid|phoneNumber)["'\s:=]+([0-9]{8,})/gu)].map(match => match[0]),
  },
  {
    name: 'secret',
    test: line => [
      ...line.matchAll(/\bBearer\s+[A-Za-z0-9._~+/-]{30,}=*/gu),
      ...line.matchAll(/\bsk-[A-Za-z0-9_-]{20,}/gu),
    ].map(match => match[0]),
  },
]

function scanText(text, label) {
  const findings = []
  const lines = normalize(text).split(/\r?\n/)
  lines.forEach((line, index) => {
    if (line.includes('pii-allow')) return
    for (const rule of RULES) {
      for (const hit of rule.test(line)) {
        const preview = hit.length > 24 ? `${hit.slice(0, 10)}…${hit.slice(-4)}` : hit
        findings.push({ label, line: index + 1, rule: rule.name, preview })
      }
    }
  })
  return findings
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (SKIP_DIR_PREFIX.some(prefix => entry.name.startsWith(prefix))) continue
      walk(join(dir, entry.name), files)
      continue
    }
    const path = join(dir, entry.name)
    const ext = extname(entry.name).toLowerCase()
    const base = entry.name.toLowerCase()
    const isDotText = ['.gitignore', '.mcp.json', 'license'].includes(base)
    if (!TEXT_EXT.has(ext) && !isDotText) continue
    files.push(path)
  }
  return files
}

let findings = []
if (STDIN) {
  const text = readFileSync(0, 'utf8')
  findings = scanText(text, '<stdin>')
} else {
  for (const file of walk(root)) {
    let text
    try {
      if (statSync(file).size > 2 * 1024 * 1024) continue
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    findings.push(...scanText(text, relative(root, file).replace(/\\/gu, '/')))
  }
}

if (findings.length === 0) {
  if (!QUIET) console.log(`check-pii: clean${STDIN ? '' : ` (${walk(root).length} files scanned)`}`)
  process.exit(0)
}
for (const finding of findings) {
  console.error(`PII? ${finding.label}:${finding.line} [${finding.rule}] ${finding.preview}`)
}
console.error(`check-pii: ${findings.length} potential leak(s) found`)
process.exit(1)
