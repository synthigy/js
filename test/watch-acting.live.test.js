/**
 * Live: a watch acting through a session id.
 *
 * Needs a confidential SUPERUSER client allowed client_credentials and linked to the
 * Synthigy API, a second such client, and two ordinary users:
 *   SYNTHIGY_ACTING_TEST_ENDPOINT
 *   SYNTHIGY_ACTING_TEST_CLIENT_ID  SYNTHIGY_ACTING_TEST_CLIENT_SECRET
 *   SYNTHIGY_ACTING_TEST_OTHER_ID   SYNTHIGY_ACTING_TEST_OTHER_SECRET   (the second client)
 *   SYNTHIGY_ACTING_TEST_ALICE      SYNTHIGY_ACTING_TEST_BOB   (ordinary user xids)
 * and the guarded Project Management model (examples/datasets/project-management@0.2.2) with
 * Hiring Plan (owner alice) and Mobile App (owner bob, alice a member): bob reads Mobile App and, as its manager, Website Relaunch (the example seed).
 * Run: node --test test/watch-acting.live.test.js
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '../src/index.js'
import { seedSession } from './support/live.js'

const env = process.env
const ENDPOINT = env.SYNTHIGY_ACTING_TEST_ENDPOINT
const ALICE = env.SYNTHIGY_ACTING_TEST_ALICE
const BOB = env.SYNTHIGY_ACTING_TEST_BOB
const skip = !ENDPOINT ? 'Set SYNTHIGY_ACTING_TEST_ENDPOINT, the client and the ALICE/BOB xids' : false

async function until(check, ms = 10000) {
  for (const t = Date.now(); Date.now() - t < ms; await new Promise((r) => setTimeout(r, 100))) {
    if (check()) return true
  }
  return check()
}

describe('a watch acting through a session', { skip }, () => {
  const c = skip ? null : createClient({
    endpoint: ENDPOINT, clientId: env.SYNTHIGY_ACTING_TEST_CLIENT_ID, clientSecret: env.SYNTHIGY_ACTING_TEST_CLIENT_SECRET,
  })
  const watches = []
  after(() => { watches.forEach((w) => w.close()); c?.close() })

  const poke = (xid) => c.exec([{
    op: 'stack', entity: 'Project', data: { xid, description: `poke ${Date.now()}` },
  }])
  let hiring, mobile
  before(async () => {
    const rows = await c.query('@search list\nproject\n  xid\n  name')
    hiring = rows.find((r) => r.name === 'Hiring Plan').xid
    mobile = rows.find((r) => r.name === 'Mobile App').xid
  })

  it('delivers the session record\'s changes as signals, without row values', async () => {
    const sid = await seedSession(c, BOB)
    const w = c.watch({ records: [mobile], actingSession: sid })
    watches.push(w)
    const events = []
    ;(async () => { for await (const e of w.events) events.push(e) })().catch(() => {})
    await w.subscribed()
    await poke(mobile)
    assert.ok(await until(() => events.some((e) => e.record === mobile)), 'the change reaches the watch')
    const e = events.find((x) => x.record === mobile)
    assert.equal(e.before, undefined)
    assert.equal(e.after, undefined)
  })

  it('an acting watch on the same client leaves the client\'s own watches their values', async () => {
    const acted = await seedSession(c, BOB)
    const acting = c.watch({ records: [mobile], actingSession: acted })
    const own = c.watch({ records: [hiring] })
    watches.push(acting, own)
    const a = [], o = []
    ;(async () => { for await (const e of acting.events) a.push(e) })().catch(() => {})
    ;(async () => { for await (const e of own.events) o.push(e) })().catch(() => {})
    await acting.subscribed()
    await own.subscribed()
    await poke(hiring)
    assert.ok(await until(() => o.some((e) => e.record === hiring)), 'the own watch gets the change')
    assert.ok(o.find((e) => e.record === hiring).after, 'the own watch keeps its row values')
    await poke(mobile)
    assert.ok(await until(() => a.some((e) => e.record === mobile)), 'the acting watch gets the change')
    assert.ok(a.every((e) => e.after === undefined && e.before === undefined), 'the acting watch gets no row values')
  })

  it('drops records the session\'s user cannot read, says why, and keeps the rest', async () => {
    const sid = await seedSession(c, BOB)
    const w = c.watch({ records: [mobile, hiring], actingSession: sid })
    watches.push(w)
    const seen = []
    ;(async () => { for await (const e of w.events) seen.push(e) })().catch(() => {})
    await w.subscribed()
    assert.ok(await until(() => seen.some((e) => e.type === 'records/unreadable')), 'an unreadable sentinel arrives')
    const dropped = seen.find((e) => e.type === 'records/unreadable')
    assert.equal(dropped.code, 'RECORD_NOT_READABLE')
    assert.deepEqual(dropped.records, [hiring])
    assert.equal(w.closed, false)
    await poke(mobile)
    assert.ok(await until(() => seen.some((e) => e.record === mobile)), 'the readable record still delivers')
  })

  it('a session that is already dead ends its own watch and leaves the others\' union alone', async () => {
    const live = await seedSession(c, BOB)
    const dead = await seedSession(c, ALICE)
    await c.exec([{ op: 'stack', entity: 'OAuth Session', data: { xid: dead, active: false } }])
    const a = c.watch({ records: [mobile], actingSession: live })
    const b = c.watch({ records: [hiring], actingSession: dead })
    watches.push(a, b)
    const seenA = [], seenB = []
    ;(async () => { for await (const e of a.events) seenA.push(e) })().catch(() => {})
    ;(async () => { for await (const e of b.events) seenB.push(e) })().catch(() => {})
    await a.subscribed()
    assert.ok(await until(() => seenB.some((e) => e.type === 'session/ended' && e.code === 'SESSION_INACTIVE')))
    assert.equal(b.closed, true)
    await poke(mobile)
    assert.ok(await until(() => seenA.some((e) => e.record === mobile)), 'the other session keeps delivering')
    assert.ok(!seenA.some((e) => e.type === 'subscription/rejected'))
  })

  it('a session of another client is refused', async () => {
    const sid = await seedSession(c, ALICE)
    const other = createClient({
      endpoint: ENDPOINT, clientId: env.SYNTHIGY_ACTING_TEST_OTHER_ID, clientSecret: env.SYNTHIGY_ACTING_TEST_OTHER_SECRET,
    })
    try {
      await assert.rejects(other.whoami({ actingSession: sid }), (e) => e.code === 'SESSION_CLIENT_MISMATCH')
    } finally { other.close() }
  })
})
