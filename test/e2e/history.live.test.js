// E2E: the temporal surface — getAt, diff, events, since, timeline — on an audited entity, against a real engine.
// Needs an engine with the audit module (Movie carries audit/persist). Run: node --test test/e2e/history.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { newXid, eq, like } from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, sleep, tag, seedSession } from '../support/live.js'

const T = tag('hist')

describe('history — a record through time', { skip }, () => {
  let c
  let me
  let name // attribute xid -> name
  let attr // attribute name -> xid

  const named = (m) => m && Object.fromEntries(Object.entries(m).map(([k, v]) => [name[k] ?? k, v]))
  const nameOf = (e) => name[e['attribute-xid']] ?? e['attribute-xid']
  const moment = async () => { await sleep(25); const t = new Date().toISOString(); await sleep(25); return t }

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    me = (await c.whoami()).xid
    const s = await c.schema()
    attr = s.entities.movie.xids.attributes
    name = Object.fromEntries(Object.entries(attr).map(([n, x]) => [x, n]))
  })

  after(async () => {
    await c.purge('movie', { title: like(`%${T}%`) }).catch(() => {})
    await c.purge('movie_actor', { name: like(`${T}%`) }).catch(() => {})
    await c.purge('user', { name: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  // insert, update, relation link + unlink, update, delete — with a moment after each
  async function life() {
    const [m, a] = [newXid(), newXid()]
    await c.sync('movie_actor', { xid: a, name: `${T}-actor-${a}` })
    const t = { start: await moment() }
    await c.sync('movie', { xid: m, title: `${T}-life`, release_year: 1980 }); t.created = await moment()
    await c.stack('movie', { xid: m, release_year: 1981 }); t.year = await moment()
    await c.stack('movie', { xid: m, actors: [{ xid: a }] }); t.linked = await moment()
    await c.slice('movie', { xid: eq(m) }, { actors: [{ args: { xid: eq(a) } }] }); t.unlinked = await moment()
    await c.stack('movie', { xid: m, title: `${T}-life2` }); t.title = await moment()
    await c.purge('movie', { xid: eq(m) }); t.deleted = await moment()
    return { m, a, t }
  }

  it('getAt gives the record as it stood at each moment, and nothing before or after its life', async () => {
    const { m, t } = await life()
    const at = async (when, opts) => named(await c.history.getAt(m, when, opts))

    assert.equal(await c.history.getAt(m, t.start), null, 'before it existed')
    const born = await at(t.created)
    assert.equal(born.title, `${T}-life`)
    assert.equal(born.release_year, 1980)
    assert.equal((await at(t.year)).release_year, 1981)
    assert.equal((await at(t.year)).title, `${T}-life`, 'an attribute not touched keeps its value')
    assert.equal((await at(t.title)).title, `${T}-life2`)
    assert.equal((await at(t.title)).release_year, 1981)

    assert.equal(await c.history.getAt(m, t.deleted), null, 'deleted')
    const last = await at(t.deleted, { includeDeleted: true })
    assert.equal(last.title, `${T}-life2`, 'includeDeleted gives the last state')
    assert.equal(await c.history.getAt(newXid(), t.deleted), null, 'a record that never was')
  })

  it('diff names what changed between two moments, and nothing between a moment and itself', async () => {
    const { m, t } = await life()
    const d = await c.history.diff(m, t.created, t.year)
    assert.deepEqual(named(d.before).release_year, 1980)
    assert.deepEqual(named(d.after).release_year, 1981)
    assert.deepEqual(d.changed.map((x) => name[x]).sort(), ['modified_on', 'release_year'])
    assert.equal(named(d.after).title, `${T}-life`, 'both sides are whole records')

    assert.deepEqual((await c.history.diff(m, t.year, t.year)).changed, [])
    const wide = await c.history.diff(m, t.created, t.title)
    assert.deepEqual(wide.changed.map((x) => name[x]).sort(), ['modified_on', 'release_year', 'title'])
  })

  it('events lists every written attribute, newest first, inside the window asked for', async () => {
    const { m, t } = await life()
    const all = await c.history.events({ recordXid: m, between: [t.start, t.deleted] })
    assert.ok(all.every((e, i) => i === 0 || all[i - 1].ts >= e.ts), 'newest first')
    assert.equal(all[0].op, 'delete')
    assert.deepEqual(
      all.filter((e) => e.op === 'insert' && e.track === 'entity').map(nameOf).sort(),
      ['created_by', 'created_on', 'modified_by', 'modified_on', 'poster', 'release_year', 'title'],
      'an insert is one row per attribute')
    for (const e of all) {
      assert.equal(e['record-xid'], m)
      assert.equal(e.actor, me)
      assert.ok(e.txid && e.request && e.ts)
    }

    const window = await c.history.events({ recordXid: m, between: [t.linked, t.deleted] })
    assert.deepEqual(window.filter((e) => e.track === 'entity').map((e) => `${e.op}:${nameOf(e)}`).sort(),
      ['delete:__delete__', 'update:modified_on', 'update:title'])

    assert.equal((await c.history.events({ recordXid: m, between: [t.start, t.deleted], limit: 2 })).length, 2)
    assert.deepEqual(await c.history.events({ recordXid: newXid(), between: [t.start, t.deleted] }), [])
  })

  it('relation links and unlinks are their own track', async () => {
    const { m, a, t } = await life()
    const rel = await c.history.events({ recordXid: m, between: [t.start, t.deleted], track: 'relation' })
    assert.deepEqual(rel.map((e) => e.op), ['unlink', 'link'], 'newest first')
    for (const e of rel) {
      assert.equal(e.track, 'relation')
      assert.deepEqual([e['from-xid'], e['to-xid']].sort(), [m, a].sort())
    }
    const entity = await c.history.events({ recordXid: m, between: [t.start, t.deleted] })
    assert.ok(entity.every((e) => e.track === 'entity'), 'entity is the default track')
  })

  it('since returns what came after the cursor, oldest first, and honours the limit', async () => {
    const { m, t } = await life()
    const rows = (await c.history.since({ cursor: t.start, limit: 500 })).filter((e) => e['record-xid'] === m)
    assert.ok(rows.length >= 12)
    assert.ok(rows.every((e) => e.ts > t.start), 'strictly after the cursor')
    assert.ok(rows.every((e, i) => i === 0 || rows[i - 1].ts <= e.ts), 'oldest first')
    assert.deepEqual(await c.history.since({ cursor: t.deleted, limit: 500 }).then((r) => r.filter((e) => e['record-xid'] === m)), [])
    assert.equal((await c.history.since({ cursor: t.start, limit: 3 })).length, 3)
    assert.ok((await c.history.since({ cursor: t.start, track: 'relation', limit: 500 })).every((e) => e.track === 'relation'))
  })

  it('paging with since by the last seq reaches every row once, also when one write shares a timestamp', async () => {
    const xs = Array.from({ length: 6 }, newXid)
    const start = await moment()
    await c.sync('movie', xs.map((xid, i) => ({ xid, title: `${T}-page-${i}`, release_year: i })))
    const key = (e) => `${e.seq}/${e['attribute-xid']}`
    let want = []
    for (let i = 0; i < 50 && new Set(want.map((k) => k.split('/')[0])).size < 6; i++) {
      await sleep(100)
      want = (await c.history.since({ cursor: start, limit: 1000 })).filter((e) => xs.includes(e['record-xid'])).map(key).sort()
    }
    assert.ok(want.length > 6, 'every insert writes several rows under one seq')
    let seq = 0
    const got = []
    for (let i = 0; i < 100; i++) {
      const page = await c.history.since({ cursor: start, seq, limit: 5 })
      if (!page.length) break
      got.push(...page)
      seq = page[page.length - 1].seq
    }
    assert.deepEqual(got.filter((e) => xs.includes(e['record-xid'])).map(key).sort(), want)
  })

  it('timeline groups the same rows by actor or by request', async () => {
    const { m, t } = await life()
    const byActor = await c.history.timeline({ between: [t.start, t.deleted], groupBy: 'actor' })
    assert.deepEqual(Object.keys(byActor), [me])
    assert.ok(byActor[me].filter((e) => e['record-xid'] === m).length >= 12)

    const byRequest = await c.history.timeline({ between: [t.start, t.deleted], groupBy: 'request' })
    for (const [req, rows] of Object.entries(byRequest)) assert.ok(rows.every((e) => e.request === req))
    const mine = Object.values(byRequest).filter((rows) => rows.some((e) => e['record-xid'] === m))
    assert.equal(mine.length, 4, 'create, year, title, delete: one request each; the timeline is the entity track')
    assert.ok(Object.values(byRequest).flat().every((e) => e.track === 'entity'))
  })

  it('a write made through a session is the session\'s user in the history', async () => {
    const u = newXid()
    await c.stack('user', { xid: u, name: `${T}-user`, type: 'PERSON', active: true })
    const sid = await seedSession(c, u)
    const m = newXid()
    const t0 = await moment()
    await c.sync('movie', { xid: m, title: `${T}-by-user`, release_year: 1 }, { actingSession: sid })
    const rows = await c.history.events({ recordXid: m, between: [t0, new Date().toISOString()] })
    assert.ok(rows.length > 0)
    assert.deepEqual([...new Set(rows.map((e) => e.actor))], [u])
    assert.notEqual(u, me)
  })

  it('HistoryEvent in the typings is what the engine sends', async () => {
    const m = newXid()
    const t0 = await moment()
    await c.sync('movie', { xid: m, title: `${T}-types`, release_year: 1 })
    const [ev] = await c.history.events({ recordXid: m, between: [t0, new Date().toISOString()] })
    for (const field of ['ts', 'seq', 'txid', 'track', 'op', 'actor', 'request', 'scope', 'via-client', 'tenant-xid', 'record-xid', 'entity-xid', 'attribute-xid', 'value']) {
      assert.ok(field in ev, `HistoryEvent.${field} is on the wire`)
    }
    for (const field of ['recordXid', 'attributeXid', 'actorXid', 'requestId']) {
      assert.equal(field in ev, false, `${field} is not on the wire`)
    }
  })
})
