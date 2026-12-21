import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { WatchMultiplexer, Watch, WatchError, CoalesceBuffer, Backfill, foldHistory, SchemaWatch } from '../src/watch.js'
import { SynthigyError } from '../src/index.js'

const rec = (record, after, changed) => ({ type: 'record/update', record, after, changed })

// These frames are the EXACT shapes the live server emits on /data/events
// (captured from a running server). Records are FAT (record-xid + before/after,
// snake_case attr names); relations are THIN (data:[subscribed, other]); the
// coalesced pokes are entity/touched + relation/touched. This suite covers the
// _shape transform, the _dispatch guards, and the Watch._matches filter — ~1.4k
// lines of the SDK's hardest code that previously had no dedicated unit test.

// A multiplexer with schema:false uses no client and opens no SSE — so _shape
// runs in isolation. resolver is null → before/after pass through verbatim.
const mux = () => new WatchMultiplexer({}, { schema: false })

describe('WatchMultiplexer._shape', () => {
  test('record/insert → record + after + changed, no before', async () => {
    const ev = await mux()._shape({
      type: 'record/insert', 'record-xid': 'u-1',
      after: { name: 'Alice', release_year: 1995 },
      ts: 't', txid: 1, actor: 'a-1', request: null, tenant: 'T', scope: null,
    })
    assert.equal(ev.type, 'record/insert')
    assert.equal(ev.record, 'u-1')
    assert.deepEqual(ev.after, { name: 'Alice', release_year: 1995 })
    assert.equal(ev.before, undefined)
    assert.deepEqual(ev.changed, ['name', 'release_year'])
    // provenance carried through
    assert.deepEqual(
      { ts: ev.ts, txid: ev.txid, actor: ev.actor, tenant: ev.tenant, scope: ev.scope },
      { ts: 't', txid: 1, actor: 'a-1', tenant: 'T', scope: null },
    )
    // server never sends an entity name / element on record deltas
    assert.equal(ev.entity, undefined)
    assert.equal(ev.element, undefined)
  })

  test('record/update → changed lists ONLY the keys that differ', async () => {
    const ev = await mux()._shape({
      type: 'record/update', 'record-xid': 'u-1',
      before: { name: 'Jumanji', release_year: 1995 },
      after: { name: 'Jumanji *', release_year: 1995 },
      ts: 't', txid: 2,
    })
    assert.equal(ev.record, 'u-1')
    assert.deepEqual(ev.changed, ['name'], 'release_year unchanged → excluded')
    assert.deepEqual(ev.before, { name: 'Jumanji', release_year: 1995 })
    assert.deepEqual(ev.after, { name: 'Jumanji *', release_year: 1995 })
  })

  test('record/delete → before only, changed = keys of before', async () => {
    const ev = await mux()._shape({
      type: 'record/delete', 'record-xid': 'r-1', before: { name: 'Admin' }, ts: 't',
    })
    assert.equal(ev.record, 'r-1')
    assert.deepEqual(ev.before, { name: 'Admin' })
    assert.equal(ev.after, undefined)
    assert.deepEqual(ev.changed, ['name'])
  })

  test('before/after keys pass through VERBATIM (snake_case leak — keyFormat is not applied)', async () => {
    const ev = await mux()._shape({
      type: 'record/insert', 'record-xid': 'm-1', after: { release_year: 2001 }, ts: 't',
    })
    // Documents the current contract: _shape does NOT kebab/camel delta keys,
    // so `release_year` leaks even though /data returns `release-year`.
    assert.deepEqual(Object.keys(ev.after), ['release_year'])
  })

  test('relation/link → data tuple, no record field', async () => {
    const ev = await mux()._shape({
      type: 'relation/link', data: ['u-1', 'm-9'], ts: 't', txid: 3, actor: 'a-1',
    })
    assert.equal(ev.type, 'relation/link')
    assert.deepEqual(ev.data, ['u-1', 'm-9'])
    assert.equal(ev.record, undefined)
    assert.equal(ev.txid, 3)
  })

  test('relation/unlink → data tuple', async () => {
    const ev = await mux()._shape({ type: 'relation/unlink', data: ['u-1', 'm-9'], ts: 't' })
    assert.equal(ev.type, 'relation/unlink')
    assert.deepEqual(ev.data, ['u-1', 'm-9'])
  })

  test('entity/touched → {type, entity, ts} only (coalesced poke, no provenance)', async () => {
    const ev = await mux()._shape({ type: 'entity/touched', entity: 'Movie', ts: 't', txid: 9 })
    assert.deepEqual(ev, { type: 'entity/touched', entity: 'Movie', ts: 't' })
  })

  test('relation/touched → {type, relation, ts} only', async () => {
    const ev = await mux()._shape({ type: 'relation/touched', relation: 'Movie.actors', ts: 't' })
    assert.deepEqual(ev, { type: 'relation/touched', relation: 'Movie.actors', ts: 't' })
  })
})

describe('WatchMultiplexer._dispatch guards', () => {
  test('drops envelopes whose type is missing or not track/op shaped', async () => {
    const m = mux()
    const seen = []
    m._watches.add({ _matches: () => true, _pushEvent: (e) => seen.push(e) })
    await m._dispatch({ type: 'garbage' })      // no '/'
    await m._dispatch({ nope: true })           // no type
    await m._dispatch({ type: 42 })             // non-string
    assert.equal(seen.length, 0)
  })

  test('shapes then delivers only to watches whose _matches returns true', async () => {
    const m = mux()
    const yes = []
    const no = []
    m._watches.add({ _matches: () => true, _pushEvent: (e) => yes.push(e) })
    m._watches.add({ _matches: () => false, _pushEvent: (e) => no.push(e) })
    await m._dispatch({ type: 'record/insert', 'record-xid': 'u-1', after: { a: 1 }, ts: 't' })
    assert.equal(yes.length, 1)
    assert.equal(yes[0].record, 'u-1')
    assert.equal(no.length, 0)
  })
})

// Fake mux so a Watch constructs without registering against a live multiplexer
// (no SSE, no client). _matches is a pure function of the interest.
const fakeMux = () => ({ register() {}, unregister() {}, notifyInterestChanged() {} })

describe('Watch._matches (per-watch filter)', () => {
  test('entity/touched honors entityOps against the poke operations', () => {
    const w = new Watch(fakeMux(), { entities: ['movie'], entityOps: ['insert'] })
    const poke = (operations, entity = 'movie') => ({ type: 'entity/touched', entity, operations })
    assert.equal(w._matches(poke(['insert', 'update'])), true)
    assert.equal(w._matches(poke(['update', 'delete'])), false)
    assert.equal(w._matches(poke(undefined)), true, 'a poke naming no operations cannot narrow')
    assert.equal(w._matches(poke(['insert'], 'other')), false)
    const change = new Watch(fakeMux(), { entities: ['movie'], entityOps: ['change'] })
    assert.equal(change._matches(poke(['update'])), true)
    assert.equal(change._matches(poke(['delete'])), false)
  })

  test('record events match by record-xid membership', () => {
    const w = new Watch(fakeMux(), { records: ['u-1', 'u-2'] })
    assert.equal(w._matches({ type: 'record/update', 'record-xid': 'u-1' }), true)
    assert.equal(w._matches({ type: 'record/delete', 'record-xid': 'u-9' }), false)
  })

  test('relation events match on data[0] (the subscribed endpoint) only', () => {
    const w = new Watch(fakeMux(), { records: ['u-1'] })
    assert.equal(w._matches({ type: 'relation/link', data: ['u-1', 'x'] }), true)
    assert.equal(w._matches({ type: 'relation/link', data: ['x', 'u-1'] }), false, 'position 1 does not count')
    assert.equal(w._matches({ type: 'relation/link', data: ['y', 'z'] }), false)
  })

  test('ops filter narrows record events by operation', () => {
    const w = new Watch(fakeMux(), { records: ['u-1'], ops: ['update'] })
    assert.equal(w._matches({ type: 'record/update', 'record-xid': 'u-1' }), true)
    assert.equal(w._matches({ type: 'record/insert', 'record-xid': 'u-1' }), false)
  })

  test('entity/touched matches the entity track by the engine form of the name', () => {
    const w = new Watch(fakeMux(), { entities: ['Movie'] })
    assert.equal(w._matches({ type: 'entity/touched', entity: 'movie' }), true)
    assert.equal(w._matches({ type: 'entity/touched', entity: 'User' }), false)
  })

  test('an empty interest throws EMPTY_INTEREST', () => {
    assert.throws(() => new Watch(fakeMux(), {}), (e) => e instanceof WatchError && e.code === 'EMPTY_INTEREST')
    assert.throws(() => new Watch(fakeMux(), { records: [] }), (e) => e instanceof WatchError && e.code === 'EMPTY_INTEREST')
  })

  test('a watch under a session may hold no records', () => {
    const w = new Watch(fakeMux(), { records: [], actingSession: 'sa' })
    assert.deepEqual(w.interest.records, [])
    assert.equal(w.interest.actingSession, 'sa')
    w.close()
  })

  test('an acting watch gets no row values, an own watch on the same event keeps them', async () => {
    const acting = new Watch(fakeMux(), { records: ['u-1'], actingSession: 'sid-a' })
    const own = new Watch(fakeMux(), { records: ['u-1'] })
    const ai = acting.events[Symbol.asyncIterator]()
    const oi = own.events[Symbol.asyncIterator]()
    const ev = { type: 'record/update', record: 'u-1', ts: 't1', before: { n: 1 }, after: { n: 2 }, changed: ['n'] }
    acting._pushEvent(ev)
    own._pushEvent(ev)
    const a = (await ai.next()).value
    assert.equal(a.record, 'u-1')
    assert.ok(!('before' in a) && !('after' in a) && !('changed' in a))
    assert.deepEqual((await oi.next()).value.after, { n: 2 })
    acting.close(); own.close()
  })

  test('unknown backpressure mode throws', () => {
    assert.throws(() => new Watch(fakeMux(), { records: ['u-1'] }, { backpressure: 'sliding' }), TypeError)
  })
})

