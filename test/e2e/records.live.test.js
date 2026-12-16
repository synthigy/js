// E2E: reading and writing records through the SDK against a real engine — filters, order, paging,
// relations, the five write verbs, error shapes, XSQL, SQL templates, record locks.
// The assertions follow core/docs/DATA.md and sdk/js/docs/WIRE-FORMAT.md. Run: node --test test/e2e/records.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  newXid, SynthigyError, rel, eq, neq, gt, gte, lt, lte, in_, nin, like, ilike, isNull, isNotNull, and, or, not, op, typedOp,
} from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, proxy, tag } from '../support/live.js'

const T = tag('rec')

describe('records — reading', { skip }, () => {
  let c
  let ann
  let bo
  let cy
  let movies // [{ n, xid, ... }] by n = 1..6

  const titles = (rows) => rows.map((r) => r.title.slice(T.length + 1)).sort()
  const mine = { title: like(`${T}-m%`) }
  const sel = { xid: null, title: null }

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    ;[ann, bo, cy] = [newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [
      { xid: ann, name: `${T}-ann`, birth_year: 1950, nationality: 'US', popularity: 7.5 },
      { xid: bo, name: `${T}-bo`, birth_year: 1970, nationality: 'GB', popularity: 3.25 },
      { xid: cy, name: `${T}-cy` },
    ])
    const spec = [
      [1, 1979, 'p1', [ann, bo]], [2, 1982, null, [ann]], [3, 1986, null, []],
      [4, 1986, 'p4', [bo]], [5, 1995, 'p5', []], [6, 2001, null, []],
    ]
    movies = spec.map(([n, year, poster, as]) => ({ n, xid: newXid(), release_year: year, poster, title: `${T}-m${n}`, actors: as.map((xid) => ({ xid })) }))
    await c.sync('movie', movies.map(({ n: _n, poster, ...m }) => (poster ? { ...m, poster } : m)))
  })

  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    await c.purge('movie_actor', { name: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('returns the selected fields and the xid; with no selection, the xid alone', async () => {
    const [row] = await c.search('movie', { xid: eq(movies[0].xid) }, { title: null, release_year: null })
    assert.deepEqual(Object.keys(row).sort(), ['release_year', 'title', 'xid'])
    assert.deepEqual(Object.keys((await c.search('movie', { xid: eq(movies[0].xid) }))[0]), ['xid'])
    assert.deepEqual(Object.keys((await c.search('movie', { xid: eq(movies[0].xid) }, ['title', 'poster']))[0]).sort(), ['poster', 'title', 'xid'], 'a list of names works too')
    assert.deepEqual(Object.keys((await c.search('movie', { xid: eq(movies[0].xid) }, { title: true }))[0]).sort(), ['title', 'xid'], 'true works like null')
  })

  const cases = [
    ['eq', { release_year: eq(1986) }, ['m3', 'm4']],
    ['neq', { release_year: neq(1986) }, ['m1', 'm2', 'm5', 'm6']],
    ['gt', { release_year: gt(1986) }, ['m5', 'm6']],
    ['gte', { release_year: gte(1986) }, ['m3', 'm4', 'm5', 'm6']],
    ['lt', { release_year: lt(1982) }, ['m1']],
    ['lte', { release_year: lte(1982) }, ['m1', 'm2']],
    ['in_', { release_year: in_(1979, 2001) }, ['m1', 'm6']],
    ['in_ (array form)', { release_year: in_([1979, 2001]) }, ['m1', 'm6']],
    ['nin', { release_year: nin(1979, 2001, 1986) }, ['m2', 'm5']],
    ['like', { title: like(`${T}-m_`) }, ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']],
    ['ilike', { title: ilike(`${T.toUpperCase()}-M1`) }, ['m1']],
    ['isNull', { poster: isNull() }, ['m2', 'm3', 'm6']],
    ['isNotNull', { poster: isNotNull() }, ['m1', 'm4', 'm5']],
    ['two keys are an AND', { release_year: eq(1986), poster: isNull() }, ['m3']],
    ['and', and({ release_year: gt(1980) }, { poster: isNotNull() }), ['m4', 'm5']],
    ['or', or({ release_year: eq(1979) }, { release_year: eq(2001) }), ['m1', 'm6']],
    ['not', not({ release_year: gte(1986) }), ['m1', 'm2']],
    ['not(or)', not(or({ release_year: eq(1979) }, { poster: isNotNull() })), ['m2', 'm3', 'm6']],
    ['or inside and', and(or({ release_year: eq(1979) }, { release_year: eq(1982) }), { poster: isNull() }), ['m2']],
  ]
  for (const [label, args, want] of cases) {
    it(`filter ${label}`, async () => {
      assert.deepEqual(titles(await c.search('movie', { ...mine, ...args }, sel)), want)
    })
  }

  it('the title prefix filter alone finds all six, so the cases above are narrowing', async () => {
    assert.equal((await c.search('movie', mine, sel)).length, 6)
  })

  it('an empty in_ matches nothing and an empty nin excludes nothing', async () => {
    assert.equal((await c.search('movie', { ...mine, release_year: in_([]) }, sel)).length, 0)
    assert.equal((await c.search('movie', { ...mine, release_year: nin([]) }, sel)).length, 6)
    assert.equal((await c.search('movie', { ...mine, xid: in_([]) }, sel)).length, 0)
  })

  it('an empty list means the same inside and, or and not, and through a relation', async () => {
    assert.deepEqual(titles(await c.search('movie', { ...mine, ...and({ release_year: in_([]) }, { release_year: gt(0) }) }, sel)), [])
    assert.deepEqual(titles(await c.search('movie', { ...mine, ...or({ release_year: in_([]) }, { release_year: eq(1979) }) }, sel)), ['m1'])
    assert.deepEqual(titles(await c.search('movie', { ...mine, ...not({ release_year: in_([]) }) }, sel)), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    assert.deepEqual(titles(await c.search('movie', { ...mine, actors: { xid: in_([]) } }, sel)), [], 'no related row is in an empty list')
    assert.deepEqual(titles(await c.search('movie', { ...mine, actors: { xid: nin([]) } }, sel)), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], 'an empty nin is no condition')
  })

  it('a condition that was not sent is left out of a read; eq and neq with null test for null', async () => {
    for (const args of [{}, { release_year: {} }, { release_year: { _lt: null } }, { poster: { _like: null } }, { xid: { _in: null } }, { _and: [{}] }]) {
      assert.equal((await c.search('movie', { ...mine, ...args }, sel)).length, 6, JSON.stringify(args))
    }
    assert.deepEqual(titles(await c.search('movie', { ...mine, poster: { _eq: null } }, sel)), ['m2', 'm3', 'm6'])
    assert.deepEqual(titles(await c.search('movie', { ...mine, poster: { _neq: null } }, sel)), ['m1', 'm4', 'm5'])
  })

  it('orders by several keys, each ascending or descending', async () => {
    const rows = await c.search('movie', { ...mine, _order_by: [['release_year', 'desc'], ['title', 'desc']] }, { title: null, release_year: null })
    assert.deepEqual(rows.map((r) => r.title.slice(-2)), ['m6', 'm5', 'm4', 'm3', 'm2', 'm1'])
    const up = await c.search('movie', { ...mine, _order_by: [['release_year', 'asc'], ['title', 'desc']] }, { title: null })
    assert.deepEqual(up.map((r) => r.title.slice(-2)), ['m1', 'm2', 'm4', 'm3', 'm5', 'm6'])
  })

  it('pages with _limit and _offset: disjoint, in order, exhaustive; past the end is empty', async () => {
    const order = [['release_year', 'asc'], ['title', 'asc']]
    const page = (offset) => c.search('movie', { ...mine, _order_by: order, _limit: 2, _offset: offset }, { title: null })
    const [p0, p1, p2, p3] = [await page(0), await page(2), await page(4), await page(6)]
    assert.deepEqual([...p0, ...p1, ...p2].map((r) => r.title.slice(-2)), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    assert.deepEqual(p3, [])
    assert.deepEqual(await c.search('movie', { ...mine, _limit: 0 }, sel), [])
    assert.equal((await c.search('movie', { ...mine, _offset: 5, _order_by: order }, sel)).length, 1)
  })

  it('_distinct returns one row per value', async () => {
    const rows = await c.search('movie', { ...mine, _distinct: ['release_year'], _order_by: [['release_year', 'asc']] }, { release_year: null })
    assert.deepEqual(rows.map((r) => r.release_year), [1979, 1982, 1986, 1995, 2001])
  })

  it('related rows come nested; a relation with no rows is left out, not []', async () => {
    const rows = await c.search('movie', { ...mine, _order_by: [['title', 'asc']] }, { title: null, actors: { name: null } })
    const byN = Object.fromEntries(rows.map((r) => [r.title.slice(-2), r]))
    assert.deepEqual(byN.m1.actors.map((a) => a.name.slice(T.length + 1)).sort(), ['ann', 'bo'])
    assert.equal(byN.m3.actors, undefined)
    assert.ok(!('actors' in byN.m5))
  })

  it('the back side of a relation reads too', async () => {
    const [a] = await c.search('movie_actor', { xid: eq(ann) }, { name: null, movies: { title: null } })
    assert.deepEqual(titles(a.movies), ['m1', 'm2'])
  })

  it('relation args narrow the nested rows but never drop the parent (LEFT)', async () => {
    const rows = await c.search('movie', { ...mine, _order_by: [['title', 'asc']] },
      { title: null, actors: rel({ name: null }, { name: eq(`${T}-bo`) }) })
    assert.deepEqual(rows.map((r) => [r.title.slice(-2), (r.actors ?? []).length]), [['m1', 1], ['m2', 0], ['m3', 0], ['m4', 1], ['m5', 0], ['m6', 0]])
  })

  it('_join inner keeps only parents with a match; none keeps only those without', async () => {
    const inner = await c.search('movie', mine, { title: null, actors: rel({ name: null }, { _join: 'inner' }) })
    assert.deepEqual(titles(inner), ['m1', 'm2', 'm4'])
    const none = await c.search('movie', mine, { title: null, actors: rel({}, { _join: 'none' }) })
    assert.deepEqual(titles(none), ['m3', 'm5', 'm6'])
    await assert.rejects(c.search('movie', mine, { title: null, actors: rel({ name: null }, { _join: 'sideways' }) }), { code: 'INVALID_JOIN' })
  })

  it('a relation takes its own order, limit and offset', async () => {
    const [row] = await c.search('movie', { xid: eq(movies[0].xid) }, { title: null, actors: rel({ name: null, birth_year: null }, { _order_by: [['birth_year', 'desc']], _limit: 1 }) })
    assert.deepEqual(row.actors.map((a) => a.birth_year), [1970])
    const [second] = await c.search('movie', { xid: eq(movies[0].xid) }, { title: null, actors: rel({ birth_year: null }, { _order_by: [['birth_year', 'desc']], _limit: 1, _offset: 1 }) })
    assert.deepEqual(second.actors.map((a) => a.birth_year), [1950])
  })

  it('the same relation can be selected twice under aliases', async () => {
    const [row] = await c.search('movie', { xid: eq(movies[0].xid) }, {
      title: null,
      actors: [
        rel({ name: null }, { name: eq(`${T}-ann`) }, 'annOnly'),
        rel({ name: null }, { name: eq(`${T}-bo`) }, 'boOnly'),
      ],
    })
    assert.deepEqual(row.annOnly.map((a) => a.name), [`${T}-ann`])
    assert.deepEqual(row.boOnly.map((a) => a.name), [`${T}-bo`])
  })

  it('movies can be found through their actors: by actor name or by actor xid', async () => {
    assert.deepEqual(titles(await c.search('movie', { ...mine, actors: { name: eq(`${T}-ann`) } }, sel)), ['m1', 'm2'])
    assert.deepEqual(titles(await c.search('movie', { ...mine, actors: { xid: eq(bo) } }, sel)), ['m1', 'm4'])
  })

  it('key formats: the same call answers in kebab, snake or camel', async () => {
    const one = { xid: eq(movies[0].xid) }
    const keys = async (client, selection, opts) => Object.keys((await client.search('movie', one, selection, opts))[0]).sort()
    assert.deepEqual(await keys(c, { release_year: null }), ['release_year', 'xid'], 'snake is what the engine answers by default')
    assert.deepEqual(await keys(c, { 'release-year': null }, { keyFormat: 'kebab' }), ['release-year', 'xid'])
    assert.deepEqual(await keys(c, { releaseYear: null }, { keyFormat: 'camel' }), ['releaseYear', 'xid'])
    assert.deepEqual(await keys(connect({ keyFormat: 'camel' }), { releaseYear: null }), ['releaseYear', 'xid'], 'a client-wide format')
  })

  it('numbers keep their type and precision; unset attributes read as null', async () => {
    const [a, b, none] = await c.search('movie_actor', { name: like(`${T}-%`), _order_by: [['name', 'asc']] }, { name: null, popularity: null, birth_year: null })
    assert.strictEqual(a.popularity, 7.5)
    assert.strictEqual(b.popularity, 3.25)
    assert.strictEqual(a.birth_year, 1950)
    assert.strictEqual(none.popularity, null)
    assert.strictEqual(none.birth_year, null)
  })

  it('get returns one record by a unique key, null when there is none', async () => {
    assert.equal((await c.get('movie', { xid: movies[2].xid }, { title: null })).title, `${T}-m3`)
    assert.equal(await c.get('movie', { xid: newXid() }, { title: null }), null)
    assert.equal((await c.get('movie_actor', { name: `${T}-bo` }, { birth_year: null })).birth_year, 1970, 'any unique key identifies')
  })

  it('get refuses what cannot identify one record', async () => {
    await assert.rejects(c.get('movie', {}, { title: null }), { code: 'IDENTITY_REQUIRED' })
    await assert.rejects(c.get('movie', { xid: eq(movies[0].xid) }, { title: null }), { code: 'BAD_ARGS_SHAPE' })
  })

  it('an entity can be named in PascalCase or snake_case', async () => {
    assert.equal((await c.search('Movie', { xid: eq(movies[0].xid) }, { title: null }))[0].title, `${T}-m1`)
  })
})

describe('records — writing', { skip }, () => {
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

  const actorsOf = async (m) => ((await c.search('movie', { xid: eq(m) }, { actors: { name: null } }))[0]?.actors ?? []).map((a) => a.name.slice(-2)).sort()
  const exists = async (e, x) => (await c.search(e, { xid: eq(x) }, ['xid'])).length === 1

  it('sync creates under the xid the client chose, and again with that xid it updates', async () => {
    const x = newXid()
    assert.deepEqual(await c.sync('movie', { xid: x, title: `${T}-up`, release_year: 1 }), { count: 1 })
    assert.deepEqual(await c.sync('movie', { xid: x, title: `${T}-up`, release_year: 2 }), { count: 1 })
    const rows = await c.search('movie', { xid: eq(x) }, { release_year: null })
    assert.deepEqual(rows, [{ xid: x, release_year: 2 }], 'one record, updated')
  })

  it('a write without an xid creates a record with a new one', async () => {
    const r = await c.stack('movie', { title: `${T}-noxid`, release_year: 3 }, { returning: true })
    assert.match(r.xid, /^[1-9A-HJ-NP-Za-km-z]{20,22}$/)
    assert.equal((await c.get('movie', { xid: r.xid }, ['title'])).title, `${T}-noxid`)
  })

  it('returning echoes what was written, with the engine\'s stamps; a list in, a list out', async () => {
    const x = newXid()
    const one = await c.sync('movie', { xid: x, title: `${T}-ret`, release_year: 5 }, { returning: true })
    assert.equal(one.xid, x)
    assert.equal(one.title, `${T}-ret`)
    assert.ok('created_by' in one && 'modified_by' in one)
    const many = await c.stack('movie', [{ xid: x, release_year: 6 }], { returning: true })
    assert.ok(Array.isArray(many))
    assert.equal(many[0].release_year, 6)
  })

  it('sync replaces a relation set; stack adds to it; a relation left out is untouched', async () => {
    const [m, a1, a2, a3] = [newXid(), newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [a1, a2, a3].map((xid, i) => ({ xid, name: `${T}-r${i + 1}` })))
    await c.sync('movie', { xid: m, title: `${T}-rels`, release_year: 1, actors: [{ xid: a1 }, { xid: a2 }] })
    assert.deepEqual(await actorsOf(m), ['r1', 'r2'])
    await c.sync('movie', { xid: m, title: `${T}-rels`, release_year: 2 })
    assert.deepEqual(await actorsOf(m), ['r1', 'r2'], 'not sent, not touched')
    await c.sync('movie', { xid: m, title: `${T}-rels`, actors: [{ xid: a3 }] })
    assert.deepEqual(await actorsOf(m), ['r3'], 'sync makes the set exactly what was sent')
    await c.stack('movie', { xid: m, actors: [{ xid: a1 }] })
    assert.deepEqual(await actorsOf(m), ['r1', 'r3'], 'stack adds, keeps the rest')
    await c.sync('movie', { xid: m, title: `${T}-rels`, actors: [] })
    assert.deepEqual(await actorsOf(m), [], 'an empty list unlinks all')
    assert.equal(await exists('movie_actor', a1), true, 'unlinking never deletes the other side')
  })

  it('slice unlinks the members its relation args pick, and only those', async () => {
    const [m, a1, a2, a3] = [newXid(), newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [a1, a2, a3].map((xid, i) => ({ xid, name: `${T}-s${i + 1}` })))
    await c.sync('movie', { xid: m, title: `${T}-slice`, release_year: 1, actors: [a1, a2, a3].map((xid) => ({ xid })) })
    await c.slice('movie', { xid: eq(m) }, { actors: [{ args: { xid: eq(a2) } }] })
    assert.deepEqual(await actorsOf(m), ['s1', 's3'])
    await c.slice('movie', { xid: eq(m) }, { actors: [{ args: { xid: in_(a1, a3) } }] })
    assert.deepEqual(await actorsOf(m), [])
    assert.equal(await exists('movie_actor', a2), true, 'the actors themselves stay')
  })

  it('slice with no relation args unlinks every member (so a one-member slice needs the args form)', async () => {
    const [m, a1, a2] = [newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [a1, a2].map((xid, i) => ({ xid, name: `${T}-all${i + 1}` })))
    await c.sync('movie', { xid: m, title: `${T}-sliceall`, release_year: 1, actors: [a1, a2].map((xid) => ({ xid })) })
    await c.slice('movie', { xid: eq(m) }, { actors: [{ xid: a1 }] })
    assert.deepEqual(await actorsOf(m), [], 'the doc form [{ xid }] names no filter')
  })

  it('slice refuses root args that filter through the relation it cuts', async () => {
    await assert.rejects(
      c.slice('movie', { actors: { name: eq(`${T}-x`) } }, { actors: [{ args: { xid: eq(newXid()) } }] }),
      { code: 'INVALID_FILTER' })
  })

  it('slice needs a condition on the root or on the relation it cuts, and a value for every condition', async () => {
    const [m, a1, a2] = [newXid(), newXid(), newXid()]
    await c.sync('movie_actor', [a1, a2].map((xid, i) => ({ xid, name: `${T}-sb${i + 1}` })))
    await c.sync('movie', { xid: m, title: `${T}-slicebound`, release_year: 1, actors: [a1, a2].map((xid) => ({ xid })) })
    const whole = { actors: [{ xid: a1 }] }
    const refuse = (args, selection, rule, relation) => assert.rejects(c.slice('movie', args, selection), (e) => {
      assert.equal(e.code, 'INVALID_FILTER', JSON.stringify(args))
      assert.equal(e.rule, rule, JSON.stringify(args))
      if (relation) assert.equal(e.relation, relation)
      assert.ok(e.hint)
      return true
    })
    await refuse({}, whole, 'unbounded', 'actors')
    await refuse(undefined, whole, 'unbounded', 'actors')
    await refuse({ _limit: 1 }, whole, 'unbounded', 'actors')
    await refuse({ xid: nin([]) }, whole, 'unbounded', 'actors')
    await refuse({ xid: null }, whole, 'not_sent')
    await refuse({ xid: { _in: null } }, whole, 'not_sent')
    await refuse({ _and: [] }, whole, 'not_sent')
    await refuse({ xid: eq(m) }, { actors: [{ args: { name: { _like: null } } }] }, 'not_sent')
    assert.deepEqual(await actorsOf(m), ['b1', 'b2'], 'nothing was cut by any refused slice')
    await c.slice('movie', { xid: in_([]) }, whole)
    assert.deepEqual(await actorsOf(m), ['b1', 'b2'], 'an empty list cuts nothing')
    await c.slice('movie', {}, { actors: [{ args: { xid: eq(a1) } }] })
    assert.deepEqual(await actorsOf(m), ['b2'], 'a condition on the relation is a bound')
    await c.slice('movie', { xid: eq(m) }, { actors: [{ xid: a2 }] })
    assert.deepEqual(await actorsOf(m), [], 'a condition on the root is a bound')
  })

  it('delete removes by xid, by a unique key, or by a list of xids', async () => {
    const [a, b, c1, d] = [newXid(), newXid(), newXid(), newXid()]
    await c.sync('movie', [a, b, c1, d].map((xid, i) => ({ xid, title: `${T}-del${i}`, release_year: i })))
    assert.equal(await c.delete('movie', { xid: a }), true)
    assert.equal(await exists('movie', a), false)
    assert.equal(await c.delete('movie', [b, c1]), 2, 'a list answers with how many it deleted')
    assert.equal(await exists('movie', b) || await exists('movie', c1), false)
    assert.equal(await exists('movie', d), true)
    assert.equal(await c.delete('movie', { xid: d }), true)
  })

  it('purge deletes what a search would return and answers with those rows', async () => {
    await c.sync('movie', [1, 2, 3].map((n) => ({ xid: newXid(), title: `${T}-pg${n}`, release_year: 3000 + n })))
    const gone = await c.purge('movie', { title: like(`${T}-pg%`), release_year: gt(3001) }, { title: null })
    assert.deepEqual(gone.map((r) => r.title).sort(), [`${T}-pg2`, `${T}-pg3`])
    assert.deepEqual((await c.search('movie', { title: like(`${T}-pg%`) }, ['title'])).map((r) => r.title), [`${T}-pg1`])
    assert.deepEqual(await c.purge('movie', { title: like(`${T}-nothing%`) }, ['xid']), [])
    await c.purge('movie', { title: like(`${T}-pg%`) })
  })

  it('an empty in_ on a purge deletes nothing', async () => {
    await c.sync('movie', [1, 2].map((n) => ({ xid: newXid(), title: `${T}-guard${n}`, release_year: n })))
    assert.deepEqual(await c.purge('movie', { title: like(`${T}-guard%`), xid: in_([]) }, ['xid']), [])
    assert.deepEqual(await c.purge('movie', { xid: in_([]) }, ['xid']), [], 'alone too')
    assert.equal((await c.search('movie', { title: like(`${T}-guard%`) }, ['xid'])).length, 2)
    await c.purge('movie', { title: like(`${T}-guard%`) })
  })

  describe('a purge acts only on what was sent', () => {
    const count = async () => (await c.search('movie', { title: like(`${T}-bound%`) }, ['xid'])).length
    const refused = async (args, rule) => {
      await assert.rejects(c.purge('movie', args, ['xid']), (e) => {
        assert.ok(e instanceof SynthigyError)
        assert.equal(e.code, 'INVALID_FILTER')
        assert.equal(e.rule, rule)
        assert.ok(e.hint, 'says what to send')
        return true
      }, JSON.stringify(args))
      assert.equal(await count(), 4, `nothing was deleted by ${JSON.stringify(args)}`)
    }

    before(async () => {
      await c.sync('movie', [1, 2, 3, 4].map((n) => ({ xid: newXid(), title: `${T}-bound${n}`, release_year: 1000 + n })))
    })
    after(() => c.purge('movie', { title: like(`${T}-bound%`) }).catch(() => {}))

    it('no condition and no limit would delete every row', async () => {
      await refused(undefined, 'unbounded')
      await refused({}, 'unbounded')
      await refused({ _offset: 1 }, 'unbounded')
      await refused({ xid: nin([]) }, 'unbounded')
    })

    it('a condition without a value is refused, not dropped', async () => {
      for (const args of [
        { xid: null }, { xid: {} }, { release_year: { _lt: null } }, { title: { _like: null } }, { xid: { _in: null } },
        { _and: [] }, { _and: [{}] }, { _or: [{ title: like(`${T}-bound1`) }, {}] }, { _not: {} },
        { title: like(`${T}-bound%`), release_year: { _gt: null } },
        { title: like(`${T}-bound%`), _limit: null },
      ]) await refused(args, 'not_sent')
    })

    it('a condition without a value in a relation the purge pulls is refused too', async () => {
      await assert.rejects(
        c.purge('movie', { title: like(`${T}-bound%`) }, { xid: null, actors: [{ args: { name: { _like: null } }, selections: { xid: null } }] }),
        (e) => e.code === 'INVALID_FILTER' && e.rule === 'not_sent',
      )
      assert.equal(await count(), 4)
    })

    it('eq null and a limit are bounds; a real condition next to an empty nin acts', async () => {
      const gone = await c.purge('movie', { poster: { _eq: null }, title: like(`${T}-bound%`), release_year: gt(1002) }, ['title'])
      assert.deepEqual(gone.map((r) => r.title.slice(-1)).sort(), ['3', '4'])
      assert.equal(await c.purge('movie', { title: like(`${T}-bound%`), _limit: 0 }, ['xid']).then((r) => r.length), 0)
      assert.equal(await count(), 2, 'a zero limit deleted nothing')
      const one = await c.purge('movie', { title: like(`${T}-bound%`), _order_by: [['release_year', 'asc']], _limit: 1 }, ['release_year'])
      assert.deepEqual(one.map((r) => r.release_year), [1001])
      assert.equal(await c.purge('movie', { title: like(`${T}-bound%`), xid: nin([]) }, ['xid']).then((r) => r.length), 1)
      assert.equal(await count(), 0)
    })
  })

  it('a list is written as one transaction: a bad member leaves none of it behind', async () => {
    const [a, b] = [newXid(), newXid()]
    const name = `${T}-uniq`
    await c.sync('movie_actor', { xid: a, name })
    const fresh = newXid()
    await assert.rejects(
      c.sync('movie_actor', [{ xid: fresh, name: `${T}-fresh` }, { xid: b, name }]),
      { code: 'UNIQUE_VIOLATION' })
    assert.equal(await exists('movie_actor', fresh), false, 'the member before the bad one was rolled back')
  })

  it('in a batch each write commits on its own; a failed one leaves the earlier ones', async () => {
    const [ok, dup] = [newXid(), newXid()]
    const name = `${T}-batch`
    await c.sync('movie_actor', { xid: newXid(), name })
    const res = await c.exec([
      { op: 'sync', entity: 'movie_actor', data: { xid: ok, name: `${T}-batch-ok` } },
      { op: 'sync', entity: 'movie_actor', data: { xid: dup, name } },
    ])
    assert.equal(res[0].ok, true)
    assert.equal(res[1].ok, false)
    assert.equal(res[1].error.code, 'UNIQUE_VIOLATION')
    assert.equal(await exists('movie_actor', ok), true)
  })

  it('unique violations say which attribute', async () => {
    const name = `${T}-dupe`
    await c.sync('movie_actor', { xid: newXid(), name })
    const e = await c.sync('movie_actor', { xid: newXid(), name }).catch((x) => x)
    assert.ok(e instanceof SynthigyError)
    assert.equal(e.code, 'UNIQUE_VIOLATION')
    assert.equal(e.category, 'conflict')
    assert.equal(e.retryable, false)
    assert.deepEqual(e.details, { rule: 'unique', entity: 'movie_actor', attributes: ['name'] })
    assert.ok(e.requestId)
  })

  it('values survive the round trip byte for byte: quotes, newlines, unicode, SQL, 200 KB', async () => {
    const odd = 'quote\' dq" back\\ pct% us_ nl\n tab\t uni é漢😀 sql\'; DROP TABLE movie;-- \u0000end'.replace('\u0000', '')
    const big = 'x'.repeat(200000)
    const [a, b] = [newXid(), newXid()]
    await c.sync('movie', [{ xid: a, title: `${T}-${odd}`, release_year: 1 }, { xid: b, title: `${T}-${big}`, release_year: 2 }])
    const rows = await c.search('movie', { xid: in_(a, b), _order_by: [['release_year', 'asc']] }, ['title'])
    assert.equal(rows[0].title, `${T}-${odd}`)
    assert.equal(rows[1].title.length, T.length + 1 + 200000)
    assert.equal((await c.search('movie', { title: eq(`${T}-${odd}`) }, ['xid'])).length, 1, 'and it filters by the same value')
    assert.equal((await c.search('movie', {}, ['xid'])).length > 0, true, 'the table is still there')
  })

  it('null clears an attribute', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-clear`, release_year: 1, poster: 'p' })
    assert.equal((await c.get('movie', { xid: x }, ['poster'])).poster, 'p')
    await c.stack('movie', { xid: x, poster: null })
    assert.equal((await c.get('movie', { xid: x }, ['poster'])).poster, null)
    assert.equal((await c.search('movie', { xid: eq(x), poster: isNull() }, ['xid'])).length, 1)
  })

  it('a thousand records go in one call and come back whole', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ xid: newXid(), title: `${T}-bulk-${i}`, release_year: i }))
    assert.deepEqual(await c.sync('movie', rows), { count: 1000 })
    const got = await c.search('movie', { title: like(`${T}-bulk-%`) }, ['xid'])
    assert.equal(got.length, 1000)
    assert.deepEqual(await c.sync('movie', []), { count: 0 }, 'an empty list is nothing, not an error')
    assert.equal((await c.purge('movie', { title: like(`${T}-bulk-%`) }, ['xid'])).length, 1000)
  })

  it('parallel writes all land', async () => {
    const xs = Array.from({ length: 25 }, newXid)
    const res = await Promise.all(xs.map((xid, i) => c.sync('movie', { xid, title: `${T}-par-${i}`, release_year: i })))
    assert.ok(res.every((r) => r.count === 1))
    assert.equal((await c.search('movie', { title: like(`${T}-par-%`) }, ['xid'])).length, 25)
  })

  it('parallel writes to one record all succeed, and the record ends as one of them', async () => {
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-race`, release_year: 0 })
    await Promise.all(Array.from({ length: 20 }, (_, i) => c.stack('movie', { xid: x, release_year: i + 1 })))
    const { release_year } = await c.get('movie', { xid: x }, ['release_year'])
    assert.ok(release_year >= 1 && release_year <= 20)
  })
})

