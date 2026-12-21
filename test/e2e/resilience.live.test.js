// E2E: a watch across a dropped connection — reconnect, the gap, backfill replay, the buffer under a
// stalled consumer. A TCP proxy sits between the SDK and the engine and cuts or refuses the connection.
// Run: node --test test/e2e/resilience.live.test.js
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { newXid, eq, like } from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, record, stalled, sleep, until, holds, tag, proxy } from '../support/live.js'

const T = tag('resil')

describe('watch — across a dropped connection', { skip }, () => {
  let writer
  let px
  let watcher

  before(async () => {
    writer = connect()
    await ensureModel(writer, 'movies@0.5.json', 'movie')
  })

  afterEach(() => {
    watcher?.close()
    px?.close()
    watcher = px = null
  })

  after(async () => {
    await writer.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  async function through() {
    px = await proxy()
    watcher = connect({ endpoint: px.url })
    return watcher
  }

  async function outage(ms, during) {
    px.block()
    px.sever()
    await sleep(100)
    await during()
    await sleep(ms)
    px.unblock()
  }

  // With `c` and `xids` it also waits until the engine holds the interest again, so a write made next is live (S1 is the test that does not wait).
  async function resumed(rec, c, xids) {
    await rec.wait((e) => e.type === 'connection/resumed', 20000)
    if (c) await until(() => holds(c, xids), 10000)
  }

  it('after a cut the watch reconnects, says so once, and delivers again', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-a`, release_year: 1 })
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    await writer.stack('movie', { xid: x, release_year: 2 })
    await rec.wait((e) => e.type === 'record/update' && e.after.release_year === 2)

    px.sever()
    await resumed(rec, c, [x])
    await writer.stack('movie', { xid: x, release_year: 3 })
    await rec.wait((e) => e.type === 'record/update' && e.after.release_year === 3)

    assert.equal(rec.types().filter((t) => t === 'connection/resumed').length, 1)
    assert.equal(rec.events.filter((e) => e.type === 'record/update' && e.after.release_year === 2).length, 1, 'an event is not delivered twice')
    assert.equal(px.state.streams, 2, 'one new stream, no more')
    assert.equal(px.state.openStreams, 1, 'the old stream is gone')
    const server = (await c.subscriptions()).subscriptions.find((s) => s.type === 'data')
    assert.deepEqual(server.records, [x], 'the engine holds the interest again on the new stream')
    await writer.purge('movie', { xid: eq(x) })
  })

  it('five cuts in a row leave one stream and one subscription, and every round delivers', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-five`, release_year: 0 })
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    for (let round = 1; round <= 5; round++) {
      const before = rec.types().filter((t) => t === 'connection/resumed').length
      px.sever()
      await rec.wait(() => rec.types().filter((t) => t === 'connection/resumed').length === before + 1, 20000)
      await until(() => holds(c, [x]), 10000)
      await writer.stack('movie', { xid: x, release_year: round })
      await rec.wait((e) => e.type === 'record/update' && e.after.release_year === round, 10000)
    }
    assert.equal(px.state.openStreams, 1)
    const subs = (await c.subscriptions()).subscriptions.filter((s) => s.type === 'data')
    assert.equal(subs.length, 1)
    assert.deepEqual(subs[0].records, [x])
    await writer.purge('movie', { xid: eq(x) })
  })

  it('once resumed is announced, a write made at that instant is not lost (20 rounds)', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-instant`, release_year: 0 })
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    const lost = []
    for (let round = 1; round <= 20; round++) {
      const seen = rec.types().filter((t) => t === 'connection/resumed').length
      px.sever()
      await rec.wait(() => rec.types().filter((t) => t === 'connection/resumed').length === seen + 1, 20000)
      await writer.stack('movie', { xid: x, release_year: round })
      try {
        await rec.wait((e) => e.type === 'record/update' && e.after.release_year === round, 4000)
      } catch {
        lost.push(round)
      }
    }
    assert.deepEqual(lost, [], 'writes that followed the resumed sentinel immediately never arrived')
    await writer.purge('movie', { xid: eq(x) })
  })

  it('without backfill the gap is not replayed, and the watch is live again for what follows', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-gap`, release_year: 0 })
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    await outage(600, () => writer.stack('movie', { xid: x, release_year: 10 }))
    await resumed(rec, c, [x])
    await writer.stack('movie', { xid: x, release_year: 11 })
    await rec.wait((e) => e.type === 'record/update' && e.after.release_year === 11)
    assert.equal(rec.events.some((e) => e.after?.release_year === 10), false, 'the missed write stays missed')
    assert.equal(rec.events.some((e) => e.fromBackfill), false)
    await writer.purge('movie', { xid: eq(x) })
  })

  it('backfill replays what the gap missed, marked, in order, before the resumed sentinel', async () => {
    const c = await through()
    const [a, b] = [newXid(), newXid()]
    await writer.sync('movie', [{ xid: a, title: `${T}-bf-a`, release_year: 0 }, { xid: b, title: `${T}-bf-b`, release_year: 0 }])
    const w = c.watch({ records: [a, b] }, { backfill: true })
    const rec = record(w)
    await w.subscribed()
    await writer.stack('movie', { xid: a, release_year: 1 })
    await rec.wait((e) => e.record === a && e.after.release_year === 1)

    await outage(600, async () => {
      await writer.stack('movie', { xid: b, release_year: 7 })
      await writer.stack('movie', { xid: a, release_year: 2 })
      await writer.purge('movie', { xid: eq(b) })
    })
    await resumed(rec)

    const replayed = rec.events.filter((e) => e.fromBackfill)
    const kinds = replayed.map((e) => `${e.type}:${e.record === a ? 'a' : 'b'}`)
    assert.deepEqual(kinds.sort(), ['record/delete:b', 'record/update:a', 'record/update:b'].sort(), 'one event per record and operation')
    const idx = (e) => rec.events.indexOf(e)
    const resumedAt = rec.events.findIndex((e) => e.type === 'connection/resumed')
    assert.ok(replayed.every((e) => idx(e) < resumedAt), 'replayed events come before connection/resumed')
    assert.deepEqual(replayed.map((e) => e.ts), [...replayed.map((e) => e.ts)].sort(), 'replayed in time order')
    assert.equal(rec.events.filter((e) => e.record === a && e.after?.release_year === 1).length, 1, 'the event seen before the cut is not replayed')

    const upA = replayed.find((e) => e.type === 'record/update' && e.record === a)
    assert.equal(upA.after.release_year, 2, 'after holds the value, under its attribute name')
    await writer.purge('movie', { xid: eq(a) })
  })

  it('a replayed event names the same actor, request and txid the live event would have', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-prov`, release_year: 0 })
    const live = writer.watch({ records: [x] })
    const liveRec = record(live)
    await live.subscribed()
    const w = c.watch({ records: [x] }, { backfill: true })
    const rec = record(w)
    await w.subscribed()
    await writer.stack('movie', { xid: x, release_year: 1 })
    await rec.wait((e) => e.record === x && e.after.release_year === 1)

    await outage(500, () => writer.stack('movie', { xid: x, release_year: 2 }))
    await resumed(rec)
    const liveEv = await liveRec.wait((e) => e.record === x && e.after?.release_year === 2)
    const replay = rec.events.find((e) => e.fromBackfill && e.record === x)
    live.close()
    assert.ok(replay, 'the gap was replayed')
    assert.equal(replay.txid, liveEv.txid)
    assert.equal(replay.ts, liveEv.ts)
    assert.equal(replay.actor, liveEv.actor, 'actor')
    assert.equal(replay.request, liveEv.request, 'request')
    await writer.purge('movie', { xid: eq(x) })
  })

  it('several writes to one attribute inside one gap replay as its latest value', async () => {
    const c = await through()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-latest`, release_year: 0 })
    const w = c.watch({ records: [x] }, { backfill: true })
    const rec = record(w)
    await w.subscribed()
    await writer.stack('movie', { xid: x, release_year: 1 })
    await rec.wait((e) => e.after?.release_year === 1)

    await outage(500, async () => {
      for (const y of [11, 12, 13]) await writer.stack('movie', { xid: x, release_year: y })
    })
    await resumed(rec)
    const replay = rec.events.find((e) => e.fromBackfill && e.type === 'record/update')
    assert.equal(replay.after.release_year, 13)
    await writer.purge('movie', { xid: eq(x) })
  })

  it('backfill honours ops: an update-only watch is not handed the gap\'s delete', async () => {
    const c = await through()
    const [a, b] = [newXid(), newXid()]
    await writer.sync('movie', [{ xid: a, title: `${T}-ops-a`, release_year: 0 }, { xid: b, title: `${T}-ops-b`, release_year: 0 }])
    const w = c.watch({ records: [a, b], ops: ['update'] }, { backfill: true })
    const rec = record(w)
    await w.subscribed()
    await writer.stack('movie', { xid: a, release_year: 1 })
    await rec.wait((e) => e.record === a)
    await outage(500, async () => {
      await writer.stack('movie', { xid: a, release_year: 2 })
      await writer.purge('movie', { xid: eq(b) })
    })
    await resumed(rec)
    const types = rec.events.filter((e) => e.fromBackfill).map((e) => e.type)
    assert.deepEqual(types, ['record/update'])
    await writer.purge('movie', { xid: eq(a) })
  })

  it('replayed events outlive a small buffer: all of them, then the sentinel', async () => {
    const c = await through()
    const xs = Array.from({ length: 12 }, () => newXid())
    await writer.sync('movie', xs.map((x, i) => ({ xid: x, title: `${T}-cap-${i}`, release_year: 0 })))
    const w = c.watch({ records: xs }, { backfill: true, bufferSize: 3 })
    const slow = stalled(w)
    const probe = record(c.watch({ records: [xs[0]] }))
    await w.subscribed()
    await writer.stack('movie', { xid: xs[0], release_year: 1 })
    await probe.wait((e) => e.type === 'record/update')

    await outage(500, async () => {
      for (const [i, x] of xs.entries()) await writer.stack('movie', { xid: x, release_year: 100 + i })
    })
    await probe.wait((e) => e.type === 'connection/resumed', 20000)
    await sleep(500)
    const got = await slow.drain()
    const replayed = got.filter((e) => e.fromBackfill)
    assert.equal(replayed.length, 12, 'every gap event survived a buffer of three')
    assert.deepEqual(new Set(replayed.map((e) => e.record)), new Set(xs))
    assert.ok(got.some((e) => e.type === 'connection/resumed'))
    await writer.purge('movie', { title: like(`${T}-cap-%`) })
  })

  it('a watch opened while the engine is unreachable keeps trying and connects when it returns', async () => {
    const c = await through()
    px.block()
    const x = newXid()
    await writer.sync('movie', { xid: x, title: `${T}-late`, release_year: 0 })
    const w = c.watch({ records: [x] })
    const rec = record(w)
    let subscribed = false
    w.subscribed().then(() => { subscribed = true })
    await sleep(1500)
    assert.equal(subscribed, false, 'nothing is subscribed while the engine is out of reach')
    px.unblock()
    await until(() => subscribed, 20000)
    await writer.stack('movie', { xid: x, release_year: 5 })
    await rec.wait((e) => e.type === 'record/update' && e.after.release_year === 5)
    await writer.purge('movie', { xid: eq(x) })
  })
})