describe('CoalesceBuffer — backpressure modes', () => {
  test('coalesce merges repeated record/* for the same record into one entry', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce', size: 100 })
    buf.push(rec('u-1', { n: 1 }, ['n']))
    buf.push(rec('u-1', { n: 2 }, ['n']))
    const first = await buf.next()
    assert.equal(first.value.after.n, 2, 'latest after wins')
    // Only ONE entry should remain — a second read must block (nothing queued).
    const race = await Promise.race([
      buf.next().then((v) => ({ got: v })),
      new Promise((r) => setTimeout(() => r('EMPTY'), 30)),
    ])
    assert.equal(race, 'EMPTY', 'the two updates coalesced into a single queued event')
  })

  test('coalesce merges before(earliest)+after(latest)+union(changed)', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce' })
    buf.push({ type: 'record/update', record: 'u-1', before: { a: 0, b: 0 }, after: { a: 1, b: 0 }, changed: ['a'] })
    buf.push({ type: 'record/update', record: 'u-1', before: { a: 1, b: 0 }, after: { a: 1, b: 9 }, changed: ['b'] })
    const { value } = await buf.next()
    assert.deepEqual(value.before, { a: 0, b: 0 }, 'earliest before preserved')
    assert.deepEqual(value.after, { a: 1, b: 9 }, 'latest after wins')
    assert.deepEqual([...value.changed].sort(), ['a', 'b'], 'changed unioned')
  })

  test('coalesce: record/delete supersedes a pending update', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce' })
    buf.push({ type: 'record/update', record: 'u-1', after: { n: 1 } })
    buf.push({ type: 'record/delete', record: 'u-1', before: { n: 1 } })
    const { value } = await buf.next()
    assert.equal(value.type, 'record/delete')
  })

  test('coalesce keeps distinct records in FIFO order', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce' })
    buf.push(rec('u-1', { n: 1 }))
    buf.push(rec('u-2', { n: 1 }))
    assert.equal((await buf.next()).value.record, 'u-1')
    assert.equal((await buf.next()).value.record, 'u-2')
  })

  test('coalesce stays consistent after consuming from the head', async () => {
    // Regression guard for index bookkeeping: consume u-1, then a later u-2
    // update must still coalesce onto the queued u-2 (not land at a stale slot).
    const buf = new CoalesceBuffer({ mode: 'coalesce' })
    buf.push(rec('u-1', { n: 1 }))
    buf.push(rec('u-2', { n: 1 }))
    assert.equal((await buf.next()).value.record, 'u-1')   // shift the head
    buf.push(rec('u-2', { n: 2 }))                          // must merge onto queued u-2
    const { value } = await buf.next()
    assert.equal(value.record, 'u-2')
    assert.equal(value.after.n, 2)
    const race = await Promise.race([
      buf.next().then(() => 'GOT'),
      new Promise((r) => setTimeout(() => r('EMPTY'), 30)),
    ])
    assert.equal(race, 'EMPTY', 'u-2 coalesced — no stale duplicate left behind')
  })

  test('lossless: overflow emits a single paused sentinel then drops', async () => {
    const buf = new CoalesceBuffer({ mode: 'lossless', size: 2 })
    // distinct records so nothing coalesces
    buf.push(rec('a', { n: 1 }))
    buf.push(rec('b', { n: 1 }))
    buf.push(rec('c', { n: 1 }))   // overflow → paused
    buf.push(rec('d', { n: 1 }))   // already paused → dropped silently
    const types = [(await buf.next()).value, (await buf.next()).value, (await buf.next()).value]
    assert.deepEqual(types.map((e) => e.record ?? e.type), ['a', 'b', 'paused'])
  })

  test('lossless: sentinels and backfill events pushed while paused are kept and not counted', async () => {
    const buf = new CoalesceBuffer({ mode: 'lossless', size: 2 })
    buf.push(rec('a', { n: 1 }))
    buf.push(rec('b', { n: 1 }))
    buf.push(rec('c', { n: 1 }))
    buf.push({ type: 'schema/changed' })
    buf.push({ ...rec('d', { n: 1 }), fromBackfill: true })
    buf.push({ type: 'connection/resumed', gap: [null, null] })
    buf.push(rec('e', { n: 1 }))
    const got = []
    for (let i = 0; i < 6; i++) got.push((await Promise.race([buf.next(), new Promise((r) => setTimeout(() => r({}), 100))])).value)
    assert.deepEqual(got.map((e) => e?.record ?? e?.type), ['a', 'b', 'paused', 'schema/changed', 'd', 'connection/resumed'])
    const race = await Promise.race([buf.next().then(() => 'GOT'), new Promise((r) => setTimeout(() => r('EMPTY'), 30))])
    assert.equal(race, 'EMPTY', 'a live event while still paused is dropped')
  })

  test('coalesce: records never drop past the cap; links past it pause once, sentinels and replays stay', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce', size: 2 })
    buf.push({ type: 'records/unreadable', sid: 's', code: 'RECORD_NOT_READABLE', records: ['a'] })
    for (const r of ['a', 'b', 'c']) buf.push(rec(r, { n: 1 }))
    buf.push({ ...rec('h', { n: 1 }), fromBackfill: true })
    for (const p of ['b1', 'b2', 'b3', 'b4']) buf.push({ type: 'relation/link', data: ['a', p] })
    buf.push({ type: 'connection/resumed' })
    buf.push(rec('d', { n: 1 }))
    const got = await drainAll(buf)
    assert.deepEqual(got.map((e) => e.record ?? e.data?.[1] ?? e.type),
      ['records/unreadable', 'a', 'b', 'c', 'h', 'b1', 'b2', 'paused', 'connection/resumed', 'd'])
  })

  test('coalesce: a drained buffer pauses again on the next overflow', async () => {
    const buf = new CoalesceBuffer({ mode: 'coalesce', size: 3 })
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 5; i++) buf.push({ type: 'relation/link', data: ['a', `b${i}`] })
      const got = []
      for (let i = 0; i < 4; i++) got.push((await buf.next()).value.type)
      assert.deepEqual(got, ['relation/link', 'relation/link', 'relation/link', 'paused'])
    }
  })

  test('coalesce: 3000 updates over 300 records fold to the 300 latest, in first-change order', async () => {
    const buf = new CoalesceBuffer()
    for (let n = 0; n < 3000; n++) buf.push({ type: 'record/update', record: `r-${n % 300}`, after: { n }, changed: ['n'] })
    const got = await drainAll(buf)
    assert.deepEqual(got.map((e) => e.record), Array.from({ length: 300 }, (_, i) => `r-${i}`))
    assert.deepEqual(got.map((e) => e.after.n), Array.from({ length: 300 }, (_, i) => 2700 + i))
  })

  test('coalesce: entity/touched and relation/touched fold per name', async () => {
    const buf = new CoalesceBuffer()
    buf.push({ type: 'entity/touched', entity: 'movie', ts: 't1' })
    buf.push({ type: 'relation/touched', relation: 'cast', ts: 't1' })
    buf.push({ type: 'entity/touched', entity: 'movie', ts: 't2' })
    buf.push({ type: 'entity/touched', entity: 'actor', ts: 't3' })
    const got = await drainAll(buf)
    assert.deepEqual(got.map((e) => `${e.entity ?? e.relation}@${e.ts}`), ['movie@t2', 'cast@t1', 'actor@t3'])
  })

  test('coalesce: link then unlink of one pair both arrive, in order', async () => {
    const buf = new CoalesceBuffer()
    buf.push({ type: 'relation/link', data: ['a', 'b'] })
    buf.push({ type: 'relation/unlink', data: ['a', 'b'] })
    assert.deepEqual((await drainAll(buf)).map((e) => e.type), ['relation/link', 'relation/unlink'])
  })

  test('coalesce: insert/delete churn keeps at most two entries', async () => {
    const buf = new CoalesceBuffer()
    buf.push({ type: 'record/delete', record: 'x' })
    for (let i = 0; i < 1000; i++) {
      buf.push({ type: 'record/insert', record: 'x', after: {} })
      buf.push({ type: 'record/delete', record: 'x' })
    }
    buf.push({ type: 'record/insert', record: 'x', after: { n: 1 } })
    const got = await drainAll(buf)
    assert.deepEqual(got.map((e) => e.type), ['record/delete', 'record/insert'])
    assert.deepEqual(got[1].after, { n: 1 })
  })

  test('coalesce: a live delete never jumps ahead of a replayed life', async () => {
    const buf = new CoalesceBuffer()
    buf.push({ type: 'record/delete', record: 'x' })
    buf.push({ type: 'record/insert', record: 'x', after: {} })
    buf.push({ type: 'record/insert', record: 'x', fromBackfill: true, after: {} })
    buf.push({ type: 'record/update', record: 'x', after: { n: 1 } })
    buf.push({ type: 'record/delete', record: 'x' })
    assert.equal((await drainAll(buf)).at(-1).type, 'record/delete')
  })

  test('coalesce: a long drain stays in order across compactions', async () => {
    const buf = new CoalesceBuffer()
    for (let i = 0; i < 5000; i++) buf.push(rec(`r-${i}`, { n: i }))
    for (let i = 0; i < 3000; i++) assert.equal((await buf.next()).value.record, `r-${i}`)
    buf.push(rec('r-4000', { n: -1 }))
    buf.push(rec('r-new', { n: 1 }))
    const rest = await drainAll(buf)
    assert.equal(rest.length, 2001)
    assert.equal(rest[1000].after.n, -1, 'a pending record still merges after compaction')
    assert.equal(rest.at(-1).record, 'r-new')
  })
})

async function drainAll(buf) {
  buf.close()
  const out = []
  for (;;) { const r = await buf.next(); if (r.done) return out; out.push(r.value) }
}

// Fake client: the multiplexer consumes client.listen() (async generator) and
// POSTs client._setSubscriptions(items). We stub both so fusion can be observed
// with no network.
function fakeClient() {
  const calls = []
  let abort
  return {
    calls,
    async _setSubscriptions(items) { calls.push(items) },
    async *listen({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }   // handshake — unblocks the mux's first flush
      await new Promise((res) => {
        if (signal.aborted) return res()
        abort = res
        signal.addEventListener('abort', res, { once: true })
      })
    },
    _stop() { abort?.() },
  }
}

// Drain queued microtasks + timers so the debounced/serialized flush settles.
const settle = () => new Promise((r) => setTimeout(r, 10))