describe('batches and keyed exec', { skip }, () => {
  let c

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
  })

  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('one request carries a write and the read of its result, and the read sees the write', async () => {
    const px = await proxy()
    const b = connect({ endpoint: px.url })
    await b.whoami()
    const before = px.state.dataPosts
    const x = newXid()
    const [w, r] = await b.exec([op.sync('movie', { xid: x, title: `${T}-batch`, release_year: 1 }), op.search('movie', { xid: eq(x) }, ['title'])])
    assert.equal(px.state.dataPosts - before, 1, 'one request')
    assert.equal(w.ok, true)
    assert.deepEqual(r.data, [{ xid: x, title: `${T}-batch` }])
  })

  it('the keyed form answers by alias in one request, and a typed op decodes its own slot', async () => {
    const px = await proxy()
    const b = connect({ endpoint: px.url })
    await b.whoami()
    const before = px.state.dataPosts
    const [x, ghost] = [newXid(), newXid()]
    const out = await b.exec({
      write: op.sync('movie', { xid: x, title: `${T}-keyed`, release_year: 2 }),
      rows: typedOp(op.search('movie', { xid: eq(x) }, ['title']), 'list'),
      one: typedOp(op.get('movie', { xid: x }, ['title']), 'get'),
      none: typedOp(op.get('movie', { xid: ghost }, ['title']), 'get'),
    })
    assert.equal(px.state.dataPosts - before, 1)
    assert.deepEqual(Object.keys(out), ['write', 'rows', 'one', 'none'], 'in the order given')
    assert.equal(out.write.ok, true, 'a plain op keeps its result envelope')
    assert.deepEqual(out.rows, [{ xid: x, title: `${T}-keyed` }])
    assert.equal(out.one.title, `${T}-keyed`)
    assert.equal(out.none, null)
  })

  it('a failed op is an error value in its own slot, the others still run, and throwOnError throws the first', async () => {
    const dupe = `${T}-batch-dupe`
    await c.sync('movie_actor', { xid: newXid(), name: dupe })
    const ok = newXid()
    const ops = () => ({
      good: typedOp(op.sync('movie', { xid: ok, title: `${T}-after`, release_year: 3 }), 'raw'),
      bad: typedOp(op.sync('movie_actor', { xid: newXid(), name: dupe }), 'raw'),
      read: typedOp(op.search('movie', { xid: eq(ok) }, ['title']), 'list'),
    })
    const out = await c.exec(ops())
    assert.deepEqual(out.good, { count: 1 })
    assert.ok(out.bad instanceof SynthigyError)
    assert.equal(out.bad.code, 'UNIQUE_VIOLATION')
    assert.deepEqual(out.read, [{ xid: ok, title: `${T}-after` }], 'the op after the failure ran')
    await assert.rejects(c.exec(ops(), { throwOnError: true }), { code: 'UNIQUE_VIOLATION' })
    await c.purge('movie_actor', { name: eq(dupe) })
  })

  it('an alias that looks like an integer is refused: JS would put it ahead of the writes', async () => {
    await assert.rejects(c.exec({ 2: op.search('movie', {}, ['xid']), a: op.search('movie', {}, ['xid']) }), TypeError)
  })
})

