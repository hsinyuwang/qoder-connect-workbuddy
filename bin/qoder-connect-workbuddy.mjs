#!/usr/bin/env node
/**
 * Portable bin wrapper for `qoder-connect-workbuddy`.
 * Node >= 22.6 can also run `lib/cli.js` directly; this launcher keeps the
 * package runnable from the Qoder plugin `bin/` as well.
 */
import('../lib/cli.js').catch(error => {
  process.stderr.write(`qoder-connect-workbuddy: failed to load lib/cli.js (run "node scripts/build.mjs" first): ${error?.message ?? error}\n`)
  process.exit(1)
})
