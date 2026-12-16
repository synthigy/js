// E2E: the examples and claims in docs/WIRE-FORMAT.md, run as written against a real engine.
// Run: node --test test/e2e/docs.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { eq, lt, like } from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, tag } from '../support/live.js'

const T = tag('docs')

describe('WIRE-FORMAT.md as written', { skip }, () => {
  let c
  const [m, scifi, drama] = [`${T}-m-1`, `${T}-g-scifi`, `${T}-g-drama`]
  const genres = async () => ((await c.search('movie', { xid: eq(m) }, { genres: { xid: null } }))[0]?.genres ?? []).map((g) => g.xid).sort()

  before(async () => {
    c = connect()
    await ensureModel(c, 'movies@0.5.json', 'movie')
    await c.sync('movie_genre', [{ xid: scifi, name: `${T}-scifi` }, { xid: drama, name: `${T}-drama` }])
  })

  after(async () => {
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    await c.purge('movie_genre', { name: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('the sync, delete and purge examples run', async () => {
    await c.sync('movie', { xid: m, title: `${T}-dune`, release_year: 1984, genres: [{ xid: scifi }] })
    assert.deepEqual(await genres(), [scifi])
    assert.equal(await c.delete('movie', { xid: m }), true)
    await c.sync('movie', [{ xid: `${T}-low`, title: `${T}-low`, release_year: 1 }, { xid: `${T}-high`, title: `${T}-high`, release_year: 9 }])
    const gone = await c.purge('movie', { title: like(`${T}-%`), release_year: lt(2) }, ['xid'])
    assert.deepEqual(gone.map((r) => r.xid), [`${T}-low`])
  })

  it('the slice example detaches the one genre it names', async () => {
    await c.sync('movie', { xid: m, title: `${T}-dune`, release_year: 1984, genres: [{ xid: scifi }, { xid: drama }] })
    await c.slice('movie', { xid: eq(m) }, { genres: [{ args: { xid: eq(scifi) } }] })
    assert.deepEqual(await genres(), [drama])
  })

  it('the query() get example in the client\'s own docs runs', async () => {
    await c.sync('movie', { xid: `${T}-jsdoc`, title: `${T}-jsdoc`, release_year: 1 })
    const row = await c.query('movie (xid = ?xid:string)\n  title\n  release_year', { xid: `${T}-jsdoc` }, { op: 'get' })
    assert.equal(row.title, `${T}-jsdoc`)
  })

  it('keys default to snake_case; keyFormat kebab and camel change them', async () => {
    await c.sync('movie', { xid: `${T}-keys`, title: `${T}-keys`, release_year: 1 })
    const args = { xid: eq(`${T}-keys`) }
    const [snake] = await c.search('movie', args, { release_year: null })
    assert.ok('release_year' in snake && !('release-year' in snake), JSON.stringify(snake))
    const [kebab] = await c.search('movie', args, { release_year: null }, { keyFormat: 'kebab' })
    assert.ok('release-year' in kebab, JSON.stringify(kebab))
    const [camel] = await c.search('movie', args, { release_year: null }, { keyFormat: 'camel' })
    assert.ok('releaseYear' in camel, JSON.stringify(camel))
  })
})
