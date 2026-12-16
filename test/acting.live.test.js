/**
 * Live: /data and /files acting through a session id, and the login sid.
 * Same environment as watch-acting.live.test.js; the files test makes its own two File User users.
 * Run: node --test test/acting.live.test.js
 */
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { createClient, newXid } from '../src/index.js'
import { seedSession } from './support/live.js'

const env = process.env
const ENDPOINT = env.SYNTHIGY_ACTING_TEST_ENDPOINT
const ALICE = env.SYNTHIGY_ACTING_TEST_ALICE
const BOB = env.SYNTHIGY_ACTING_TEST_BOB
const skip = !ENDPOINT ? 'Set SYNTHIGY_ACTING_TEST_ENDPOINT, the client and the ALICE/BOB xids' : false

describe('acting through a session', { skip }, () => {
  const c = skip ? null : createClient({
    endpoint: ENDPOINT, clientId: env.SYNTHIGY_ACTING_TEST_CLIENT_ID, clientSecret: env.SYNTHIGY_ACTING_TEST_CLIENT_SECRET,
  })
  after(() => c?.close())

  it('a seeded session acts as its user: whoami through it is that user', async () => {
    const sa = await seedSession(c, ALICE)
    const sb = await seedSession(c, { xid: BOB })
    assert.notEqual(sa, sb)
    assert.equal((await c.whoami({ actingSession: sa })).xid, ALICE)
    assert.equal((await c.whoami({ actingSession: sb })).xid, BOB)
    const own = await c.whoami()
    assert.ok(![ALICE, BOB].includes(own.xid))
    assert.equal(own.client.may_act, true)
  })

  it('every /data verb forwards the sid', async () => {
    const sa = await seedSession(c, ALICE)
    const as = { actingSession: sa }
    assert.equal((await c.whoami(as)).xid, ALICE)
    assert.ok((await c.search('OAuth Session', {}, ['xid'])).length > 0, 'as itself the client reads sessions')
    assert.equal((await c.search('OAuth Session', {}, ['xid'], as).catch((e) => e)).code, 'ENTITY_FORBIDDEN',
      'search ran as alice, who has no grant on OAuth Session')
    const [r] = await c.exec([{ op: 'whoami' }], as)
    assert.equal(r.data.xid, ALICE)
  })

  it('files act as the session\'s user', async () => {
    const [fileUser] = await c.search('user_role', { name: { _eq: 'File User' } }, ['xid'])
    const [owner, other] = [newXid(), newXid()]
    await c.sync('user', [owner, other].map((xid, i) => ({ xid, name: `acting-files-${i}-${xid}`, type: 'PERSON', active: true, roles: [{ xid: fileUser.xid }] })))
    const sa = await seedSession(c, owner)
    const sb = await seedSession(c, other)
    const top = `/acting-${Date.now()}/`
    await c.files.folder(top)
    await c.files.share(top, 'write', { users: [owner] })
    const file = await c.files.put(`${top}a.txt`, new TextEncoder().encode('hello'), { actingSession: sa })
    assert.ok(file.xid)
    const info = await c.files.info(file.xid, { actingSession: sa })
    assert.equal(info?.xid, file.xid)
    assert.equal(await c.files.info(file.xid, { actingSession: sb }), null)
    await c.files.delete(file, { actingSession: sa })
    await c.files.delete(top)
    for (const xid of [owner, other]) await c.delete('user', { xid })
  })

  it('an unknown or foreign session is refused with its code', async () => {
    await assert.rejects(c.whoami({ actingSession: 'no-such-sid' }), (e) => e.code === 'SESSION_NOT_FOUND' && e.category === 'auth')
  })
})