describe('records — errors the engine answers with', { skip }, () => {
  let c

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
  })
  after(() => closeAll())

  it('an unknown attribute in a filter or a selection says which, and points at the rule', async () => {
    const calls = [() => c.search('movie', { nope: eq(1) }, ['xid']), () => c.search('movie', {}, { nope: null })]
    for (const call of calls) {
      const e = await call().catch((x) => x)
      assert.ok(e instanceof SynthigyError)
      assert.equal(e.code, 'UNKNOWN_ATTRIBUTE')
      assert.equal(e.rule, 'schema_attribute')
      assert.equal(e.attribute, 'nope')
      assert.equal(e.doc, 'errors/schema_attribute')
    }
  })

  it('a near miss comes with a hint naming the close attribute', async () => {
    const e = await c.search('movie', { titel: eq('x') }, ['xid']).catch((x) => x)
    assert.equal(e.code, 'UNKNOWN_ATTRIBUTE')
    assert.match(String(e.hint), /title/)
  })

  it('an unknown entity, an unknown operator and malformed paging each have their own code', async () => {
    await assert.rejects(c.search('no_such_entity', {}, ['xid']), { code: 'UNKNOWN_ENTITY' })
    await assert.rejects(c.search('movie', { title: { _bogus: 1 } }, ['xid']), { code: 'UNKNOWN_OPERATOR' })
    await assert.rejects(c.search('movie', { title: 'plain string' }, ['xid']), { code: 'UNKNOWN_OPERATOR' })
    for (const bad of [{ _limit: -1 }, { _limit: 'x' }, { _offset: -3 }]) {
      const e = await c.search('movie', bad, ['xid']).catch((x) => x)
      assert.equal(e.code, 'BAD_ARGS_SHAPE')
      assert.equal(e.rule, 'args_value')
    }
  })

  it('sorting by an unknown attribute is the same kind of mistake as filtering by one', async () => {
    const e = await c.search('movie', { _order_by: [['nope', 'asc']] }, ['xid']).catch((x) => x)
    assert.equal(e.code, 'UNKNOWN_ATTRIBUTE')
    assert.doesNotMatch(String(e.message), /data_\d+|no such column/)
  })

  it('a relation named in args with a list for a value is a mistake the engine names', async () => {
    const e = await c.search('movie', { actors: [{ xid: newXid() }] }, ['xid']).catch((x) => x)
    assert.notEqual(e.code, 'INTERNAL_ERROR')
  })

  it('a request carries its request id on the error', async () => {
    const e = await c.search('movie', { nope: eq(1) }, ['xid']).catch((x) => x)
    assert.equal(typeof e.requestId, 'string')
    assert.ok(e.message.length > 0)
  })
})