describe('watch — buffer modes with a consumer that stops reading', { skip }, () => {
  let c
  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
  })
  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  async function writes(x, n) {
    await c.sync('movie', { xid: x, title: `${T}-buf`, release_year: 0 })
    for (let i = 1; i <= n; i++) await c.stack('movie', { xid: x, release_year: i })
  }

  it('coalesce folds repeated updates of one record into the latest state', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const slow = stalled(w)
    await w.subscribed()
    await writes(x, 9)
    await sleep(400)
    const got = await slow.drain()
    w.close()
    assert.equal(got.length, 1, JSON.stringify(got.map((e) => e.type)))
    assert.equal(got[0].after.release_year, 9, 'the folded event holds the newest value')
    assert.ok(got[0].changed.includes('release_year'))
    await c.purge('movie', { xid: eq(x) })
  })

  it('lossless drops nothing that reached it; updates the server merged are flagged', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] }, { backpressure: 'lossless' })
    const slow = stalled(w)
    await w.subscribed()
    await writes(x, 9)
    await sleep(400)
    const got = await slow.drain()
    w.close()
    assert.equal(got[0].type, 'record/insert')
    const updates = got.slice(1)
    assert.ok(updates.every((e) => e.type === 'record/update'), JSON.stringify(got.map((e) => e.type)))
    const years = updates.map((e) => e.after.release_year)
    assert.deepEqual(years, [...years].sort((a, b) => a - b), 'in write order')
    assert.equal(years.at(-1), 9, 'the newest value arrives')
    if (updates.length < 9) assert.ok(updates.some((e) => e.merged === true), 'fewer updates than writes means some were merged, and say so')
    await c.purge('movie', { xid: eq(x) })
  })

  it('lossless past its buffer says paused instead of growing', async () => {
    const xs = Array.from({ length: 6 }, () => newXid())
    const w = c.watch({ records: xs }, { backpressure: 'lossless', bufferSize: 4 })
    const slow = stalled(w)
    await w.subscribed()
    for (const x of xs) await c.sync('movie', { xid: x, title: `${T}-buf`, release_year: 0 })
    await sleep(400)
    const got = await slow.drain()
    w.close()
    assert.ok(got.some((e) => e.type === 'paused'), JSON.stringify(got.map((e) => e.type)))
    assert.ok(got.length <= 5 + 1)
    for (const x of xs) await c.purge('movie', { xid: eq(x) })
  })

  it('coalesce never drops a record past bufferSize: every record, in order', async () => {
    const xs = Array.from({ length: 10 }, () => newXid())
    const w = c.watch({ records: xs }, { bufferSize: 4 })
    const slow = stalled(w)
    await w.subscribed()
    for (const [i, x] of xs.entries()) await c.sync('movie', { xid: x, title: `${T}-cap2-${i}`, release_year: i })
    await sleep(400)
    const got = await slow.drain()
    w.close()
    assert.deepEqual(got.map((e) => e.record), xs, 'records do not count against bufferSize')
    await c.purge('movie', { title: like(`${T}-cap2-%`) })
  })

  it('a record deleted and created again under the same xid is not left looking deleted', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const slow = stalled(w)
    await w.subscribed()
    await c.sync('movie', { xid: x, title: `${T}-again`, release_year: 1 })
    await c.purge('movie', { xid: eq(x) })
    await c.sync('movie', { xid: x, title: `${T}-again`, release_year: 2 })
    await sleep(400)
    const got = await slow.drain()
    w.close()
    const last = got[got.length - 1]
    assert.notEqual(last.type, 'record/delete', `the record exists, the last thing the consumer was told is ${last.type}`)
    await c.purge('movie', { xid: eq(x) })
  })

  it('an insert followed by updates is still reported as an insert', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const slow = stalled(w)
    await w.subscribed()
    await writes(x, 3)
    await sleep(400)
    const got = await slow.drain()
    w.close()
    assert.equal(got.length, 1)
    assert.equal(got[0].type, 'record/insert', 'the consumer never saw this record: it must be told it is new')
    assert.equal(got[0].after.release_year, 3)
    await c.purge('movie', { xid: eq(x) })
  })
})