describe('WatchMultiplexer — fusion (N watches → 1 SSE + 1 consolidated POST)', () => {
  test('two watches fuse into one setSubscriptions carrying the union', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const w1 = new Watch(mux, { records: ['u-1'] })
    const w2 = new Watch(mux, { records: ['u-2'] })
    await settle()
    assert.equal(client.calls.length, 1, 'exactly one consolidated POST for both watches')
    assert.deepEqual(client.calls[0], [{ type: 'data', records: ['u-1', 'u-2'] }])
    w1.close(); w2.close(); mux.close()
  })

  test('watches acting through different sessions post one data item per sid, the client\'s own first', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const own = new Watch(mux, { records: ['r-own'] })
    const a1 = new Watch(mux, { records: ['r-a'], actingSession: 'sid-a' })
    const a2 = new Watch(mux, { records: ['r-b'], actingSession: 'sid-a', ops: ['update'] })
    const b = new Watch(mux, { records: ['r-c'], actingSession: 'sid-b' })
    await settle()
    assert.deepEqual(client.calls.at(-1), [
      { type: 'data', records: ['r-own'] },
      { type: 'data', records: ['r-a', 'r-b'], acting_sid: 'sid-a' },
      { type: 'data', records: ['r-c'], acting_sid: 'sid-b' },
    ])
    a1.close(); a2.close(); b.close(); own.close(); mux.close()
  })

  test('closing the last watch of a sid drops its item', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const own = new Watch(mux, { records: ['r-own'] })
    const a = new Watch(mux, { records: ['r-a'], actingSession: 'sid-a' })
    await settle()
    a.close()
    await settle()
    assert.deepEqual(client.calls.at(-1), [{ type: 'data', records: ['r-own'] }])
    own.close(); mux.close()
  })

  test('an insert-scoped entity item carries operations; an all-ops entity watch drops them', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const q = new Watch(mux, { entities: ['dokument'], entityOps: ['insert'], records: ['d-1'] })
    await settle()
    assert.deepEqual(client.calls.at(-1), [
      { type: 'data', records: ['d-1'] },
      { type: 'entity', entities: ['dokument'], operations: ['insert'] },
    ])
    const s = new Watch(mux, { entities: ['movie'] })
    await settle()
    assert.deepEqual(
      client.calls.at(-1).find((i) => i.type === 'entity'),
      { type: 'entity', entities: ['dokument', 'movie'] },
      'any all-ops entity watcher widens the whole item')
    q.close(); s.close(); mux.close()
  })

  test('add() re-flushes the grown union', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    assert.deepEqual(client.calls.at(-1), [{ type: 'data', records: ['u-1'] }])
    w.add(['u-9'])
    await settle()
    assert.deepEqual(client.calls.at(-1), [{ type: 'data', records: ['u-1', 'u-9'] }])
    w.close(); mux.close()
  })

  test('a reconnect posts the same union again (the engine dropped it with the stream)', async () => {
    const client = fakeClient()
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      while (!client.calls.length) await settle()
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle(); await settle()
    assert.equal(client.calls.length, 2, 'one POST per stream session')
    assert.deepEqual(client.calls[1], client.calls[0])
    w.close(); mux.close()
  })

  test('a reconnect flush waits for the one in flight', async () => {
    const client = fakeClient()
    let inflight = 0, most = 0
    client._setSubscriptions = async (items) => {
      most = Math.max(most, ++inflight)
      await new Promise((r) => setTimeout(r, 20))
      inflight--
      client.calls.push(items)
    }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w1 = new Watch(mux, { records: ['u-1'] })
    const w2 = new Watch(mux, { records: ['u-2'] })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(most, 1, 'never two subscription POSTs at once')
    const last = JSON.stringify(client.calls.at(-1))
    assert.ok(last.includes('u-1') && last.includes('u-2'), `the latest union lands last: ${last}`)
    w1.close(); w2.close(); mux.close()
  })

  test('a watch after a refused stream opens a new one', async () => {
    const client = fakeClient()
    let streams = 0
    client.listen = async function* () {
      streams++
      throw new SynthigyError('no', 'ENTITY_FORBIDDEN', undefined, { status: 403 })
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const first = new Watch(mux, { records: ['u-1'] })
    await settle()
    const second = new Watch(mux, { records: ['u-2'] })
    await settle()
    assert.equal(streams, 2, 'the second watch reopened the stream')
    first.close(); second.close(); mux.close()
  })

  test('a watch on every op keeps the op filter off for all', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const w1 = new Watch(mux, { records: ['u-1'], ops: ['insert'] })
    await settle()
    assert.deepEqual(client.calls.at(-1)[0].operations, ['insert'])
    const w2 = new Watch(mux, { records: ['u-2'] })
    await settle()
    assert.equal(client.calls.at(-1)[0].operations, undefined, 'u-2 must still get updates and deletes')
    w1.close(); w2.close(); mux.close()
  })

  test('a reconnect tells the watch it resumed', async () => {
    const client = fakeClient()
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    const first = await Promise.race([it.next(), new Promise((r) => setTimeout(() => r(null), 1000))])
    assert.equal(first?.value?.type, 'connection/resumed')
    w.close(); mux.close()
  })

  test('backfill asks history about each watched record, so a busy gap cannot crowd them out', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const noise = Array.from({ length: 1000 }, (_, i) =>
      ({ 'record-xid': `other-${i}`, op: 'change', ts: '2026-11-18T10:01:00Z', 'attribute-xid': 'name', value: 'x' }))
    client.history = {
      events: async ({ recordXid }) => recordXid
        ? [{ 'record-xid': recordXid, op: 'change', ts: '2026-11-18T10:05:00Z', 'attribute-xid': 'name', value: `${recordXid}!` }]
        : noise,
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1', 'u-2'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    await next()
    reconnect()
    const replayed = [(await next()).value, (await next()).value].map((e) => [e?.record, e?.after?.name])
    assert.deepEqual(replayed.sort(), [['u-1', 'u-1!'], ['u-2', 'u-2!']])
    w.close(); mux.close()
  })

  test('backfill replays the gap from history before the resumed sentinel', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    let asked
    client.history = {
      events: async (q) => {
        asked = q
        return [
          { 'record-xid': 'u-1', op: 'change', ts: '2026-11-18T09:00:00Z', 'attribute-xid': 'name', value: 'old' },
          { 'record-xid': 'u-1', op: 'change', ts: '2026-11-18T10:05:00Z', 'attribute-xid': 'name', value: 'B' },
          { 'record-xid': 'r-9', op: 'change', ts: '2026-11-18T10:06:00Z', 'attribute-xid': 'name', value: 'X' },
        ]
      },
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    assert.equal((await next()).value?.after?.name, 'A')
    reconnect()
    const replayed = (await next()).value
    assert.deepEqual([replayed?.type, replayed?.record, replayed?.after, replayed?.fromBackfill],
      ['record/update', 'u-1', { name: 'B' }, true])
    assert.equal(asked.between[0], '2026-11-18T10:00:00Z', 'the gap starts at the last event seen')
    assert.equal((await next()).value?.type, 'connection/resumed')
    w.close(); mux.close()
  })

  test('live events that arrive during a backfill come after the replay and the resumed sentinel', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:10:00Z', after: { name: 'C' } }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    let release
    client.history = {
      events: async () => {
        await new Promise((r) => { release = r })
        return [{ 'record-xid': 'u-1', op: 'change', ts: '2026-11-18T10:05:00Z', 'attribute-xid': 'name', value: 'B' }]
      },
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    assert.equal((await next()).value?.after?.name, 'A')
    reconnect()
    while (!release) await settle()
    await settle(); await settle()
    release()
    const got = []
    for (let i = 0; i < 3; i++) { const v = (await next()).value; got.push(v?.type === 'connection/resumed' ? 'resumed' : v?.after?.name) }
    assert.deepEqual(got, ['B', 'resumed', 'C'])
    assert.equal((await Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 100))])).value, null, 'nothing duplicated')
    w.close(); mux.close()
  })

  test('a live event the backfill already replayed is not delivered twice', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', txid: 1, after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:05:00Z', txid: 2, after: { name: 'B' } }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:10:00Z', txid: 3, after: { name: 'C' } }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    let release, asked
    client.history = {
      events: async (opts) => {
        asked = opts
        await new Promise((r) => { release = r })
        return [{ 'record-xid': 'u-1', op: 'change', ts: '2026-11-18T10:05:00Z', txid: 2, 'attribute-xid': 'name', value: 'B' }]
      },
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    assert.equal((await next()).value?.after?.name, 'A')
    reconnect()
    while (!release) await settle()
    await settle(); await settle()
    release()
    const got = []
    for (let i = 0; i < 3; i++) { const v = (await next()).value; got.push(v?.type === 'connection/resumed' ? 'resumed' : v?.after?.name) }
    assert.deepEqual(got, ['B', 'resumed', 'C'])
    assert.equal((await Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 100))])).value, null, 'B not delivered twice')
    assert.ok(Date.parse(asked.between[1]) > Date.now() + 30 * 60 * 1000, 'the window outlasts client clock skew')
    w.close(); mux.close()
  })

  test('a failed backfill still delivers the live events held during it, after the sentinel', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:10:00Z', after: { name: 'C' } }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    let release
    client.history = {
      events: async () => { await new Promise((r) => { release = r }); throw new Error('history down') },
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    assert.equal((await next()).value?.after?.name, 'A')
    reconnect()
    while (!release) await settle()
    await settle(); await settle()
    release()
    assert.equal((await next()).value?.type, 'connection/resumed')
    assert.equal((await next()).value?.after?.name, 'C')
    w.close(); mux.close()
  })

  test('a replayed update never merges with a pending live one', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client.history = {
      events: async () => [{ 'record-xid': 'u-1', op: 'change', ts: '2026-11-18T10:05:00Z', 'attribute-xid': 'name', value: 'B' }],
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'coalesce' })
    const it = w.events[Symbol.asyncIterator]()
    const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 1000))])
    await next()                       // live A sits in the buffer, unread
    reconnect()
    const replayed = (await next()).value
    assert.deepEqual([replayed?.type, replayed?.record, replayed?.after?.name, replayed?.fromBackfill],
      ['record/update', 'u-1', 'B', true], 'the replayed update keeps its own slot — no merge with the pending live one')
    assert.equal((await next()).value?.type, 'connection/resumed')
    w.close(); mux.close()
  })

  test('a stuck history read ends the whole replay within one budget', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:10:00Z', after: { name: 'live' } }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client.history = { events: () => new Promise(() => {}) }   // never resolves
    const prevPage = Backfill.pageMs
    Backfill.pageMs = 200
    try {
      const mux = new WatchMultiplexer(client, { schema: false })
      const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
      const it = w.events[Symbol.asyncIterator]()
      const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 3000))])
      await next()
      const started = Date.now()
      reconnect()
      assert.equal((await next()).value?.type, 'connection/resumed', 'the budget ends the replay')
      assert.ok(Date.now() - started < 2000, 'the watch must not freeze on a stuck /history')
      assert.equal((await next()).value?.after?.name, 'live', 'live events still flow after the budget')
      w.close(); mux.close()
    } finally {
      Backfill.pageMs = prevPage
    }
  })

  test('a stuck history ends the whole replay within one budget, across batches', async () => {
    const client = fakeClient()
    let reconnect
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'r1', ts: 't1', after: {} }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client.history = { events: () => new Promise(() => {}) }   // every read stuck
    const prevPage = Backfill.pageMs
    Backfill.pageMs = 200
    try {
      const mux = new WatchMultiplexer(client, { schema: false })
      const w = new Watch(mux, { records: Array.from({ length: 9 }, (_, i) => `r${i}`) },
        { backfill: true, backpressure: 'lossless' })
      const it = w.events[Symbol.asyncIterator]()
      const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 3000))])
      await next()
      const started = Date.now()
      reconnect()
      assert.equal((await next()).value?.type, 'connection/resumed')
      const elapsed = Date.now() - started
      assert.ok(elapsed < 1000, `one budget must span every batch, took ${elapsed}ms`)
      w.close(); mux.close()
    } finally {
      Backfill.pageMs = prevPage
    }
  })

  test('the held cap drops only events: held sentinels survive and heldDropped counts events', async () => {
    const client = fakeClient()
    let reconnect, release
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/close', stream: 's-test-1' }
      yield { type: 'sse/open', stream: 's-test-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client.history = { events: async () => { await new Promise((r) => { release = r }); return [] } }
    const prevHeld = Backfill.heldLimit
    Backfill.heldLimit = 2
    try {
      const mux = new WatchMultiplexer(client, { schema: false })
      const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
      const it = w.events[Symbol.asyncIterator]()
      const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 3000))])
      assert.equal((await next()).value?.after?.name, 'A')
      reconnect()
      while (!release) await settle()
      w._pushSentinel({ type: 'schema/changed' })
      w._pushSentinel({ type: 'subscription/rejected', reason: 'x', records: [] })
      for (let i = 0; i < 3; i++) w._pushEvent({ type: 'record/update', record: `h-${i}`, ts: '2026-11-18T10:10:00Z', after: {} })
      release()
      const got = []
      for (let i = 0; i < 3; i++) got.push((await next()).value)
      assert.deepEqual(got.map((e) => e?.type), ['connection/resumed', 'schema/changed', 'subscription/rejected'])
      assert.equal(got[0].heldDropped, 3)
      w.close(); mux.close()
    } finally {
      Backfill.heldLimit = prevHeld
    }
  })

  test('a drop during a replay holds what follows it and replays its own gap', async () => {
    const froms = []
    const releases = []
    const client = fakeClient()
    client.history = { events: async ({ between }) => { froms.push(between[0]); await new Promise((r) => releases.push(r)); return [] } }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
    const it = w.events[Symbol.asyncIterator]()
    const got = []
    const reading = (async () => { for (;;) { const n = await it.next(); if (n.done) return; got.push(n.value.type === 'connection/resumed' ? 'resumed' : n.value.record) } })()
    await settle()
    w._pushEvent({ type: 'record/update', record: 'a', ts: '2026-01-01T10:00:00Z', after: {} })
    w._beginResume(); w._pushSentinel({ type: 'connection/resumed' })
    await settle()
    w._pushEvent({ type: 'record/update', record: 'b', ts: '2026-01-01T10:05:00Z', after: {} })
    w._beginResume()
    w._pushEvent({ type: 'record/update', record: 'c', ts: '2026-01-01T10:20:00Z', after: {} })
    w._pushSentinel({ type: 'connection/resumed' })
    releases.shift()()
    await settle()
    assert.deepEqual(froms, ['2026-01-01T10:00:00Z', '2026-01-01T10:05:00Z'], 'the second replay starts at the last event before the second drop')
    releases.shift()()
    await settle()
    assert.deepEqual(got, ['a', 'resumed', 'b', 'resumed', 'c'])
    w.close(); mux.close(); await reading
  })

  test('a slow replay drops the oldest held events past the limit', async () => {
    const client = fakeClient()
    let reconnect, release
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-test-1' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-test-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client.history = {
      events: async () => { await new Promise((r) => { release = r }); return [] },
    }
    const prevHeld = Backfill.heldLimit
    Backfill.heldLimit = 5
    try {
      const mux = new WatchMultiplexer(client, { schema: false })
      const w = new Watch(mux, { records: ['u-1'] }, { backfill: true, backpressure: 'lossless' })
      const it = w.events[Symbol.asyncIterator]()
      const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 3000))])
      assert.equal((await next()).value?.after?.name, 'A')
      reconnect()
      while (!release) await settle()
      for (let i = 0; i < 10; i++) {
        await settle()
        w._pushEvent({ type: 'record/update', record: `h-${i}`, ts: '2026-11-18T10:10:00Z', after: {} })
      }
      release()
      const resumed = (await next()).value
      assert.equal(resumed?.type, 'connection/resumed')
      assert.equal(resumed.heldDropped, 5, 'the resumed sentinel reports how many held events the cap dropped')
      for (let i = 5; i < 10; i++) {
        assert.equal((await next()).value?.record, `h-${i}`, `held h-${i} survives; the oldest five are dropped`)
      }
      w.close(); mux.close()
    } finally {
      Backfill.heldLimit = prevHeld
    }
  })

  for (const slow of [false, true]) {
    test(`session/ended is never parked behind a gap replay (${slow ? 'slow' : 'prompt'} consumer)`, async () => {
      const client = fakeClient()
      let reconnect, release
      client.listen = async function* ({ signal }) {
        yield { type: 'sse/open', stream: 's-test-1' }
        yield { type: 'record/update', 'record-xid': 'u-1', ts: '2026-11-18T10:00:00Z', after: { name: 'A' } }
        await new Promise((r) => { reconnect = r })
        yield { type: 'sse/open', stream: 's-test-1' }
        await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
      }
      client.history = { events: async () => { await new Promise((r) => { release = r }); return [] } }
      const mux = new WatchMultiplexer(client, { schema: false })
      const w = new Watch(mux, { records: ['u-1'], actingSession: 'sa' }, { backfill: true, backpressure: 'lossless' })
      const it = w.events[Symbol.asyncIterator]()
      const next = () => Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null, timeout: true }), 1000))])
      assert.equal((await next()).value?.record, 'u-1')
      reconnect()
      while (!release) await settle()
      mux._endSession('sa', 'SESSION_ENDED')
      release()
      if (slow) await new Promise((r) => setTimeout(r, 300))
      const seen = []
      for (;;) {
        const r = await next()
        if (r.done) { seen.push('done'); break }
        if (r.timeout) { seen.push('timeout'); break }
        seen.push(r.value.type)
      }
      assert.deepEqual(seen, ['session/ended', 'done'])
      mux.close()
    })
  }

  test('every subscription POST names the stream it is for', async () => {
    const client = fakeClient()
    const streams = []
    client._setSubscriptions = async (_items, opts) => { streams.push(opts?.stream) }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-first' }
      while (!streams.length) await settle()
      yield { type: 'sse/open', stream: 's-second' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle(); await settle()
    assert.deepEqual(streams, ['s-first', 's-second'])
    w.close(); mux.close()
  })

  test('with keepAlive, closing the last watch POSTs an empty subscription set', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false, keepAlive: true })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    w.close()
    await settle()
    assert.deepEqual(client.calls.at(-1), [], 'server told to drop everything we held')
    mux.close()
  })

  test('without keepAlive, closing the last watch closes the stream instead of posting', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    const before = client.calls.length
    w.close()
    await settle()
    assert.equal(client.calls.length, before, 'the engine drops a stream\'s set when the stream closes')
    mux.close()
  })

  test('a watch opened after the stream closed waits for the new stream before posting', async () => {
    const client = fakeClient()
    let n = 0
    const streams = []
    client._setSubscriptions = async (_items, opts) => { streams.push(opts?.stream) }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: `s-${++n}` }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const first = new Watch(mux, { records: ['u-1'] })
    await settle()
    first.close()
    await settle()
    const second = new Watch(mux, { records: ['u-2'] })
    await settle(); await settle()
    assert.deepEqual(streams, ['s-1', 's-2'], 'no POST went out with the closed stream\'s id')
    second.close(); mux.close()
  })

  test('a dead stream refusing an old POST leaves the new stream in charge', async () => {
    const client = fakeClient()
    const posts = []
    let reconnect, release
    client._setSubscriptions = async (items, opts) => {
      posts.push(opts?.stream)
      if (opts?.stream === 's-old' && posts.length > 1) {
        await new Promise((r) => { release = r })
        throw new SynthigyError('gone', 'STREAM_NOT_FOUND', undefined, { status: 400 })
      }
    }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-old' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-new' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    w.add(['u-2'])
    await settle()
    reconnect()
    await settle()
    release()
    await settle(); await settle()
    assert.equal(mux._streamId, 's-new', 'the old refusal did not clear the new id')
    assert.equal(posts.at(-1), 's-new', 'the union went to the new stream')
    w.close(); mux.close()
  })

  test('a union that could not be posted is posted on the next stream', async () => {
    const client = fakeClient()
    const posts = []
    let reconnect
    client._setSubscriptions = async (items, opts) => {
      posts.push([opts?.stream, JSON.stringify(items)])
      if (opts?.stream === 's-1' && posts.length > 1) throw new SynthigyError('gone', 'STREAM_NOT_FOUND', undefined, { status: 400 })
    }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    w.add(['u-2'])
    await settle()
    w.add(['u-3'])
    await settle()
    const w2 = new Watch(mux, { records: ['u-3'] })
    let early = false
    w2.subscribed().then(() => { early = true })
    await settle(); await settle()
    assert.equal(early, false, 'nothing reached the engine yet, so the new watch is not subscribed')
    reconnect()
    await settle(); await settle()
    assert.equal(early, true, 'the new stream\'s POST covers it')
    w2.close()
    const last = posts.at(-1)
    assert.equal(last[0], 's-2')
    assert.ok(last[1].includes('u-2') && last[1].includes('u-3'), `the whole union reached the new stream: ${last[1]}`)
    w.close(); mux.close()
  })

  test('after a session ends, a covered new watch waits for the next open', async () => {
    const client = fakeClient()
    const posts = []
    let end, reconnect
    client._setSubscriptions = async (items, opts) => { posts.push(opts?.stream) }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { end = r })
      yield { type: 'sse/close', stream: 's-1' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const seen = []
    const w = new Watch(mux, { records: ['u-1'] })
    ;(async () => { for await (const ev of w.events) seen.push(ev.type) })()
    await settle()
    end()
    await settle()
    assert.equal(mux._streamId, null, 'the ended stream id is dropped')
    const w2 = new Watch(mux, { records: ['u-1'] })
    let early = false
    w2.subscribed().then(() => { early = true })
    await settle(); await settle()
    assert.equal(early, false, 'the engine holds nothing for the ended stream')
    reconnect()
    await settle(); await settle()
    assert.equal(early, true, 'the next open\'s POST covers it')
    assert.deepEqual(posts, ['s-1', 's-2'])
    assert.ok(!seen.some((t) => t.startsWith('sse/')), `no close sentinel reaches watches: ${seen}`)
    w2.close(); w.close(); mux.close()
  })

  test('a stale close for an older stream keeps the current id', async () => {
    const client = fakeClient()
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-2' }
      yield { type: 'sse/close', stream: 's-1' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle(); await settle()
    assert.equal(mux._streamId, 's-2')
    assert.notEqual(mux._lastUnion, null, 'the posted union is still recorded')
    w.close(); mux.close()
  })

  test('a POST that outlives its stream subscribes nothing until the next open', async () => {
    const client = fakeClient()
    let releasePost, endSession, reopen
    let posts = 0
    client._setSubscriptions = async () => {
      if (++posts === 1) await new Promise((r) => { releasePost = r })
    }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { endSession = r })
      yield { type: 'sse/close', stream: 's-1' }
      await new Promise((r) => { reopen = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    let subscribed = false
    w.subscribed().then(() => { subscribed = true })
    await settle()
    endSession()
    await settle()
    releasePost()
    await settle()
    assert.equal(subscribed, false, 'the engine dropped s-1 with its set')
    reopen()
    await settle(); await settle()
    assert.equal(subscribed, true, "s-2's POST subscribes it")
    w.close(); mux.close()
  })

  test('a stream the engine no longer has is not reported as a rejected subscription', async () => {
    const client = fakeClient()
    let calls = 0
    client._setSubscriptions = async () => {
      if (++calls === 2) throw new SynthigyError('gone', 'STREAM_NOT_FOUND', undefined, { status: 400 })
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const seen = []
    ;(async () => { for await (const ev of w.events) seen.push(ev.type) })()
    await settle()
    w.add(['u-2'])
    await settle(); await settle()
    assert.ok(!seen.includes('subscription/rejected'), `no false rejection: ${seen}`)
    assert.equal(mux._streamId, null, 'the dead id is dropped until the next sse/open')
    w.close(); mux.close()
  })

  test('a union equal to the last posted one does not subscribe a watch while no stream is open', async () => {
    const client = fakeClient()
    let reconnect
    let calls = 0
    client._setSubscriptions = async () => {
      if (++calls === 2) throw new SynthigyError('gone', 'STREAM_NOT_FOUND', undefined, { status: 400 })
    }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    w.add(['u-2'])
    await settle()
    assert.equal(mux._streamId, null)
    w.remove(['u-2'])
    const w2 = new Watch(mux, { records: ['u-1'] })
    let early = false
    w2.subscribed().then(() => { early = true })
    await settle(); await settle()
    assert.equal(early, false, 'the engine holds nothing for the new watch')
    reconnect()
    await settle(); await settle()
    assert.equal(early, true, 'the next stream\'s POST covers it')
    w2.close(); w.close(); mux.close()
  })
})

describe('watchQuery.xsql — query options', () => {
  test('searchOpts reach client.query top level with op + entity', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let seen
    const client = { query: async (_x, _p, opts) => { seen = opts; return [] } }
    const w = watchQuery.xsql(client, '@search Center\nname', {}, {
      entity: 'center', op: 'search', searchOpts: { actingSession: 'petar' },
    })
    await w._runQuery()
    assert.deepEqual(seen, { actingSession: 'petar', op: 'search', entity: 'center' })
  })
})

