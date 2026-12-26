#!/usr/bin/env node
/**
 * Zero-dependency build: strip TypeScript types with Node's built-in
 * `module.stripTypeScriptTypes()` (transform mode, which also handles the one
 * parameter-property constructor in upstream.ts) and rewrite `.ts` import
 * specifiers to `.js`. Mirrors the full `src/` directory tree (including
 * sub-directories such as `src/panel/`) into `lib/`.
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
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const srcDir = join(root, 'src')
const libDir = join(root, 'lib')
const check = process.argv.includes('--check')

async function collectSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await collectSources(full))
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full)
  }
  return files
}

const sources = (await collectSources(srcDir)).sort((a, b) => a.localeCompare(b))
if (sources.length === 0) {
  console.error('build: no .ts files under src/')
  process.exit(1)
}

let stale = 0
if (!check) {
  await rm(libDir, { recursive: true, force: true })
  await mkdir(libDir, { recursive: true })
}

for (const fullPath of sources) {
  const relativePath = relative(srcDir, fullPath).split(sep).join('/')
  const source = await readFile(fullPath, 'utf8')
  let code
  try {
    code = stripTypeScriptTypes(source, { mode: 'transform', sourceMap: false, sourceUrl: relativePath })
  } catch (error) {
    console.error(`build: failed to transform ${relativePath}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  // Relative specifiers are written as `./x.ts` / `../x.ts`; the emitted ESM
  // files must import `.js`.
  code = code.replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2')
  code = code.replace(/(import\(\s*['"]\.{1,2}\/[^'"]+)\.ts(['"]\s*\))/g, '$1.js$2')
  const outRelative = relativePath.replace(/\.ts$/, '.js')
  const outPath = join(libDir, ...outRelative.split('/'))
  if (check) {
    const current = existsSync(outPath) ? await readFile(outPath, 'utf8') : ''
    if (current !== code) {
      stale += 1
      console.error(`build --check: lib/${outRelative} is stale; run: node scripts/build.mjs`)
    }
  } else {
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, code, 'utf8')
  }
}

if (check) {
  if (stale > 0) process.exit(1)
  console.log(`build --check: lib/ is in sync (${sources.length} files)`)
} else {
  console.log(`build: wrote ${sources.length} files to lib/`)
}