describe('XSQL and SQL templates', { skip }, () => {
  let c
  let xs

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    xs = [1950, 1980, 2000].map(() => newXid())
    await c.sync('movie', xs.map((xid, i) => ({ xid, title: `${T}-xq-${i}`, release_year: [1950, 1980, 2000][i] })))
  })

  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  const q = (since, extra = '') => `movie (title like ?q:string, release_year > ?since:int=${since}${extra})\n  xid\n  title\n  release_year`

  it('runs a query with typed parameters and a default', async () => {
    const rows = await c.query(q(1960), { q: `${T}-xq-%` })
    assert.deepEqual(rows.map((r) => r.release_year).sort(), [1980, 2000], 'the default applied')
    assert.deepEqual((await c.query(q(1960), { q: `${T}-xq-%`, since: 1990 })).map((r) => r.release_year), [2000], 'a value overrides it')
  })

  it('order, limit and offset can be parameters too', async () => {
    const rows = await c.query(
      `movie (title like ?q:string, order by release_year desc, limit ?n:int=10, offset ?o:int=0)\n  release_year`,
      { q: `${T}-xq-%`, n: 1, o: 1 })
    assert.deepEqual(rows, [{ xid: xs[1], release_year: 1980 }])
  })

  it('the engine says what is wrong with the parameters', async () => {
    await assert.rejects(c.query('movie (release_year > ?since:int)\n  xid', {}), { code: 'PARAM_MISSING' })
    await assert.rejects(c.query('movie (release_year > ?since:int)\n  xid', { since: 'abc' }), { code: 'PARAM_TYPE_MISMATCH' })
  })

  it('a malformed query is refused with a parse error; an unknown entity or attribute has its own code', async () => {
    await assert.rejects(c.query('movie (limit abc)\n  xid', {}), { code: 'XSQL_PARSE_ERROR' })
    await assert.rejects(c.query('nothing\n  xid', {}), { code: 'UNKNOWN_ENTITY' })
    await assert.rejects(c.query('movie\n  nope', {}), { code: 'UNKNOWN_ATTRIBUTE' })
  })

  it('the get, slice and purge verbs work through query: one record or null, a relation filter, the deleted rows', async () => {
    const [m, g1, g2] = [newXid(), newXid(), newXid()]
    await c.sync('movie_genre', [{ xid: g1, name: `${T}-xg-1` }, { xid: g2, name: `${T}-xg-2` }])
    await c.sync('movie', { xid: m, title: `${T}-xv`, release_year: 5, genres: [{ xid: g1 }, { xid: g2 }] })
    const one = 'movie (xid = ?x:string)\n  title\n  release_year'
    assert.deepEqual(await c.query(one, { x: m }, { op: 'get' }), { xid: m, title: `${T}-xv`, release_year: 5 })
    assert.equal(await c.query(one, { x: newXid() }, { op: 'get' }), null)
    assert.deepEqual(await c.query(`@get q\n${one}`, { x: m }), { xid: m, title: `${T}-xv`, release_year: 5 }, 'the verb can be the document header')
    assert.deepEqual(await c.query('movie (xid = ?x:string)\n  -genres (xid = ?g:string)\n    xid', { x: m, g: g1 }, { op: 'slice' }), { genres: true })
    const left = (await c.search('movie', { xid: eq(m) }, { genres: { xid: null } }))[0].genres.map((g) => g.xid)
    assert.deepEqual(left, [g2])
    assert.deepEqual(await c.query(one, { x: m }, { op: 'purge' }), [{ xid: m, title: `${T}-xv`, release_year: 5 }])
    assert.deepEqual(await c.search('movie', { xid: eq(m) }, ['xid']), [])
    await c.purge('movie_genre', { name: like(`${T}-xg-%`) })
  })

  it('purge and slice refuse an optional parameter, in query, compile and lint; a required one or a default acts', async () => {
    const optional = 'movie (title like ?q?:string)\n  title'
    for (const op of ['purge', 'slice']) {
      const e = await c.query(optional, {}, { op }).catch((x) => x)
      assert.ok(e instanceof SynthigyError, op)
      assert.equal(e.code, 'XSQL_PARSE_ERROR')
      assert.match(e.message, /PARAM_OPTIONAL_IN_DELETE/)
      assert.ok(e.diagnostics.some((d) => d.severity === 'error' && /PARAM_OPTIONAL_IN_DELETE/.test(d.message)))
    }
    await assert.rejects(c.compile(`@purge x\n${optional}`), { code: 'XSQL_PARSE_ERROR' })
    for (const op of ['purge', 'slice']) {
      const found = (await c.lint(optional, { op })).filter((d) => /PARAM_OPTIONAL_IN_DELETE/.test(d.message))
      assert.equal(found.length, 1, op)
      assert.equal(found[0].severity, 'error')
      assert.deepEqual(found[0].start, { line: 1, col: 19 }, 'it points at the parameter')
      assert.deepEqual(await c.lint('movie (title like ?q:string)\n  title', { op }), [], 'a required one is fine')
    }
    assert.deepEqual(await c.lint(optional), [], 'a search takes an optional parameter')

    await c.sync('movie', [1, 2, 3].map((n) => ({ xid: newXid(), title: `${T}-xo-${n}`, release_year: n })))
    const left = async () => (await c.search('movie', { title: like(`${T}-xo-%`) }, ['xid'])).length
    assert.equal((await c.query('movie (title like ?q:string)\n  title', { q: `${T}-xo-1` }, { op: 'purge' })).length, 1)
    assert.equal(await left(), 2)
    assert.equal((await c.query(`movie (title like ?q:string="${T}-xo-2")\n  title`, {}, { op: 'purge' })).length, 1, 'a default is a value')
    assert.equal(await left(), 1)
    await c.purge('movie', { title: like(`${T}-xo-%`) })
  })

  it('compile gives the wire operation, and running it returns what the query returns', async () => {
    const source = `movie (title like ?q:string, order by release_year asc)\n  xid\n  release_year`
    const params = { q: `${T}-xq-%` }
    const op = await c.compile(source, { params })
    assert.equal(op.op, 'search')
    assert.equal(op.entity, 'movie')
    const [res] = await c.exec([op])
    assert.equal(res.ok, true)
    assert.deepEqual(res.data, await c.query(source, params))
  })

  it('lint is clean for a good query and points at the line and column of a bad one', async () => {
    assert.deepEqual(await c.lint(q(1960)), [])
    const bad = await c.lint('movie\n  title\n  nope', { entity: 'movie' })
    assert.equal(bad.length, 1)
    assert.equal(bad[0].severity, 'error')
    assert.match(bad[0].message, /nope/)
    assert.deepEqual(bad[0].start, { line: 3, col: 3 })
    const indent = await c.lint('movie\n xid\n   title')
    assert.ok(indent.some((d) => d.severity === 'error'))
  })

  it('lint with the entity does not call xid, the identity every record has, unknown', async () => {
    assert.deepEqual(await c.lint('movie\n  xid\n  title', { entity: 'movie' }), [])
  })

  it('sqlTemplate names tables in braces, takes typed parameters, and returns plain rows', async () => {
    const rows = await c.sqlTemplate('SELECT title, release_year FROM {movie} WHERE title LIKE ?q:string AND release_year >= ?y:int ORDER BY release_year', { q: `${T}-xq-%`, y: 1980 })
    assert.deepEqual(rows, [{ title: `${T}-xq-1`, release_year: 1980 }, { title: `${T}-xq-2`, release_year: 2000 }])
    const [count] = await c.sqlTemplate('SELECT count(*) AS n FROM {movie} WHERE title LIKE ?q:string', { q: `${T}-xq-%` })
    assert.deepEqual(count, { n: 3 })
  })

  it('sqlTemplate refuses anything but a SELECT, and a table named without braces', async () => {
    await assert.rejects(c.sqlTemplate('DELETE FROM {movie}', {}), { code: 'QUERY_NOT_SELECT' })
    await assert.rejects(c.sqlTemplate('SELECT count(*) AS n FROM movie', {}), { code: 'TEMPLATE_ERROR' })
  })
})