describe('QueryWatch interest carries the insert-scoped entity track', () => {
  test('interest includes entities+entityOps at ready and after every refresh', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const queue = []
    let wake
    const events = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()
          await new Promise((r) => { wake = r })
        }
      },
    }
    let runs = 0
    let fake
    const client = {
      __watchMux: { resolver: null },
      query: async () => { runs++; return [{ xid: 'A', name: 'v1' }] },
      watch: (interest) => (fake = {
        events, close() {}, subscribed: async () => {}, interest: { ...interest }, setInterest() {},
        _setInterest(i) { Object.assign(this.interest, i) },
      }),
    }
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {}, { entity: 'project', op: 'search' })
    await w.ready()
    const assertItem = (i) => assert.deepEqual([i.entities, i.entityOps], [['project'], ['insert']])
    assertItem(fake.interest)
    const before = runs
    queue.push({ type: 'entity/touched', entity: 'project' }); wake?.()
    for (let t = Date.now(); runs === before && Date.now() - t < 2000;) await new Promise((r) => setTimeout(r, 20))
    assert.ok(runs > before, 'entity/touched triggers a refresh')
    assertItem(fake.interest)
    w.close()
  })
})

describe('QueryWatch entity track scope', () => {
  const clientFor = (onWatch, run = async () => [{ xid: 'A', name: 'v1' }]) => ({
    __watchMux: { resolver: null },
    query: run,
    watch: (interest) => onWatch({
      events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}) } },
      close() {}, subscribed: async () => {}, interest: { ...interest }, _setInterest() {},
    }),
  })

  test('an acting-session query watch sends no entity track', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let fake
    const client = clientFor((f) => (fake = f))
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {},
      { entity: 'project', op: 'search', searchOpts: { actingSession: 'sid-1' } })
    await w.ready()
    assert.equal(fake.interest.entities, undefined)
    assert.equal(fake.interest.entityOps, undefined)
    assert.equal(fake.interest.actingSession, 'sid-1')
    w.close()
  })

  test('an acting-session query watch may hold no rows, at open and after a refresh', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let rows = []
    const client = {
      __watchMux: { resolver: null },
      query: async () => rows,
      watch: (interest) => { const w = new Watch(fakeMux(), interest); w._markSubscribed(); return w },
    }
    const open = () => watchQuery.xsql(client, '@search list\nproject\n  name', {},
      { entity: 'project', op: 'search', searchOpts: { actingSession: 'sid-1' } })
    const none = open()
    await none.ready()
    assert.deepEqual(none._engine.watch.interest.records, [])
    none.close()

    rows = [{ xid: 'A' }]
    const w = open()
    await w.ready()
    assert.deepEqual(w._engine.watch.interest.records, ['A'])
    rows = []
    await w.refresh()
    assert.deepEqual(w._engine.watch.interest.records, [])
    assert.equal(w._engine.watch.closed, false)
    w.close()
  })

  test('closing before the first snapshot lands never opens the underlying watch', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let opened = 0
    const client = clientFor(() => { opened++ }, () => new Promise((r) => setTimeout(() => r([{ xid: 'A' }]), 30)))
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {}, { entity: 'project', op: 'search' })
    w.close()
    await w.ready()
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(opened, 0)
  })
})

