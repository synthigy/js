// E2E: the raw watch layer against a real engine — record and relation events, op filters, lifecycle,
// one SSE shared by many watches. Needs a scratch engine; see test/support/live.js for the env.
// Run: node --test test/e2e/watch.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { newXid, eq, in_, like } from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, record, sleep, until, tag, proxy } from '../support/live.js'

const T = tag('watch')

describe('watch — live record and relation events', { skip }, () => {
  let c
  let me

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    me = (await c.whoami()).xid
  })

  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    await c.purge('movie_actor', { name: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('a record\'s insert, update and delete arrive with the delta contract', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()

    await c.sync('movie', { xid: x, title: `${T}-contract`, release_year: 1990 })
    await c.stack('movie', { xid: x, release_year: 1991 })
    await c.purge('movie', { xid: eq(x) })
    await rec.wait((e) => e.type === 'record/delete')
    w.close()

    assert.deepEqual(rec.types(), ['record/insert', 'record/update', 'record/delete'])
    const [ins, upd, del] = rec.events

    assert.equal(ins.record, x)
    assert.equal(ins.after.title, `${T}-contract`)
    assert.equal(ins.after.release_year, 1990)
    assert.equal(ins.before, undefined, 'an insert has no before')
    assert.ok(ins.changed.includes('title') && ins.changed.includes('release_year'))

    assert.equal(upd.before.release_year, 1990)
    assert.equal(upd.after.release_year, 1991)
    assert.ok(upd.changed.includes('release_year'))
    assert.ok(!upd.changed.includes('title'), 'an attribute that did not change is not listed')

    assert.equal(del.before.title, `${T}-contract`, 'a delete carries the last state')
    assert.equal(del.after, undefined, 'a delete has no after')

    for (const ev of rec.events) {
      assert.match(ev.ts, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/, 'ts is an ISO instant')
      assert.ok(ev.txid, 'txid is present')
      assert.equal(ev.actor, me, 'the actor is the writer')
      assert.equal(typeof ev.request, 'string')
    }
    assert.ok(rec.events[0].ts <= rec.events[1].ts && rec.events[1].ts <= rec.events[2].ts, 'events are in write order')
    assert.notEqual(ins.request, upd.request, 'each request has its own id')
  })

  it('an event\'s request id is the id the write\'s own response carried', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    const [res] = await c.exec([{ op: 'sync', entity: 'movie', data: { xid: x, title: `${T}-req`, release_year: 1 } }])
    const ev = await rec.wait((e) => e.type === 'record/insert')
    w.close()
    assert.ok(res._requestId)
    assert.equal(ev.request, res._requestId)
    await c.purge('movie', { xid: eq(x) })
  })

  it('ops narrows what a watch receives: update only, then insert and delete only', async () => {
    const x = newXid()
    const ctrl = newXid()
    await c.sync('movie', { xid: ctrl, title: `${T}-ctrl-ops`, release_year: 0 })
    const onlyUpdate = c.watch({ records: [x, ctrl], ops: ['update'] })
    const insertDelete = c.watch({ records: [x, ctrl], ops: ['insert', 'delete'] })
    const a = record(onlyUpdate)
    const b = record(insertDelete)
    await Promise.all([onlyUpdate.subscribed(), insertDelete.subscribed()])

    await c.sync('movie', { xid: x, title: `${T}-ops`, release_year: 1 })
    await c.stack('movie', { xid: x, release_year: 2 })
    await c.purge('movie', { xid: eq(x) })
    await c.stack('movie', { xid: ctrl, release_year: 9 })
    await a.wait((e) => e.record === ctrl)
    await b.wait((e) => e.type === 'record/delete')
    await sleep(150)
    onlyUpdate.close()
    insertDelete.close()

    assert.deepEqual(a.events.filter((e) => e.record === x).map((e) => e.type), ['record/update'])
    assert.deepEqual(b.events.filter((e) => e.record === x).map((e) => e.type), ['record/insert', 'record/delete'])
    assert.ok(b.events.every((e) => e.type !== 'record/update'), 'the update never reached the insert+delete watch')
    await c.purge('movie', { xid: eq(ctrl) })
  })

  it('a watch sees its own records only', async () => {
    const mine = newXid()
    const other = newXid()
    const w = c.watch({ records: [mine] })
    const rec = record(w)
    await w.subscribed()
    await c.sync('movie', { xid: other, title: `${T}-other`, release_year: 1 })
    await c.sync('movie', { xid: mine, title: `${T}-mine`, release_year: 1 })
    await rec.wait((e) => e.record === mine)
    await sleep(150)
    w.close()
    assert.deepEqual([...new Set(rec.events.map((e) => e.record))], [mine])
    await c.purge('movie', { xid: in_([mine, other]) })
  })

  it('watches that share one stream each get their own records only', async () => {
    const [a, b] = [newXid(), newXid()]
    const [wa, wb] = [c.watch({ records: [a] }), c.watch({ records: [b] })]
    const [ra, rb] = [record(wa), record(wb)]
    await Promise.all([wa.subscribed(), wb.subscribed()])
    await c.sync('movie', [{ xid: a, title: `${T}-share-a`, release_year: 1 }, { xid: b, title: `${T}-share-b`, release_year: 1 }])
    await c.stack('movie', { xid: a, release_year: 2 })
    await c.stack('movie', { xid: b, release_year: 3 })
    await ra.wait((e) => e.type === 'record/update')
    await rb.wait((e) => e.type === 'record/update')
    await sleep(150)
    wa.close()
    wb.close()
    assert.deepEqual([...new Set(ra.events.map((e) => e.record))], [a])
    assert.deepEqual([...new Set(rb.events.map((e) => e.record))], [b])
    assert.equal(ra.events.length, 2)
    assert.equal(rb.events.length, 2)
  })

  it('link and unlink reach both ends, each from its own side', async () => {
    const movie = newXid()
    const actor = newXid()
    await c.sync('movie_actor', { xid: actor, name: `${T}-actor`, birth_year: 1950 })
    await c.sync('movie', { xid: movie, title: `${T}-link`, release_year: 1 })
    const wm = c.watch({ records: [movie] })
    const wa = c.watch({ records: [actor] })
    const rm = record(wm)
    const ra = record(wa)
    await Promise.all([wm.subscribed(), wa.subscribed()])

    await c.stack('movie', { xid: movie, actors: [{ xid: actor }] })
    const linkM = await rm.wait((e) => e.type === 'relation/link')
    const linkA = await ra.wait((e) => e.type === 'relation/link')
    assert.deepEqual(linkM.data, [movie, actor], 'from the movie, the first end is the movie')
    assert.deepEqual(linkA.data, [actor, movie], 'from the actor, the first end is the actor')
    assert.ok(linkM.txid && linkM.ts && linkM.actor === me)

    await c.slice('movie', { xid: eq(movie) }, { actors: [{ args: { xid: eq(actor) } }] })
    const unM = await rm.wait((e) => e.type === 'relation/unlink')
    const unA = await ra.wait((e) => e.type === 'relation/unlink')
    assert.deepEqual(unM.data, [movie, actor])
    assert.deepEqual(unA.data, [actor, movie])
    wm.close()
    wa.close()
    assert.equal((await c.search('movie_actor', { xid: eq(actor) }, ['xid'])).length, 1, 'slice unlinks, it does not delete')
  })

  it('sync replacing a relation set unlinks the dropped member and links the new one', async () => {
    const movie = newXid()
    const [a1, a2] = [newXid(), newXid()]
    await c.sync('movie_actor', [{ xid: a1, name: `${T}-r1` }, { xid: a2, name: `${T}-r2` }])
    await c.sync('movie', { xid: movie, title: `${T}-replace`, release_year: 1, actors: [{ xid: a1 }] })
    const w = c.watch({ records: [movie] })
    const rec = record(w)
    await w.subscribed()
    await c.sync('movie', { xid: movie, title: `${T}-replace`, release_year: 1, actors: [{ xid: a2 }] })
    await rec.wait((e) => e.type === 'relation/link')
    await rec.wait((e) => e.type === 'relation/unlink')
    w.close()
    const un = rec.events.find((e) => e.type === 'relation/unlink')
    const ln = rec.events.find((e) => e.type === 'relation/link')
    assert.deepEqual(un.data, [movie, a1])
    assert.deepEqual(ln.data, [movie, a2])
  })

  it('many watches share one event stream; the stream goes when the last one closes', async () => {
    const px = await proxy()
    const client = connect({ endpoint: px.url })
    try {
      const xs = [newXid(), newXid(), newXid()]
      const ws = xs.map((x) => client.watch({ records: [x] }))
      const recs = ws.map(record)
      await Promise.all(ws.map((w) => w.subscribed()))
      assert.equal(px.state.streams, 1, 'three watches, one GET /data/events')

      const server = await client.subscriptions()
      const data = server.subscriptions.find((s) => s.type === 'data')
      assert.deepEqual([...data.records].sort(), [...xs].sort(), 'the engine holds the union of the three')

      ws[0].close()
      await until(async () => {
        const s = (await client.subscriptions()).subscriptions.find((i) => i.type === 'data')
        return s && s.records.length === 2
      })
      await c.sync('movie', { xid: xs[1], title: `${T}-share`, release_year: 1 })
      await recs[1].wait((e) => e.record === xs[1])
      assert.equal(px.state.streams, 1, 'closing one watch does not reopen the stream')

      ws[1].close()
      ws[2].close()
      await until(async () => (await client.subscriptions()).subscriptions.length === 0)
      await c.purge('movie', { xid: eq(xs[1]) })
    } finally {
      client.close()
      px.close()
    }
  })

  it('keepAlive holds the stream open with no watches and a later watch reuses it', async () => {
    const px = await proxy()
    const client = connect({ endpoint: px.url, keepAlive: true })
    try {
      await until(() => px.state.streams === 1)
      const x = newXid()
      const w = client.watch({ records: [x] })
      const rec = record(w)
      await w.subscribed()
      await c.sync('movie', { xid: x, title: `${T}-keep`, release_year: 1 })
      await rec.wait((e) => e.type === 'record/insert')
      w.close()
      await sleep(300)
      const w2 = client.watch({ records: [x] })
      const rec2 = record(w2)
      await w2.subscribed()
      await c.stack('movie', { xid: x, release_year: 2 })
      await rec2.wait((e) => e.type === 'record/update')
      w2.close()
      assert.equal(px.state.streams, 1, 'the stream was never reopened')
      await c.purge('movie', { xid: eq(x) })
    } finally {
      client.close()
      px.close()
    }
  })

  it('two consumers of one watch each get the whole stream', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const one = record(w)
    const two = record(w)
    await w.subscribed()
    await c.sync('movie', { xid: x, title: `${T}-two`, release_year: 1 })
    await c.stack('movie', { xid: x, release_year: 2 })
    await one.count((e) => e.record === x, 2)
    await two.count((e) => e.record === x, 2)
    w.close()
    assert.deepEqual(one.types(), two.types())
    await c.purge('movie', { xid: eq(x) })
  })

  it('close() ends every iterator and later writes reach nobody', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    w.close()
    await rec.pump
    assert.equal(rec.ended, true)
    assert.equal(w.closed, true)
    await c.sync('movie', { xid: x, title: `${T}-closed`, release_year: 1 })
    await sleep(200)
    assert.equal(rec.events.length, 0)
    await c.purge('movie', { xid: eq(x) })
  })

  it('an AbortSignal closes the watch, and an already aborted signal never opens one', async () => {
    const ac = new AbortController()
    const w = c.watch({ records: [newXid()] }, { signal: ac.signal })
    const rec = record(w)
    await w.subscribed()
    ac.abort()
    await rec.pump
    assert.equal(w.closed, true)

    const dead = new AbortController()
    dead.abort()
    const w2 = c.watch({ records: [newXid()] }, { signal: dead.signal })
    assert.equal(w2.closed, true)
  })

  it('once subscribed() resolves, no write is missed (25 fresh watches)', async () => {
    for (let i = 0; i < 25; i++) {
      const x = newXid()
      const w = c.watch({ records: [x] })
      const rec = record(w)
      await w.subscribed()
      await c.sync('movie', { xid: x, title: `${T}-race-${i}`, release_year: i })
      await rec.wait((e) => e.type === 'record/insert' && e.record === x, 5000)
      w.close()
    }
    await c.purge('movie', { title: like(`${T}-race-%`) })
  })

  it('refuses a watch with nothing to watch, and malformed interests, before any request', () => {
    assert.throws(() => c.watch({}), { code: 'EMPTY_INTEREST' })
    assert.throws(() => c.watch({ records: [] }), { code: 'EMPTY_INTEREST' })
    assert.throws(() => c.watch({ records: 'abc' }), { code: 'INVALID_INTEREST' })
    assert.throws(() => c.watch({ records: [newXid()], ops: 'update' }), { code: 'INVALID_INTEREST' })
    assert.throws(() => c.watch({ records: [newXid()] }, { backpressure: 'sometimes' }), TypeError)
  })

  it('a misspelt interest key is refused, not silently ignored', () => {
    assert.throws(() => c.watch({ records: [newXid()], operations: ['update'] }), { code: 'INVALID_INTEREST' })
  })
})
