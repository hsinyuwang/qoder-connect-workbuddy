#!/usr/bin/env node
/**
 * Qoder SessionStart hook: make sure the local WorkBuddy gateway is running.
 *
 * Spawns `qoder-connect-workbuddy ensure-gateway --quiet` as a detached process
 * and exits immediately (a hook must never block a Qoder session on a network
 * or startup wait). When the gateway is already up the child exits at once.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

try {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const libCli = join(root, 'lib', 'cli.js')
  const srcCli = join(root, 'src', 'cli.ts')
  const args = existsSync(libCli)
    ? [libCli, 'ensure-gateway', '--quiet']
    : ['--experimental-transform-types', '--no-warnings', srcCli, 'ensure-gateway', '--quiet']
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: root,
    env: process.env,
  })
  child.unref()
} catch {
  // A hook failure must not break the session; the MCP server also auto-starts
  // the gateway on its own startup.
}
process.exit(0)