describe('Watch backpressure', () => {
  test('null falls back to coalesce', () => {
    const mux = new WatchMultiplexer(fakeClient(), { schema: false })
    const w = new Watch(mux, { records: ['x'] }, { backpressure: null })
    w.close(); mux.close()
  })
})

describe('QueryWatch refresh triggers', () => {
  test('record/* events on the watched rows re-run the query', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const queue = []
    let wake
    const events = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()
          await new Promise((r) => { wake = r })
        }
      },
    }
    let runs = 0
    const client = {
      __watchMux: { resolver: null },
      query: async () => { runs++; return [{ xid: 'A', name: `v${runs}` }] },
      watch: () => ({ events, close() {}, subscribed: async () => {}, interest: {}, setInterest() {}, _setInterest() {} }),
    }
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {}, { entity: 'project', op: 'search' })
    await w.ready()
    assert.equal(runs, 2, 'snapshot, then one refetch once the subscription holds')
    for (const type of ['record/update', 'entity/touched', 'relation/link', 'connection/resumed']) {
      const before = runs
      queue.push({ type, record: 'A' }); wake?.()
      for (let t = Date.now(); runs === before && Date.now() - t < 2000;) await new Promise((r) => setTimeout(r, 20))
      assert.equal(runs, before + 1, `${type} refreshes`)
    }
    w.close()
  })
})

describe('SqlTemplateWatch refresh triggers', () => {
  test('entity pokes and a reconnect re-run the SQL, and the sentinel passes through', async () => {
    const { watchSqlTemplate } = await import('../src/watch-query.js')
    const queue = []
    let wake
    const events = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()
          await new Promise((r) => { wake = r })
        }
      },
    }
    let runs = 0
    const client = {
      sqlTemplate: async () => { runs++; return [{ n: runs }] },
      watch: () => ({ events, close() {}, subscribed: async () => {}, interest: {}, setInterest() {}, _setInterest() {} }),
    }
    const w = watchSqlTemplate(client, 'SELECT 1', {}, { entities: ['Movie'] })
    await w.ready()
    const passed = []
    ;(async () => { for await (const ev of w.events) passed.push(ev.type) })()
    for (const type of ['entity/touched', 'connection/resumed']) {
      const before = runs
      queue.push({ type, entity: 'Movie' }); wake?.()
      for (let t = Date.now(); runs === before && Date.now() - t < 2000;) await new Promise((r) => setTimeout(r, 20))
      assert.equal(runs, before + 1, `${type} refreshes`)
    }
    assert.ok(passed.includes('connection/resumed'), `sentinel passes through: ${passed}`)
    w.close()
  })
})

describe('QueryWatch subscription gap', () => {
  test('a write between the snapshot and the subscription is in the list at ready()', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let subscribe
    const held = new Promise((r) => { subscribe = r })
    let name = 'before'
    const client = {
      __watchMux: { resolver: null },
      query: async () => [{ xid: 'A', name }],
      watch: () => ({ events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}) } }, close() {}, subscribed: () => held, interest: {}, setInterest() {}, _setInterest() {} }),
    }
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {}, { entity: 'project', op: 'search' })
    let ready = false
    w.ready().then(() => { ready = true })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(ready, false, 'ready waits for the subscription')
    name = 'after'
    subscribe()
    await w.ready()
    assert.equal(w.records.get('A').name, 'after')
    w.close()
  })
})

describe('subscription/rejected carries the error', () => {
  const refusal = () => new SynthigyError('no', 'FORBIDDEN', undefined,
    { hint: 'h', rule: 'stamp', doc: 'errors/stamp' })

  async function nextRejected(it) {
    const deadline = Date.now() + 2000
    for (;;) {
      const left = deadline - Date.now()
      const r = left > 0 && await Promise.race([it.next(), new Promise((res) => setTimeout(() => res(null), left))])
      if (!r || r.done) throw new Error('no subscription/rejected event')
      if (r.value?.type === 'subscription/rejected') return r.value
    }
  }

  function assertCarries(ev) {
    assert.ok(ev.error instanceof SynthigyError)
    assert.equal(ev.reason, ev.error.message)
    assert.deepEqual([ev.error.code, ev.error.hint, ev.error.rule, ev.error.doc],
      ['FORBIDDEN', 'h', 'stamp', 'errors/stamp'])
  }

  test('a refused subscribe', async () => {
    const client = fakeClient()
    client._setSubscriptions = async () => { throw refusal() }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    assertCarries(await nextRejected(w.events[Symbol.asyncIterator]()))
    w.close(); mux.close()
  })

  test('a refused refresh', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const queue = []
    let wake
    const events = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()
          await new Promise((r) => { wake = r })
        }
      },
    }
    let refuse = false
    const client = {
      __watchMux: { resolver: null },
      query: async () => { if (refuse) throw refusal(); return [{ xid: 'A', name: 'v' }] },
      watch: () => ({ events, close() {}, subscribed: async () => {}, interest: {}, setInterest() {}, _setInterest() {} }),
    }
    const w = watchQuery.xsql(client, '@search list\nproject\n  name', {}, { entity: 'project', op: 'search' })
    await w.ready()
    refuse = true
    queue.push({ type: 'record/update', record: 'A' }); wake?.()
    assertCarries(await nextRejected(w.events[Symbol.asyncIterator]()))
    w.close()
  })
})