describe('record locks', { skip: skip || !process.env.SYNTHIGY_CLIENT2_ID }, () => {
  let a
  let b
  let me

  const sel = { xid: null, title: null, locked_until: null, locked_by: { xid: null } }
  const mine = { title: like(`${T}-lock%`) }

  before(async () => {
    a = connect()
    b = connect({ clientId: process.env.SYNTHIGY_CLIENT2_ID, clientSecret: process.env.SYNTHIGY_CLIENT2_SECRET })
    await ensureModel(a, 'helpdesk@0.1.0.json', 'ticket')
    me = (await a.whoami()).xid
  })

  after(async () => {
    await a.purge('ticket', mine).catch(() => {})
    closeAll()
  })

  async function tickets(n) {
    const xs = Array.from({ length: n }, newXid)
    await a.sync('ticket', xs.map((xid, i) => ({ xid, title: `${T}-lock-${xid}-${i}` })))
    return xs
  }

  it('claim locks up to _limit free records to the caller and says until when', async () => {
    const xs = await tickets(3)
    const got = await a.claim('ticket', { xid: in_(xs), _limit: 2 }, sel)
    assert.equal(got.length, 2)
    for (const t of got) {
      assert.equal(t.locked_by.xid, me)
      assert.match(t.locked_until, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
      assert.ok(Date.parse(t.locked_until) > Date.now())
    }
    const free = await a.search('ticket', { xid: in_(xs), locked_by: { xid: isNull() } }, ['xid'])
    assert.equal(free.length, 1)
  })

  it('another user claims only what is free, and cannot write what is held', async () => {
    const xs = await tickets(3)
    const held = await a.claim('ticket', { xid: in_(xs), _limit: 2 }, ['xid'])
    const rest = await b.claim('ticket', { xid: in_(xs), _limit: 3 }, ['xid'])
    assert.equal(rest.length, 1, 'two are held, one is free')
    assert.ok(!held.some((h) => rest.some((r) => r.xid === h.xid)))
    const e = await b.stack('ticket', { xid: held[0].xid, title: `${T}-lock-taken` }).catch((x) => x)
    assert.equal(e.code, 'RECORD_LOCKED')
    assert.equal((await a.stack('ticket', { xid: held[0].xid, release_year: undefined, title: `${T}-lock-mine-${held[0].xid}` })).count, 1, 'the holder writes')
  })

  it('renew keeps the records the caller holds and drops the ones it does not', async () => {
    const xs = await tickets(2)
    const [held] = await a.claim('ticket', { xid: in_(xs), _limit: 1 }, ['xid'])
    const other = xs.find((x) => x !== held.xid)
    assert.deepEqual((await a.renew('ticket', [held.xid, other], ['xid'])).map((r) => r.xid).sort(), [held.xid, other].sort(), 'a free record is claimed by renewing it')
    assert.deepEqual((await b.renew('ticket', [held.xid], ['xid'])), [], 'a record someone else holds is not renewed')
    assert.deepEqual(await a.renew('ticket', []), [], 'nothing to renew is nothing')
  })

  it('release frees the caller\'s locks; a lock held by another can be broken only by an administrator', async () => {
    const xs = await tickets(2)
    await a.claim('ticket', { xid: in_(xs), _limit: 2 }, ['xid'])
    assert.equal(await a.release('ticket', [xs[0]]), 1)
    assert.equal((await b.stack('ticket', { xid: xs[0], title: `${T}-lock-free-${xs[0]}` })).count, 1, 'free again')
    assert.equal(await a.release('ticket', xs), 1, 'it counts the locks it cleared, not the records it was given')
  })

  it('claim needs a limit and a lockable entity', async () => {
    await assert.rejects(a.claim('ticket', mine, ['xid']), { code: 'LOCK_LIMIT_REQUIRED' })
    await assert.rejects(a.claim('user', { _limit: 1 }, ['xid']), { code: 'LOCK_NOT_LOCKABLE' })
  })

  it('claims fired at once never give one record to two callers (a holder claiming again is its own heartbeat)', async () => {
    const xs = await tickets(12)
    const who = [['a', a], ['b', b]]
    const shots = await Promise.all(Array.from({ length: 24 }, (_, i) => {
      const [name, client] = who[i % 2]
      return client.claim('ticket', { xid: in_(xs), _limit: 1 }, ['xid']).then((rows) => rows.map((r) => [r.xid, name]))
    }))
    const owners = new Map()
    for (const [xid, name] of shots.flat()) owners.set(xid, new Set([...(owners.get(xid) ?? []), name]))
    assert.ok(owners.size >= 2)
    assert.deepEqual([...owners].filter(([, names]) => names.size > 1), [], 'no record was handed to both callers')
    const stored = await a.search('ticket', { xid: in_(xs) }, { xid: null, locked_by: { xid: null } })
    const holder = (xid) => stored.find((t) => t.xid === xid)?.locked_by?.xid
    const [meA, meB] = [(await a.whoami()).xid, (await b.whoami()).xid]
    for (const [xid, names] of owners) assert.equal(holder(xid), [...names][0] === 'a' ? meA : meB, 'the stored holder is the caller that got it')
  })
})
