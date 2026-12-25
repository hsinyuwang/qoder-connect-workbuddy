#!/usr/bin/env node
/**
 * Print the CHANGELOG section for one version (used as GitHub Release body).
 *
 *   node scripts/changelog.mjs 0.2.10 > release-notes.md
 *
 * Falls back to a one-line title when the version has no CHANGELOG heading.
 */
import { readFileSync } from 'node:fs'

const version = (process.argv[2] ?? '').trim()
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
if (body === '') body = `qoder-connect-workbuddy v${version || 'unknown'}`
process.stdout.write(`${body}\n`)