describe('WatchMultiplexer — acting session verdicts', () => {
  const drain = async (w) => {
    const seen = []
    for await (const ev of w.events) seen.push(ev)
    return seen
  }

  test('a dead session closes only its own watches, the rest keep their records', async () => {
    const client = fakeClient()
    const posts = []
    client._setSubscriptions = async (items) => {
      posts.push(items)
      return posts.length === 1 ? { ok: true, sessions: { sa: { code: 'SESSION_INACTIVE' } } } : { ok: true }
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const a = new Watch(mux, { records: ['rA'], actingSession: 'sa' })
    const b = new Watch(mux, { records: ['rB'], actingSession: 'sb' })
    const seenA = drain(a)
    await settle(); await settle()
    assert.equal(a.closed, true)
    assert.equal(b.closed, false)
    const last = posts.at(-1)
    assert.deepEqual(last.map((i) => i.acting_sid), ['sb'], 'the next union leaves the dead sid out')
    const ended = (await seenA).find((e) => e.type === 'session/ended')
    assert.equal(ended.sid, 'sa')
    assert.equal(ended.code, 'SESSION_INACTIVE')
    b.close(); mux.close()
  })

  test('unreadable records leave the watch interest and are reported', async () => {
    const client = fakeClient()
    const posts = []
    client._setSubscriptions = async (items) => {
      posts.push(items)
      return posts.length === 1
        ? { ok: true, sessions: { sa: { code: 'RECORD_NOT_READABLE', records: ['bobs'] } } }
        : { ok: true }
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['bobs', 'r4'], actingSession: 'sa' })
    const it = w.events[Symbol.asyncIterator]()
    await settle(); await settle()
    const first = await it.next()
    assert.equal(first.value.type, 'records/unreadable')
    assert.deepEqual(first.value.records, ['bobs'])
    assert.equal(w.closed, false)
    assert.deepEqual(w.interest.records, ['r4'])
    assert.deepEqual(posts.at(-1)[0].records, ['r4'])
    w.close(); mux.close()
  })

  test('a session that loses every record keeps its watch open and drops its group', async () => {
    const client = fakeClient()
    const posts = []
    client._setSubscriptions = async (items) => {
      posts.push(items)
      return posts.length === 1
        ? { ok: true, sessions: { sa: { code: 'RECORD_NOT_READABLE', records: ['bobs'] } } }
        : { ok: true }
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['bobs'], actingSession: 'sa' })
    const it = w.events[Symbol.asyncIterator]()
    await settle(); await settle()
    const first = await it.next()
    assert.equal(first.value.type, 'records/unreadable')
    assert.equal(w.closed, false)
    assert.deepEqual(w.interest.records, [])
    assert.deepEqual(posts.at(-1), [], 'the emptied group leaves the union')
    w.close(); mux.close()
  })

  test('a session/ended push closes that sid\'s watches without a flush', async () => {
    const client = fakeClient()
    let push
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { push = r })
      yield { type: 'session/ended', sid: 'sa' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    client._setSubscriptions = async () => ({ ok: true })
    const mux = new WatchMultiplexer(client, { schema: false })
    const a = new Watch(mux, { records: ['rA'], actingSession: 'sa' })
    const b = new Watch(mux, { records: ['rB'], actingSession: 'sb' })
    await settle()
    const seenA = drain(a)
    push()
    await settle()
    assert.equal(a.closed, true)
    assert.equal(b.closed, false)
    assert.equal((await seenA)[0].type, 'session/ended')
    b.close(); mux.close()
  })
})

describe('CoalesceBuffer — record lifecycles', () => {
  const drain = async (buf) => { const out = []; buf.close(); for (;;) { const r = await buf.next(); if (r.done) return out; out.push(r.value) } }
  const ev = (type, record, after) => ({ type, record, after, changed: after ? Object.keys(after) : undefined })

  test('an insert followed by updates stays an insert with the merged after', async () => {
    const buf = new CoalesceBuffer()
    buf.push(ev('record/insert', 'x', { title: 't', year: 1 }))
    buf.push(ev('record/update', 'x', { year: 2 }))
    buf.push(ev('record/update', 'x', { year: 3 }))
    const got = await drain(buf)
    assert.equal(got.length, 1)
    assert.equal(got[0].type, 'record/insert')
    assert.deepEqual(got[0].after, { title: 't', year: 3 })
    assert.equal('before' in got[0], false)
  })

  test('a delete then an insert of the same record are both kept, in order', async () => {
    const buf = new CoalesceBuffer()
    buf.push(ev('record/update', 'x', { year: 1 }))
    buf.push(ev('record/delete', 'x'))
    buf.push(ev('record/insert', 'x', { year: 2 }))
    buf.push(ev('record/update', 'x', { year: 3 }))
    const got = await drain(buf)
    assert.deepEqual(got.map((e) => e.type), ['record/delete', 'record/insert'])
    assert.deepEqual(got[1].after, { year: 3 })
  })

  test('an update after a delete is not swallowed', async () => {
    const buf = new CoalesceBuffer()
    buf.push(ev('record/delete', 'x'))
    buf.push(ev('record/update', 'x', { year: 3 }))
    assert.deepEqual((await drain(buf)).map((e) => e.type), ['record/delete', 'record/update'])
  })

  test('a delete still supersedes pending updates', async () => {
    const buf = new CoalesceBuffer()
    buf.push(ev('record/update', 'x', { year: 1 }))
    buf.push(ev('record/delete', 'x'))
    assert.deepEqual((await drain(buf)).map((e) => e.type), ['record/delete'])
  })
})

describe('foldHistory', () => {
  const rows = [
    { 'record-xid': 'x', op: 'update', ts: 't3', seq: 3, txid: 'c', actor: 'u', request: 'r3', scope: null, 'attribute-xid': 'year', value: 13 },
    { 'record-xid': 'x', op: 'update', ts: 't2', seq: 2, txid: 'b', actor: 'u', request: 'r2', scope: null, 'attribute-xid': 'year', value: 12 },
    { 'record-xid': 'x', op: 'update', ts: 't1', seq: 1, txid: 'a', actor: 'v', request: 'r1', scope: 's', 'attribute-xid': 'title', value: 'T' },
  ]

  test('newest-first rows fold to the latest value of each attribute', () => {
    const [e] = foldHistory(rows, new Set(['x']), 't0')
    assert.deepEqual(e.after, { year: 13, title: 'T' })
  })

  test('provenance is the wire keys of the latest write', () => {
    const [e] = foldHistory(rows, new Set(['x']), 't0')
    assert.deepEqual([e.ts, e.txid, e.actor, e.request, e.scope], ['t3', 'c', 'u', 'r3', null])
    assert.equal(e.fromBackfill, true)
  })

  test('rows of one timestamp order by seq', () => {
    const same = [
      { 'record-xid': 'x', op: 'update', ts: 't5', seq: 9, 'attribute-xid': 'year', value: 2 },
      { 'record-xid': 'x', op: 'update', ts: 't5', seq: 8, 'attribute-xid': 'year', value: 1 },
    ]
    assert.equal(foldHistory(same, new Set(['x']), 't0')[0].after.year, 2)
  })

  test('a delete carries no after; rows at or before from and other records are left out', () => {
    const out = foldHistory([
      { 'record-xid': 'x', op: 'delete', ts: 't5', 'attribute-xid': '__delete__', value: null },
      { 'record-xid': 'x', op: 'update', ts: 't0', 'attribute-xid': 'year', value: 1 },
      { 'record-xid': 'y', op: 'update', ts: 't5', 'attribute-xid': 'year', value: 1 },
    ], new Set(['x']), 't0')
    assert.deepEqual(out.map((e) => [e.type, 'after' in e]), [['record/delete', false]])
  })
})

describe('interest keys', () => {
  test('an unknown key is refused by name', () => {
    const m = new WatchMultiplexer({}, { schema: false })
    assert.throws(() => new Watch(m, { records: ['x'], operations: ['update'] }),
      (e) => e instanceof WatchError && e.code === 'INVALID_INTEREST' && e.details.key === 'operations')
  })
})

