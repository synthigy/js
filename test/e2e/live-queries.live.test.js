// E2E: live result sets — watchQuery (search and XSQL forms), watchSqlTemplate, watchSchema — against a real engine.
// Run: node --test test/e2e/live-queries.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { newXid, eq, like } from '../../src/index.js'
import { readFileSync } from 'node:fs'
import { skip, connect, closeAll, ensureModel, record, sleep, until, holds, tag, proxy } from '../support/live.js'

const T = tag('live')
const byTitle = (rows) => rows.map((r) => r.title).sort()

describe('watchQuery — a live result set', { skip }, () => {
  let c

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
  })

  after(async () => {
    await c.purge('movie', { title: like(`%${T}%`) }).catch(() => {})
    await c.purge('movie_actor', { name: like(`%${T}%`) }).catch(() => {})
    closeAll()
  })

  const open = async (name, extra = {}, selection = { xid: null, title: null, release_year: null }, opts) => {
    const w = c.watchQuery('movie', { title: like(`${T}-${name}%`), ...extra }, selection, opts)
    await w.ready()
    return { w, rec: record(w) }
  }

  it('the snapshot is what search returns, in the same order', async () => {
    await c.sync('movie', [3, 1, 2].map((n) => ({ xid: newXid(), title: `${T}-snap-${n}`, release_year: 2000 + n })))
    const args = { title: like(`${T}-snap%`), _order_by: [['release_year', 'desc']] }
    const sel = { xid: null, title: null, release_year: null }
    const w = c.watchQuery('movie', args, sel)
    await w.ready()
    assert.deepEqual(w.list(), await c.search('movie', args, sel))
    assert.deepEqual(w.initial, w.list())
    w.close()
  })

  it('starts empty, then an insert is query/added with exactly the selected fields', async () => {
    const { w, rec } = await open('add')
    assert.deepEqual(w.list(), [])
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-add-1`, release_year: 1999, poster: 'p.jpg' })
    const ev = await rec.wait((e) => e.type === 'query/added')
    assert.deepEqual(ev.record, { xid: x, title: `${T}-add-1`, release_year: 1999 }, 'unselected poster is not there')
    assert.ok(ev.ts, 'an insert is noticed through an entity poke, which carries a time only')
    assert.deepEqual(w.list(), [ev.record])
    w.close()
  })

  it('an update inside the window is query/changed with before, after and the changed names', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-chg-1`, release_year: 1990 })
    const { w, rec } = await open('chg')
    await c.stack('movie', { xid: x, release_year: 1991 })
    const ev = await rec.wait((e) => e.type === 'query/changed')
    assert.deepEqual(ev.changed, ['release_year'])
    assert.deepEqual(ev.before, { release_year: 1990 })
    assert.deepEqual(ev.after, { release_year: 1991 })
    assert.equal(ev.record.release_year, 1991)
    assert.equal(w.list()[0].release_year, 1991)
    assert.ok(ev.ts && ev.txid && ev.request && ev.actor, 'a record event names the write that caused it')
    w.close()
  })

  it('a delete is query/removed with the record xid, and the list shrinks', async () => {
    const [a, b] = [newXid(), newXid()]
    await c.sync('movie', [{ xid: a, title: `${T}-del-a`, release_year: 1 }, { xid: b, title: `${T}-del-b`, release_year: 2 }])
    const { w, rec } = await open('del')
    await c.purge('movie', { xid: eq(a) })
    const ev = await rec.wait((e) => e.type === 'query/removed')
    assert.equal(ev.recordXid, a)
    assert.deepEqual(w.list().map((r) => r.xid), [b])
    w.close()
  })

  it('an update that takes a row out of the filter removes it', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-out-1`, release_year: 1 })
    const { w, rec } = await open('out')
    await c.stack('movie', { xid: x, title: `elsewhere-${T}` })
    const ev = await rec.wait((e) => e.type === 'query/removed')
    assert.equal(ev.recordXid, x)
    assert.deepEqual(w.list(), [])
    w.close()
  })

  it('with entityOps update, an update that brings an existing row into the filter adds it', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `elsewhere-${T}-in`, release_year: 1 })
    const { w, rec } = await open('in', {}, undefined, { entityOps: ['insert', 'update'] })
    await c.stack('movie', { xid: x, title: `${T}-in-1` })
    const ev = await rec.wait((e) => e.type === 'query/added', 3000)
    assert.equal(ev.record.xid, x)
    w.close()
  })

  it('refresh() picks up what the watch could not see coming', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `elsewhere-${T}-rf`, release_year: 1 })
    const { w, rec } = await open('rf')
    await c.stack('movie', { xid: x, title: `${T}-rf-1` })
    await w.refresh()
    const ev = await rec.wait((e) => e.type === 'query/added')
    assert.equal(ev.record.xid, x)
    w.close()
  })

  it('a top-2 window moves: a newer row pushes the oldest out, a delete lets the next one in', async () => {
    const ids = [newXid(), newXid(), newXid()]
    await c.sync('movie', ids.map((xid, i) => ({ xid, title: `${T}-top-${i}`, release_year: 2000 + i })))
    const { w, rec } = await open('top', { _limit: 2, _order_by: [['release_year', 'desc']] })
    assert.deepEqual(w.list().map((r) => r.release_year), [2002, 2001])

    const fresh = newXid()
    await c.sync('movie', { xid: fresh, title: `${T}-top-new`, release_year: 2010 })
    await rec.wait((e) => e.type === 'query/added' && e.record.xid === fresh)
    await rec.wait((e) => e.type === 'query/removed' && e.recordXid === ids[1])
    assert.deepEqual(w.list().map((r) => r.release_year), [2010, 2002])

    await until(() => holds(c, [fresh]), 5000)
    await c.purge('movie', { xid: eq(fresh) })
    await rec.wait((e) => e.type === 'query/added' && e.record.xid === ids[1])
    assert.deepEqual(w.list().map((r) => r.release_year), [2002, 2001])
    w.close()
  })

  it('a row that has just entered the window is watched at once: a write made right after it appears is not lost', async () => {
    const px = await proxy()
    const slow = connect({ endpoint: px.url })
    const w = slow.watchQuery('movie', { title: like(`${T}-race%`), _limit: 1, _order_by: [['release_year', 'desc']] }, { xid: null, title: null, release_year: null })
    await w.ready()
    const rec = record(w)
    px.delay(400)
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-race-new`, release_year: 2 })
    await rec.wait((e) => e.type === 'query/added' && e.record.xid === x, 5000)
    await c.purge('movie', { xid: eq(x) })
    await rec.wait((e) => e.type === 'query/removed' && e.recordXid === x, 4000)
    w.close()
  })

  it('nested rows are live: renaming an actor, linking and unlinking one all reach the movie', async () => {
    const [m, a1, a2] = [newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [{ xid: a1, name: `${T}-n-ann` }, { xid: a2, name: `${T}-n-bo` }])
    await c.sync('movie', { xid: m, title: `${T}-nest-1`, release_year: 1, actors: [{ xid: a1 }] })
    const { w, rec } = await open('nest', {}, { xid: null, title: null, actors: { xid: null, name: null } })
    const names = () => (w.list()[0].actors ?? []).map((a) => a.name).sort()
    assert.deepEqual(names(), [`${T}-n-ann`])

    await c.stack('movie_actor', { xid: a1, name: `${T}-n-ann2` })
    await rec.wait((e) => e.type === 'query/changed')
    assert.deepEqual(names(), [`${T}-n-ann2`], 'a nested row changed')

    await c.stack('movie', { xid: m, actors: [{ xid: a2 }] })
    await until(() => names().length === 2)
    assert.deepEqual(names(), [`${T}-n-ann2`, `${T}-n-bo`], 'a link added a nested row')

    await c.slice('movie', { xid: eq(m) }, { actors: [{ args: { xid: eq(a1) } }] })
    await until(() => names().length === 1)
    assert.deepEqual(names(), [`${T}-n-bo`], 'an unlink took one away')
    w.close()
  })

  it('a burst of writes ends with the list equal to the truth, each row added once', async () => {
    const xs = Array.from({ length: 10 }, () => newXid())
    const { w, rec } = await open('burst')
    await c.sync('movie', xs.map((xid, i) => ({ xid, title: `${T}-burst-${i}`, release_year: i })))
    for (let round = 1; round <= 3; round++) {
      await Promise.all(xs.map((xid, i) => c.stack('movie', { xid, release_year: round * 100 + i })))
    }
    await until(async () => {
      const truth = await c.search('movie', { title: like(`${T}-burst%`) }, { xid: null, release_year: null })
      return truth.length === 10 && w.list().length === 10 && truth.every((t) => w.list().find((r) => r.xid === t.xid)?.release_year === t.release_year)
    }, 15000)
    const adds = rec.events.filter((e) => e.type === 'query/added').map((e) => e.record.xid)
    assert.equal(new Set(adds).size, adds.length, 'no row announced twice')
    assert.equal(adds.length, 10)
    w.close()
  })

  it('two live queries on one client are independent, and closing one leaves the other running', async () => {
    const one = await open('two-a')
    const two = await open('two-b')
    await c.sync('movie', [{ xid: newXid(), title: `${T}-two-a-1`, release_year: 1 }, { xid: newXid(), title: `${T}-two-b-1`, release_year: 1 }])
    await one.rec.wait((e) => e.type === 'query/added')
    await two.rec.wait((e) => e.type === 'query/added')
    assert.equal(one.w.list().length, 1)
    assert.equal(two.w.list().length, 1)
    one.w.close()
    await c.sync('movie', { xid: newXid(), title: `${T}-two-b-2`, release_year: 2 })
    await two.rec.wait((e) => e.type === 'query/added' && e.record.release_year === 2)
    assert.equal(one.rec.events.length, 1, 'the closed query hears nothing more')
    two.w.close()
  })

  it('a live query naming an entity the engine does not know is rejected alone; the others keep running', async () => {
    const ok = await open('alone')
    const bad = c.watchQuery.xsql(`movie (title like ?q:string)\n  xid`, { q: `${T}-alone%` }, { entity: 'moive' })
    const badRec = record(bad)
    const ev = await badRec.wait((e) => e.type === 'subscription/rejected')
    assert.equal(ev.error.code, 'UNKNOWN_ENTITY')
    await c.sync('movie', { xid: newXid(), title: `${T}-alone-1`, release_year: 1 })
    await ok.rec.wait((e) => e.type === 'query/added')
    assert.equal(ok.rec.events.some((e) => e.type === 'subscription/rejected'), false)
    await badRec.pump
    assert.equal(bad.closed, true, 'the refused query ends')
    ok.w.close()
  })

  it('a relation typo is rejected alone', async () => {
    const ok = await open('reltypo')
    const bad = c.watch({ relations: ['Moviez.actors'] })
    const badRec = record(bad)
    assert.equal((await badRec.wait((e) => e.type === 'subscription/rejected')).error.code, 'UNKNOWN_ENTITY')
    await badRec.pump
    await c.sync('movie', { xid: newXid(), title: `${T}-reltypo-1`, release_year: 1 })
    await ok.rec.wait((e) => e.type === 'query/added')
    ok.w.close()
  })

  it('two spellings of one entity both hear an insert', async () => {
    const a = c.watch({ entities: ['Movie'] })
    const b = c.watch({ entities: ['movie'] })
    const ra = record(a), rb = record(b)
    await Promise.all([a.subscribed(), b.subscribed()])
    await c.sync('movie', { xid: newXid(), title: `${T}-spell-1`, release_year: 1 })
    await ra.wait((e) => e.type === 'entity/touched')
    await rb.wait((e) => e.type === 'entity/touched')
    a.close(); b.close()
  })

  it('close() ends the event stream; an AbortSignal does the same', async () => {
    const { w, rec } = await open('close')
    w.close()
    await rec.pump
    const ac = new AbortController()
    const w2 = c.watchQuery('movie', { title: like(`${T}-close%`) }, { xid: null }, { signal: ac.signal })
    await w2.ready()
    const rec2 = record(w2)
    ac.abort()
    await rec2.pump
    assert.equal(rec2.ended, true)
  })

  it('a query the engine refuses fails ready() with the engine\'s code and says so as an event', async () => {
    const w = c.watchQuery('no_such_entity', {}, { xid: null })
    const rec = record(w)
    await assert.rejects(w.ready(), { code: 'UNKNOWN_ENTITY' })
    const ev = await rec.wait((e) => e.type === 'subscription/rejected')
    assert.equal(ev.error.code, 'UNKNOWN_ENTITY')
    w.close()
  })

  it('the XSQL form takes parameters and needs the root entity named', async () => {
    assert.throws(() => c.watchQuery.xsql('movie\n  xid', {}), /requires opts.entity/)
    await c.sync('movie', [{ xid: newXid(), title: `${T}-x-old`, release_year: 1950 }, { xid: newXid(), title: `${T}-x-new`, release_year: 2005 }])
    const w = c.watchQuery.xsql(
      `movie (release_year > ?since:int=0, title like ?q:string, order by release_year asc)\n  xid\n  title\n  release_year`,
      { since: 1990, q: `${T}-x-%` }, { entity: 'movie' })
    await w.ready()
    const rec = record(w)
    assert.deepEqual(byTitle(w.list()), [`${T}-x-new`])
    await c.sync('movie', { xid: newXid(), title: `${T}-x-newer`, release_year: 2020 })
    await rec.wait((e) => e.type === 'query/added')
    assert.deepEqual(byTitle(w.list()), [`${T}-x-new`, `${T}-x-newer`])
    w.close()
  })

  it('the example in WATCH.md runs as written', async () => {
    const w = c.watchQuery.xsql(
      `movie (release_year > ?since:int, limit 20)\n  xid\n  title\n  release_year`,
      { since: 1990 },
      { entity: 'movie' })
    await w.ready()
    assert.ok(Array.isArray(w.list()))
    w.close()
  })
})

