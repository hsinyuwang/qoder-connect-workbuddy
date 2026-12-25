#!/usr/bin/env node
/**
 * Print the CHANGELOG section for one version (used as GitHub Release body).
 *
 *   node scripts/changelog.mjs 0.2.10 > release-notes.md
 *   node scripts/changelog.mjs 0.2.10 --strict   # fail if the section is missing
 *   node scripts/changelog.mjs 0.2.10 --check    # exit 0/1 only (CI gate)
 *
 * Without --strict it falls back to a one-line title when the version has no
 * CHANGELOG heading. Release builds pass --strict so a forgotten entry fails
 * the workflow instead of publishing a Release with only a title.
 */
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const strict = args.includes('--strict')
const checkOnly = args.includes('--check')
const version = (args.find(arg => !arg.startsWith('--')) ?? '').trim()
const text = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
const lines = text.split(/\r?\n/)
let body = ''
if (version !== '') {
  const start = lines.findIndex(line => line.trim() === `## ${version}`)
  if (start >= 0) {
    const rest = lines.slice(start + 1)
    const end = rest.findIndex(line => line.startsWith('## '))
    body = rest.slice(0, end === -1 ? undefined : end).join('\n').trim()
  }
}
if (body === '') {
  if (strict || checkOnly) {
    process.stderr.write(`changelog: CHANGELOG.md has no "## ${version || '(missing version)'}" section\n`)
    process.exit(1)
  }
  body = `qoder-connect-workbuddy v${version || 'unknown'}`
}
if (!checkOnly) process.stdout.write(`${body}\n`)