describe('reconnect ordering', () => {
  const reconnecting = () => {
    const client = fakeClient()
    let reconnect, postGate
    const posted = []
    client._setSubscriptions = async (items) => { posted.push(items); if (postGate) await postGate }
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: 't9', after: { name: 'live' } }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    return { client, posted, reconnect: () => reconnect(), gate: (p) => { postGate = p } }
  }

  test('connection/resumed comes after the subscription is posted again, then the live events held meanwhile', async () => {
    const r = reconnecting()
    const mux = new WatchMultiplexer(r.client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    let release
    r.gate(new Promise((res) => { release = res }))
    r.reconnect()
    await settle()
    assert.equal(r.posted.length, 2, 'the re-post is in flight')
    const first = it.next()
    let early = null
    first.then((v) => { early = v })
    await settle()
    assert.equal(early, null, 'nothing reaches the consumer before the re-post settles')
    release()
    assert.equal((await first).value.type, 'connection/resumed')
    assert.equal((await it.next()).value.after.name, 'live')
    w.close(); mux.close()
  })

  test('a POST stuck on the dropped stream does not hold up the reconnect', async () => {
    const r = reconnecting()
    const mux = new WatchMultiplexer(r.client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    r.gate(new Promise(() => {}))
    const late = new Watch(mux, { records: ['u-2'] })
    await settle()
    r.gate(null)
    r.reconnect()
    const first = await Promise.race([it.next(), new Promise((res) => setTimeout(() => res(null), 500))])
    assert.equal(first?.value.type, 'connection/resumed')
    w.close(); late.close(); mux.close()
  })

  test('a watch added while the reconnect is posted does not hear resumed', async () => {
    const r = reconnecting()
    const mux = new WatchMultiplexer(r.client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    let release
    r.gate(new Promise((res) => { release = res }))
    r.reconnect()
    await settle()
    const fresh = new Watch(mux, { records: ['u-9'] })
    const fi = fresh.events[Symbol.asyncIterator]()
    release()
    const got = await Promise.race([fi.next(), new Promise((res) => setTimeout(() => res(null), 200))])
    assert.notEqual(got?.value?.type, 'connection/resumed')
    w.close(); fresh.close(); mux.close()
  })

  test('a watch opened between the drop and the reconnect does not hear resumed', async () => {
    const client = fakeClient()
    let drop, reopen
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { drop = r })
      yield { type: 'sse/close', stream: 's-1' }
      await new Promise((r) => { reopen = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    drop(); await settle()
    const fresh = new Watch(mux, { records: ['u-9'] })
    const fi = fresh.events[Symbol.asyncIterator]()
    reopen()
    assert.equal((await it.next()).value.type, 'connection/resumed')
    const got = await Promise.race([fi.next(), new Promise((res) => setTimeout(() => res(null), 200))])
    assert.equal(got, null)
    w.close(); fresh.close(); mux.close()
  })

  test('a re-post refusal that names a resuming watch reaches it before it closes', async () => {
    const r = reconnecting()
    const mux = new WatchMultiplexer(r.client, { schema: false })
    const w = new Watch(mux, { entities: ['moive'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    r.client._setSubscriptions = async () => { throw new SynthigyError('Unknown entity: moive', 'UNKNOWN_ENTITY', undefined, { entity: 'moive' }) }
    r.reconnect()
    const got = await Promise.race([it.next(), new Promise((res) => setTimeout(() => res(null), 500))])
    assert.equal(got?.value?.type, 'subscription/rejected')
    assert.equal(w.closed, true)
    mux.close()
  })

  test('a stream that dies while a watch resumes delivers the rejection and ends the hold', async () => {
    const client = fakeClient()
    let reconnect, die
    let releasePost
    client._setSubscriptions = async (items) => { client.calls.push(items); if (client.calls.length > 1) await new Promise((r) => { releasePost = r }) }
    client.listen = async function* () {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/close', stream: 's-1' }
      yield { type: 'sse/open', stream: 's-2' }
      yield { type: 'record/update', 'record-xid': 'u-1', ts: 't9', after: { name: 'live' } }
      await new Promise((r) => { die = r })
      throw Object.assign(new Error('gone'), { code: 'UNAUTHORIZED' })
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    reconnect(); await settle()
    die()
    const next = () => Promise.race([it.next(), new Promise((res) => setTimeout(() => res(null), 500))])
    const got = [(await next())?.value?.type, (await next())?.value?.type]
    assert.deepEqual(got, ['record/update', 'subscription/rejected'], 'the held event, then the rejection')
    releasePost(); await settle()
    assert.equal(await next(), null, 'the dead stream\'s re-post settling announces no resumed')
    w.close(); mux.close()
  })

  test('a failed re-post still announces resumed', async () => {
    const r = reconnecting()
    const mux = new WatchMultiplexer(r.client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    r.client._setSubscriptions = async () => { throw new Error('down') }
    r.reconnect()
    const types = []
    for (let i = 0; i < 3; i++) types.push((await it.next()).value.type)
    assert.equal(types[0], 'connection/resumed')
    assert.deepEqual(types.slice(1).sort(), ['record/update', 'subscription/rejected'])
    w.close(); mux.close()
  })
})

describe('schema notices', () => {
  const modelClient = (frames) => {
    const client = fakeClient()
    let go
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      await new Promise((r) => { go = r })
      for (const f of frames) yield f
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    return { client, go: () => go() }
  }
  const deploy = [
    { type: 'runtime-model', action: 'busy', busy: { action: 'deploy' } },
    { type: 'runtime-model', action: 'deploy' },
    { type: 'runtime-model', action: 'deploy' },
    { type: 'runtime-model', action: 'idle' },
  ]

  test('a deploy reaches every watch as one schema/changed', async () => {
    const m = modelClient(deploy)
    const mux = new WatchMultiplexer(m.client, { schema: false })
    const ws = [new Watch(mux, { records: ['x'] }), new Watch(mux, { entities: ['movie'] }), new SchemaWatch(mux)]
    const its = ws.map((w) => w.events[Symbol.asyncIterator]())
    await settle()
    m.go()
    for (const it of its) {
      assert.equal((await Promise.race([it.next(), new Promise((r) => setTimeout(() => r({}), 500))])).value?.type, 'schema/changed')
      const more = await Promise.race([it.next(), new Promise((r) => setTimeout(() => r(null), 100))])
      assert.equal(more, null, 'one notice per deploy')
    }
    for (const w of ws) w.close()
    mux.close()
  })

  test('a deploy notice outside busy and idle is announced at once', async () => {
    const m = modelClient([{ type: 'runtime-model', action: 'deploy' }])
    const mux = new WatchMultiplexer(m.client, { schema: false })
    const w = new Watch(mux, { records: ['x'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    m.go()
    assert.equal((await it.next()).value.type, 'schema/changed')
    w.close(); mux.close()
  })

  test('busy and idle alone are not a change', async () => {
    const m = modelClient([deploy[0], deploy[3]])
    const mux = new WatchMultiplexer(m.client, { schema: false })
    const w = new Watch(mux, { records: ['x'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    m.go()
    assert.equal(await Promise.race([it.next(), new Promise((r) => setTimeout(() => r(null), 100))]), null)
    w.close(); mux.close()
  })

  test('watchSchema opens the stream, subscribes to the model and delivers the notice', async () => {
    const m = modelClient(deploy)
    const mux = new WatchMultiplexer(m.client, { schema: false })
    const s = new SchemaWatch(mux)
    await s.subscribed()
    assert.deepEqual(m.client.calls.at(-1), [{ type: 'runtime-model' }])
    m.go()
    const it = s.events[Symbol.asyncIterator]()
    assert.deepEqual((await it.next()).value, { type: 'schema/changed' })
    s.close()
    assert.equal(s.closed, true)
    assert.equal(mux._ssePromise, null, 'closing the only watch closes the stream')
    mux.close()
  })
})

describe('QueryWatch window growth and entityOps', () => {
  const fakeFor = (run, { onSet } = {}) => {
    let fake
    const queue = []
    let wake
    const client = {
      __watchMux: { resolver: null },
      search: run,
      watch: (interest) => (fake = {
        events: { async *[Symbol.asyncIterator]() { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => { wake = r }) } } },
        close() {}, subscribed: async () => {}, interest: { ...interest },
        _setInterest(i, settled) { Object.assign(this.interest, i); onSet?.(settled) },
      }),
    }
    return { client, get fake() { return fake }, poke: (ev) => { queue.push(ev); wake?.() } }
  }
  const waitFor = async (check) => { for (let t = Date.now(); !check() && Date.now() - t < 2000;) await new Promise((r) => setTimeout(r, 20)) }

  test('entityOps is forwarded to the entity track; the default stays insert', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const a = fakeFor(async () => [{ xid: 'A' }])
    const w1 = watchQuery(a.client, 'movie', {}, ['xid'])
    await w1.ready()
    assert.deepEqual(a.fake.interest.entityOps, ['insert'])
    w1.close()
    const b = fakeFor(async () => [{ xid: 'A' }])
    const w2 = watchQuery(b.client, 'movie', {}, ['xid'], { entityOps: ['insert', 'update'] })
    await w2.ready()
    assert.deepEqual(b.fake.interest.entityOps, ['insert', 'update'])
    w2.close()
  })

  test('rows entering the window are read once more after the engine holds them', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let runs = 0
    let rows = [{ xid: 'A' }]
    const settledCalls = []
    const f = fakeFor(async () => { runs++; return rows }, { onSet: (s) => settledCalls.push(s) })
    const w = watchQuery(f.client, 'movie', {}, ['xid'])
    await w.ready()
    await waitFor(() => settledCalls.length > 0)
    const n0 = settledCalls.length
    const base = runs
    rows = [{ xid: 'A' }, { xid: 'B' }]
    f.poke({ type: 'entity/touched', entity: 'movie' })
    await waitFor(() => settledCalls.length > n0)
    const grown = settledCalls.at(-1)
    assert.equal(typeof grown, 'function', 'a grown window asks to be told when the engine holds it')
    const before = runs
    grown()
    await waitFor(() => runs > before)
    assert.ok(runs > before && before > base, 'one more read after the new interest settles')
    await waitFor(() => settledCalls.length > n0 + 1)
    assert.equal(settledCalls.at(-1), undefined, 'the same rows again do not ask for another read')
    w.close()
  })
})

describe('review fixes', () => {
  const quiet = (it, ms = 150) => Promise.race([it.next(), new Promise((r) => setTimeout(() => r(null), ms))])
  // keeps the unanswered next() so a later drain does not lose its event
  let pending = null
  const drain = async (it) => {
    const out = []
    for (;;) {
      pending ??= it.next()
      const v = await Promise.race([pending, new Promise((r) => setTimeout(() => r(null), 150))])
      if (!v || v.done) return out
      pending = null
      out.push(v.value.type)
    }
  }

  test('a stream that drops inside a deploy announces the change on reconnect and keeps announcing later deploys', async () => {
    const client = fakeClient()
    let reconnect, more
    client.listen = async function* ({ signal }) {
      yield { type: 'sse/open', stream: 's-1' }
      yield { type: 'runtime-model', action: 'busy' }
      await new Promise((r) => { reconnect = r })
      yield { type: 'sse/open', stream: 's-2' }
      await new Promise((r) => { more = r })
      yield { type: 'runtime-model', action: 'deploy' }
      await new Promise((res) => signal.addEventListener('abort', res, { once: true }))
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['x'] })
    const it = w.events[Symbol.asyncIterator]()
    await settle()
    reconnect()
    assert.deepEqual(await drain(it), ['connection/resumed', 'schema/changed'])
    more()
    assert.deepEqual(await drain(it), ['schema/changed'])
    w.close(); mux.close()
  })

  test('entity names are posted and matched in the engine\'s form, so two spellings share one poke', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const a = new Watch(mux, { entities: ['Movie'] })
    const b = new Watch(mux, { entities: ['movie', 'Movie Genre'] })
    await settle()
    assert.deepEqual(client.calls.at(-1), [{ type: 'entity', entities: ['movie', 'movie_genre'] }])
    const poke = { type: 'entity/touched', entity: 'movie', operations: ['insert'] }
    assert.equal(a._matches(poke) && b._matches(poke), true)
    a.close(); b.close(); mux.close()
  })

  test('relation names are posted and matched in the engine\'s form', async () => {
    const client = fakeClient()
    const mux = new WatchMultiplexer(client, { schema: false })
    const a = new Watch(mux, { relations: ['Movie.Actors'] })
    const b = new Watch(mux, { relations: ['movie -> actors', 'Movie Genre.genres'] })
    await settle()
    assert.deepEqual(client.calls.at(-1), [{ type: 'relation', relations: ['movie.actors', 'movie_genre.genres'] }])
    const poke = { type: 'relation/touched', relation: 'movie.actors' }
    assert.equal(a._matches(poke) && b._matches(poke), true)
    a.close(); b.close(); mux.close()
  })

  test('an entity the engine does not know rejects only the watches that name it', async () => {
    for (const code of ['UNKNOWN_ENTITY', 'ENTITY_NOT_READABLE']) {
    const client = fakeClient()
    client._setSubscriptions = async (items) => {
      client.calls.push(items)
      const bad = items.find((i) => i.type === 'entity')?.entities.find((e) => e === 'moive')
      if (bad) throw new SynthigyError(`Refused entity: ${bad}`, code, undefined, { entity: bad })
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const good = new Watch(mux, { records: ['u-1'] })
    const bad = new Watch(mux, { entities: ['moive'] })
    const gi = good.events[Symbol.asyncIterator]()
    const bi = bad.events[Symbol.asyncIterator]()
    await settle(); await settle()
    const rejected = (await bi.next()).value
    assert.equal(rejected.type, 'subscription/rejected')
    assert.equal(rejected.error.code, code)
    assert.equal(bad.closed, true)
    assert.equal(await quiet(gi), null, 'the other watch hears nothing')
    assert.deepEqual(client.calls.at(-1), [{ type: 'data', records: ['u-1'] }])
    good.close(); mux.close()
    }
  })

  const refusing = (err) => {
    const client = fakeClient()
    client._setSubscriptions = async (items) => {
      client.calls.push(items)
      if (items.some((i) => i.type === 'relation')) throw err
    }
    return client
  }

  test('a relation the engine does not know rejects only the watch that names it', async () => {
    for (const [err, name] of [
      [new SynthigyError('Unknown entity: moviez', 'UNKNOWN_ENTITY', undefined, { entity: 'moviez' }), 'Moviez.actors'],
      [new SynthigyError('Unknown relation: movie.actorz', 'UNKNOWN_RELATION', undefined, { entity: 'movie', relation: 'actorz' }), 'movie -> actorz'],
      [new SynthigyError('No read access to relation: movie.actors', 'RELATION_NOT_READABLE', undefined, { relation: 'movie.actors' }), 'movie.actors'],
      [new SynthigyError('Invalid relation name: movie.actors', 'INVALID_RELATION_NAME', undefined, { relation: 'movie.actors' }), 'movie.actors'],
    ]) {
      const client = refusing(err)
      const mux = new WatchMultiplexer(client, { schema: false })
      const good = new Watch(mux, { records: ['u-1'], entities: ['movie'] })
      const bad = new Watch(mux, { relations: [name] })
      const gi = good.events[Symbol.asyncIterator]()
      const bi = bad.events[Symbol.asyncIterator]()
      await settle(); await settle()
      assert.equal((await bi.next()).value.error.code, err.code)
      assert.equal(bad.closed, true, err.code)
      assert.equal(await quiet(gi), null, `${err.code}: a watch on the relation's entity is spared`)
      assert.deepEqual(client.calls.at(-1), [{ type: 'data', records: ['u-1'] }, { type: 'entity', entities: ['movie'] }])
      good.close(); mux.close()
    }
  })

  test('a refusal that names no watch reaches every watch', async () => {
    const client = refusing(new SynthigyError('Unknown entity: other', 'UNKNOWN_ENTITY', undefined, { entity: 'other' }))
    const mux = new WatchMultiplexer(client, { schema: false })
    const a = new Watch(mux, { records: ['u-1'] })
    const b = new Watch(mux, { relations: ['movie.actors'] })
    const its = [a, b].map((w) => w.events[Symbol.asyncIterator]())
    await settle()
    for (const it of its) assert.equal((await it.next()).value.type, 'subscription/rejected')
    a.close(); b.close(); mux.close()
  })

  test('a live query whose watch the SDK closed ends too, after the reason', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const client = {
      __watchMux: { resolver: null },
      search: async () => [{ xid: 'A' }],
      watch: () => ({
        events: { async *[Symbol.asyncIterator]() { yield { type: 'subscription/rejected', records: [] } } },
        close() {}, subscribed: async () => {}, interest: {}, _setInterest() {},
      }),
    }
    const w = watchQuery(client, 'movie', {}, ['xid'])
    await w.ready()
    const types = []
    for await (const ev of w.events) types.push(ev.type)
    assert.deepEqual(types, ['subscription/rejected'])
    assert.equal(w.closed, true)
  })

  test('refresh() after close does not read', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let runs = 0
    const client = {
      __watchMux: { resolver: null },
      search: async () => { runs++; return [{ xid: 'A' }] },
      watch: (interest) => ({
        events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}) } },
        close() {}, subscribed: async () => {}, interest: { ...interest }, _setInterest() {},
      }),
    }
    const w = watchQuery(client, 'movie', {}, ['xid'])
    await w.ready()
    w.close()
    const before = runs
    await w.refresh()
    assert.equal(runs, before)
  })

  test('_setInterest on a real watch runs settled only after the engine holds the interest', async () => {
    const client = fakeClient()
    let open
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    await settle()
    client._setSubscriptions = async (items) => { client.calls.push(items); await new Promise((r) => { open = r }) }
    let settled = false
    w._setInterest({ records: ['u-1', 'u-2'] }, () => { settled = true })
    await settle()
    assert.equal(settled, false, 'not before the POST lands')
    open()
    await settle()
    assert.equal(settled, true)
    w.close(); mux.close()
  })

  test('a closed live query never reads again', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let runs = 0
    let grown
    let wake
    const queue = []
    const client = {
      __watchMux: { resolver: null },
      search: async () => { runs++; return runs > 1 ? [{ xid: 'A' }, { xid: 'B' }] : [{ xid: 'A' }] },
      watch: (interest) => ({
        events: { async *[Symbol.asyncIterator]() { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => { wake = r }) } } },
        close() {}, subscribed: async () => {}, interest: { ...interest },
        _setInterest(i, settled) { if (settled) grown = settled },
      }),
    }
    const w = watchQuery(client, 'movie', {}, ['xid'])
    await w.ready()
    for (let t = Date.now(); !grown && Date.now() - t < 2000;) await new Promise((r) => setTimeout(r, 20))
    assert.equal(typeof grown, 'function')
    w.close()
    const before = runs
    grown()
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(runs, before)
  })
})