describe('watchSqlTemplate — a live aggregate', { skip }, () => {
  let c

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
  })

  after(async () => {
    await c.purge('movie', { title: like(`%${T}%`) }).catch(() => {})
    closeAll()
  })

  const sumSql = 'SELECT count(*) AS n, coalesce(sum(release_year), 0) AS s FROM {movie} WHERE title LIKE ?p:string'

  it('snapshots, then reports before and after as rows come, change and go', async () => {
    const w = c.watchSqlTemplate(sumSql, { p: `${T}-sql%` }, { entities: ['movie'] })
    await w.ready()
    const rec = record(w)
    assert.deepEqual(w.first, { n: 0, s: 0 })

    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-sql-1`, release_year: 10 })
    const ins = await rec.wait((e) => e.type === 'result/changed' && e.after[0].n === 1)
    assert.deepEqual(ins.before, [{ n: 0, s: 0 }])
    assert.deepEqual(ins.after, [{ n: 1, s: 10 }])

    await c.stack('movie', { xid: x, release_year: 30 })
    await rec.wait((e) => e.type === 'result/changed' && e.after[0].s === 30)

    await c.purge('movie', { xid: eq(x) })
    await rec.wait((e) => e.type === 'result/changed' && e.after[0].n === 0)
    assert.deepEqual(w.first, { n: 0, s: 0 })
    w.close()
  })

  it('does not wake for a change that leaves the result as it was', async () => {
    const w = c.watchSqlTemplate(sumSql, { p: `${T}-quiet%` }, { entities: ['movie'] })
    await w.ready()
    const rec = record(w)
    await c.sync('movie', { xid: newXid(), title: `${T}-elsewhere`, release_year: 5 })
    await sleep(500)
    assert.deepEqual(rec.events.filter((e) => e.type === 'result/changed'), [])
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-quiet-1`, release_year: 1 })
    await rec.wait((e) => e.type === 'result/changed')
    assert.equal(rec.events.filter((e) => e.type === 'result/changed').length, 1)
    w.close()
  })

  it('needs to be told what it reads', () => {
    assert.throws(() => c.watchSqlTemplate(sumSql, { p: 'x' }, {}), { code: 'INVALID_INTEREST' })
    assert.throws(() => c.watchSqlTemplate(sumSql, { p: 'x' }), { code: 'INVALID_INTEREST' })
  })

  it('a template the engine refuses fails ready()', async () => {
    const w = c.watchSqlTemplate('DELETE FROM {movie}', {}, { entities: ['movie'] })
    await assert.rejects(w.ready(), { code: 'QUERY_NOT_SELECT' })
    w.close()
  })
})

