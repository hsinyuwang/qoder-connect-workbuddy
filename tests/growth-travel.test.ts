import test from 'node:test'
import assert from 'node:assert/strict'
import { advanceTravel, pickTravelLocation, runTravelAll, travelRemainingMs } from '../src/growth-travel.ts'
import { WorkBuddyTravelNoBuddyError, isTravelNoBuddyError, type WorkBuddyTravelStatus } from '../src/upstream.ts'

const location = { id: 7, name: '湖边', sort: 2 }
const status = (patch: Partial<WorkBuddyTravelStatus>): WorkBuddyTravelStatus => ({ state: 'idle', rewardCredit: 0, ...patch })

function ops(overrides: Partial<Parameters<typeof advanceTravel>[1]> = {}) {
  const calls: string[] = []
  return {
    calls,
    value: {
      readStatus: async () => status({ state: 'idle', dailyLimitReached: false }),
      readLocations: async () => [location],
      depart: async () => status({ state: 'traveling', location, arriveAtMs: 5000, serverNowMs: 1000 }),
      claim: async () => ({ rewardCredit: 5 }),
      isNoBuddy: isTravelNoBuddyError,
      ...overrides,
    },
  }
}

test('travel helpers pick lowest sort and compute server-side remaining time', () => {
  assert.deepEqual(pickTravelLocation([{ id: 3, name: 'b', sort: 1 }, { id: 2, name: 'a', sort: 1 }, { id: 1, name: 'c' }]), { id: 2, name: 'a', sort: 1 })
  assert.equal(travelRemainingMs({ arriveAtMs: 5000, serverNowMs: 1000 }), 4000)
  assert.equal(travelRemainingMs({ arriveAtMs: 500 }), undefined)
  assert.equal(typeof isTravelNoBuddyError(new WorkBuddyTravelNoBuddyError()), 'boolean')
})

test('travel state machine: traveling is read-only, idle departs, arrived claims then departs', async () => {
  const traveling = ops({ readStatus: async () => status({ state: 'traveling', location, arriveAtMs: 5000, serverNowMs: 1000 }) })
  const t = await advanceTravel({ accessToken: 't' }, traveling.value)
  assert.equal(t.status, 'traveling')
  assert.equal(t.remainingMs, 4000)
  assert.equal(traveling.calls.length, 0)

  const idle = ops()
  const d = await advanceTravel({ accessToken: 't' }, idle.value)
  assert.equal(d.status, 'departed')
  assert.equal(d.location, '湖边')

  let reads = 0
  const arrived = ops({
    readStatus: async () => (++reads === 1
      ? status({ state: 'arrived', recordId: 9, location })
      : status({ state: 'idle', dailyLimitReached: false })),
  })
  const a = await advanceTravel({ accessToken: 't' }, arrived.value)
  assert.equal(a.status, 'claimed')
  assert.equal(a.credit, 5)

  const limit = ops({ readStatus: async () => status({ state: 'idle', dailyLimitReached: true }) })
  assert.equal((await advanceTravel({ accessToken: 't' }, limit.value)).reason, 'daily-limit-reached')

  const noBuddy = ops({ readStatus: async () => status({ state: 'idle', dailyLimitReached: false }), depart: async () => { throw new WorkBuddyTravelNoBuddyError() } })
  assert.equal((await advanceTravel({ accessToken: 't' }, noBuddy.value)).reason, 'no-active-buddy')

  const unconfirmed = ops({
    readStatus: async () => status({ state: 'arrived', recordId: 9 }),
    claim: async () => undefined,
  })
  const u = await advanceTravel({ accessToken: 't' }, unconfirmed.value)
  assert.equal(u.status, 'failed')
})

test('runTravelAll isolates failures per account and keeps going', async () => {
  let calls = 0
  const deps = {
    ...ops({
      readStatus: async () => status({ state: 'traveling', arriveAtMs: 10, serverNowMs: 5 }),
    }).value,
    credentialFor: async (id: string) => {
      calls += 1
      if (id === 'b') throw new Error('store boom')
      return { accessToken: 't' }
    },
    wait: async () => undefined,
  }
  const rows = await runTravelAll([{ accountId: 'a', accountName: 'A' }, { accountId: 'b', accountName: 'B' }], deps)
  assert.equal(calls, 2)
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.status, 'traveling')
  assert.equal(rows[1]?.status, 'failed')
})