describe('a busy subscribe is resent until it lands', () => {
  test('two SERVER_BUSY refusals, then subscribed() resolves and no rejection reaches the watch', async () => {
    const client = fakeClient()
    let tries = 0
    client._setSubscriptions = async (items) => {
      if (++tries <= 2) throw new SynthigyError('The server is busy; retry shortly', 'SERVER_BUSY')
      client.calls.push(items)
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const it = w.events[Symbol.asyncIterator]()
    await w.subscribed()
    assert.equal(tries, 3)
    const got = await Promise.race([it.next(), new Promise((res) => setTimeout(() => res(null), 100))])
    assert.equal(got, null, 'no sentinel')
    w.close(); mux.close()
  })

  test('a refusal that would fail again still ends the watch', async () => {
    const client = fakeClient()
    let tries = 0
    client._setSubscriptions = async () => { tries++; throw new SynthigyError('no', 'FORBIDDEN') }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['u-1'] })
    const ev = await w.events[Symbol.asyncIterator]().next()
    assert.equal(ev.value.type, 'subscription/rejected')
    await settle()
    assert.equal(tries, 1, 'not resent')
    w.close(); mux.close()
  })
})

describe('audit fixes', () => {
  test('a watch made with an aborted signal still reports subscribed', async () => {
    const ac = new AbortController(); ac.abort()
    const w = new Watch(fakeMux(), { records: ['A'] }, { signal: ac.signal })
    assert.equal(w.closed, true)
    await w.subscribed()
  })

  test('relationXids is no longer an interest key', () => {
    assert.throws(() => new Watch(fakeMux(), { records: ['A'], relationXids: ['R'] }), { code: 'INVALID_INTEREST' })
  })

  test('watchQuery.xsql without opts.entity throws a coded WatchError', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    assert.throws(() => watchQuery.xsql({}, 'movie\n  xid', {}), { name: 'WatchError', code: 'INVALID_INTEREST' })
  })

  test('a live query nobody reads keeps a bounded number of events', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    let n = 0
    const client = {
      __watchMux: { resolver: null },
      search: async () => [{ xid: 'A', n: n++ }],
      watch: () => ({
        events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}) } },
        close() {}, subscribed: async () => {}, interest: {}, _setInterest() {},
      }),
    }
    const w = watchQuery(client, 'movie', {}, ['xid', 'n'])
    await w.ready()
    for (let i = 0; i < 1500; i++) await w.refresh()
    w.close()
    const types = []
    for await (const ev of w.events) types.push(ev.type)
    assert.equal(types.length, 1001)
    assert.equal(types.at(-1), 'paused')
  })

  test('unread live aggregate changes fold into one', async () => {
    const { watchSqlTemplate } = await import('../src/watch-query.js')
    let n = 0
    const client = {
      __watchMux: { resolver: null },
      sqlTemplate: async () => [{ n: n++ }],
      watch: () => ({
        events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}) } },
        close() {}, subscribed: async () => {}, interest: {}, _setInterest() {},
      }),
    }
    const w = watchSqlTemplate(client, 'SELECT 1', {}, { entities: ['movie'] })
    await w.ready()
    for (let i = 0; i < 50; i++) await w.refresh()
    w.close()
    const evs = []
    for await (const ev of w.events) evs.push(ev)
    assert.equal(evs.length, 1)
    assert.deepEqual(evs[0].before, [{ n: 0 }])
    assert.deepEqual(evs[0].after, [{ n: 51 }])
    assert.deepEqual(w.value, [{ n: 51 }])
  })

  test('reconnects pile up as one unread connection/resumed', async () => {
    const { watchQuery } = await import('../src/watch-query.js')
    const client = {
      __watchMux: { resolver: null },
      search: async () => [{ xid: 'A' }],
      watch: () => ({
        events: { async *[Symbol.asyncIterator]() {
          for (let i = 0; i < 500; i++) yield { type: 'connection/resumed', gap: [null, null] }
          await new Promise(() => {})
        } },
        close() {}, subscribed: async () => {}, interest: {}, _setInterest() {},
      }),
    }
    const w = watchQuery(client, 'movie', {}, ['xid'])
    await w.ready()
    await new Promise((r) => setTimeout(r, 20))
    w.close()
    const types = []
    for await (const ev of w.events) types.push(ev.type)
    assert.deepEqual(types, ['connection/resumed'])
  })
})
