import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import { isolateEnv, withTempHome } from './helpers.ts'

const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())

function oauthLike(uid: string, overrides: Record<string, unknown> = {}) {
  return {
    accessToken: `access-${uid}`,
    refreshToken: `refresh-${uid}`,
    expiresAtMs: Date.now() + 24 * 3600_000,
    domain: 'www.codebuddy.cn',
    uid,
    nickname: `账号${uid}`,
    ...overrides,
  }
}

test('only plugin-login accounts exist; external auth files and other owners are ignored', async () => {
  const home = await withTempHome()
  try {
    // A readable-looking external auth file configured through the legacy env
    // override must never be scanned by the plugin.
    const external = join(home.dir, 'external-auth.info')
    await writeFile(external, '{"not":"a plugin login"}')
    process.env['WORKBUDDY_AUTH_FILE'] = external

    const store = new WorkBuddyCredentialStore({
      region: 'cn',
      refresh: async () => { throw new Error('refresh should not be called in this test') },
      desktopPath: external,
      authDirs: [home.dir],
    })
    assert.deepEqual(await store.accounts(), [])
    const diagnosed = await store.diagnose()
    assert.equal(diagnosed.failures.length, 0)
    assert.equal(diagnosed.tried.some(path => path.includes('external-auth.info')), false)
    assert.equal(diagnosed.tried.some(path => path.includes('workbuddy-desktop')), false)
    await assert.rejects(() => store.resolve(), /login/iu)

    // Signing in through the plugin makes the account selectable.
    const id = await store.addOAuthAccount(oauthLike('u1'), 'plugin')
    const accounts = await store.accounts()
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]!.id, id)
    assert.equal(accounts[0]!.accountName, '账号u1')
    assert.equal(accounts[0]!.credentialOwner, 'plugin')
    const resolved = await store.resolve()
    assert.equal(resolved.accessToken, 'access-u1')

    // Vault entries that did not come from a plugin sign-in stay invisible.
    await store.addOAuthAccount(oauthLike('u2'), 'import')
    const afterImport = await store.accounts()
    assert.deepEqual(afterImport.map(account => account.id), [id])
    assert.equal((await store.resolve()).accessToken, 'access-u1')
  } finally {
    delete process.env['WORKBUDDY_AUTH_FILE']
    home.restore()
    await home.cleanup()
  }
})