describe('model deploys', { skip }, () => {
  let c
  let fixture

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    fixture = readFileSync(new URL('../fixtures/e2e/helpdesk@0.1.0.json', import.meta.url), 'utf8')
  })

  after(async () => {
    await c.deploy(fixture).catch(() => {})
    closeAll()
  })

  it('deploy and destroy change what schema() shows, and a destroy is repeatable', async () => {
    const ack = await c.deploy(fixture)
    assert.equal(ack.deployed, true)
    assert.ok((await c.schema()).entities.ticket, 'deployed: the entity is there')
    assert.equal(await c.destroy(ack.dataset), true)
    assert.equal((await c.schema()).entities.ticket, undefined, 'destroyed: the entity is gone')
    assert.equal(await c.destroy(ack.dataset), true, 'destroying twice is not an error')
    const again = await c.deploy(fixture)
    assert.equal(again.dataset, ack.dataset, 'the same model keeps its dataset xid')
    assert.ok((await c.schema()).entities.ticket)
  })

  it('a watch hears schema/changed when a model is deployed or destroyed', async () => {
    const x = newXid()
    const w = c.watch({ records: [x] })
    const rec = record(w)
    await w.subscribed()
    const ack = await c.deploy(fixture)
    await c.destroy(ack.dataset)
    await rec.wait((e) => e.type === 'schema/changed', 5000)
    await c.deploy(fixture)
    w.close()
  })

  it('watchSchema() delivers the same notice', async () => {
    const w = c.watchSchema()
    const rec = record(w)
    await sleep(300)
    const ack = await c.deploy(fixture)
    await c.destroy(ack.dataset)
    await rec.wait((e) => e.type === 'schema/changed', 5000)
    await c.deploy(fixture)
    w.close()
  })
})
