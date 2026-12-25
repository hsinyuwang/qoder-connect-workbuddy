#!/usr/bin/env node
/**
 * Run every tests/*.test.ts file in its own foreground Node process.
 *
 * Why not `node --test tests/*.test.ts`? The built-in runner spawns each file
 * with piped stdio; some confined environments deny pipes between processes.
 * Running each file directly keeps node:test's in-process harness while the
 * launcher only uses inherited stdio.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testsDir = join(root, 'tests')
const files = readdirSync(testsDir).filter(name => name.endsWith('.test.ts')).sort()
if (files.length === 0) {
  console.error('run-tests: no tests/*.test.ts found')
  process.exit(1)
}
const nodeArgs = ['--experimental-transform-types', '--no-warnings']
let failed = 0
for (const file of files) {
  console.log(`\n=== ${file} ===`)
  const result = spawnSync(process.execPath, [...nodeArgs, join(testsDir, file)], { cwd: root, stdio: 'inherit', env: process.env })
  if (result.status !== 0) {
    failed += 1
    console.error(`FAILED: ${file} (exit ${result.status ?? 'signal'})`)
  }
}
console.log(`\nrun-tests: ${files.length - failed}/${files.length} test files passed`)
process.exit(failed === 0 ? 0 : 1)
