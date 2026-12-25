#!/usr/bin/env node
/**
 * Zero-dependency build: strip TypeScript types with Node's built-in
 * `module.stripTypeScriptTypes()` (transform mode, which also handles the one
 * parameter-property constructor in upstream.ts) and rewrite `.ts` import
 * specifiers to `.js`.
 *
 * Usage: node scripts/build.mjs [--check]
 *   --check  verify lib/ is in sync with src/ without writing (exit 1 when stale)
 *
 * Requires Node >= 22.13 to BUILD (the tool API); the emitted lib/*.js runs on
 * any supported Node runtime (>= 20.3).
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const srcDir = join(root, 'src')
const libDir = join(root, 'lib')
const check = process.argv.includes('--check')

const files = (await readdir(srcDir)).filter(name => name.endsWith('.ts')).sort()
if (files.length === 0) {
  console.error('build: no .ts files under src/')
  process.exit(1)
}

let stale = 0
if (!check) {
  await rm(libDir, { recursive: true, force: true })
  await mkdir(libDir, { recursive: true })
}

for (const name of files) {
  const source = await readFile(join(srcDir, name), 'utf8')
  let code
  try {
    code = stripTypeScriptTypes(source, { mode: 'transform', sourceMap: false, sourceUrl: name })
  } catch (error) {
    console.error(`build: failed to transform ${name}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  // Relative specifiers are written as `./x.ts` in source; the emitted ESM
  // files must import `./x.js`.
  code = code.replace(/(from\s+['"]\.\/[^'"]+)\.ts(['"])/g, '$1.js$2')
  code = code.replace(/(import\(\s*['"]\.\/[^'"]+)\.ts(['"]\s*\))/g, '$1.js$2')
  const outName = name.replace(/\.ts$/, '.js')
  const outPath = join(libDir, outName)
  if (check) {
    const current = existsSync(outPath) ? await readFile(outPath, 'utf8') : ''
    if (current !== code) {
      stale += 1
      console.error(`build --check: ${outName} is stale; run: node scripts/build.mjs`)
    }
  } else {
    await writeFile(outPath, code, 'utf8')
  }
}

if (check) {
  if (stale > 0) process.exit(1)
  console.log(`build --check: lib/ is in sync (${files.length} files)`)
} else {
  console.log(`build: wrote ${files.length} files to lib/`)
}
