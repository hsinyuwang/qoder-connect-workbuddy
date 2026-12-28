import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCascadeGuard, pauseFailureMessage } from '../src/cascade-guard.ts'

test('cascade guard escalates confirmed 6004 steps, persists across instances and clears on success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qwb-cascade-'))
  try {
    const path = join(dir, 'cascade.json')
    let now = 1_000_000
    const guard = createCascadeGuard({ path, now: () => now })
    assert.equal(await guard.check('m1'), undefined)

    const first = await guard.limit('m1', 'acc1', 0)
    assert.equal(first.until, now + 5 * 60_000)
    // Duplicate report from the same account does not escalate the open pause.
    assert.equal((await guard.limit('m1', 'acc1', 0)).until, first.until)

    // A new instance (another process) sees the persisted pause.
    const peer = createCascadeGuard({ path, now: () => now + 60_000 })
    const seen = await peer.check('m1')
    assert.equal(seen?.until, first.until)

    // A second account hit inside the window escalates to 10 minutes.
    now += 60_000
    const second = await guard.limit('m1', 'acc2', 0)
    assert.equal(second.until, now + 10 * 60_000)

    // An upstream reset deadline extends the pause.
    const resetAt = now + 3 * 60 * 60_000
    const withReset = await guard.limit('m2', 'acc1', resetAt)
    assert.equal(withReset.until, resetAt)
    assert.equal(withReset.accountReset, resetAt)
    assert.ok(pauseFailureMessage(withReset).includes('[wb-cn-cooldown]'))

    await guard.success('m1')
    assert.equal(await guard.check('m1'), undefined)
    // Reset deadlines survive a success (only the model-wide pause closes).
    assert.equal((await guard.check('m2', 'acc1'))?.until, resetAt)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cascade guard can be reset and tolerates corrupt state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qwb-cascade-'))
  try {
    const path = join(dir, 'cascade.json')
    let now = 1_000_000
    const guard = createCascadeGuard({ path, now: () => now })
    await guard.limit('m', 'a', 0)
    await guard.reset()
    assert.equal(await guard.check('m'), undefined)
    // Corrupt JSON behaves as empty state instead of throwing.
    const { writeFile } = await import('node:fs/promises')
    await writeFile(path, '{broken', 'utf8')
    assert.equal(await guard.check('m'), undefined)
    now += 1
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
