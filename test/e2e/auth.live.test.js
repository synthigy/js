// E2E: tokens, identity and acting sessions against a real engine — what AUTH.md promises, through the wire.
// The RLS part needs SYNTHIGY_ACTING_TEST_ALICE and _BOB (user xids) on the PM model; see test/acting.live.test.js.
// Run: node --test test/e2e/auth.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { createClient, newXid, eq, like, in_, SynthigyError, MemoryLoginStore, PLATFORM_AUDIENCE } from '../../src/index.js'
import { skip, connect, closeAll, ensureModel, proxy, tag, until, ENDPOINT, seedSession } from '../support/live.js'

const T = tag('auth')
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())

describe('tokens', { skip }, () => {
  let px
  after(() => closeAll())

  it('a token is fetched once and reused by every later call', async () => {
    px = await proxy()
    const c = connect({ endpoint: px.url })
    await c.search('user', { _limit: 1 }, ['xid'])
    await c.search('user', { _limit: 1 }, ['xid'])
    await Promise.all(Array.from({ length: 10 }, () => c.search('user', { _limit: 1 }, ['xid'])))
    assert.equal(px.state.tokenRequests, 1)
  })

  it('calls that start together on a fresh client share one token request', async () => {
    px = await proxy()
    const c = connect({ endpoint: px.url })
    await Promise.all(Array.from({ length: 10 }, () => c.search('user', { _limit: 1 }, ['xid'])))
    assert.equal(px.state.tokenRequests, 1)
  })

  it('a token the engine refuses is dropped and a new one fetched, and the call is retried once', async () => {
    px = await proxy()
    const c = connect({ endpoint: px.url })
    await c.search('user', { _limit: 1 }, ['xid'])
    assert.equal(px.state.tokenRequests, 1)
    px.corruptNextAuth(1)
    const rows = await c.search('user', { _limit: 1 }, ['xid'])
    assert.equal(rows.length, 1, 'the caller never sees the 401')
    assert.equal(px.state.tokenRequests, 2, 'one more token')
    px.close()
  })

  it('a second refusal in a row is UNAUTHORIZED, not a loop', async () => {
    px = await proxy()
    const c = connect({ endpoint: px.url })
    await c.search('user', { _limit: 1 }, ['xid'])
    px.corruptNextAuth(2)
    const e = await c.search('user', { _limit: 1 }, ['xid']).catch((x) => x)
    assert.ok(e instanceof SynthigyError)
    assert.equal(e.code, 'UNAUTHORIZED')
    assert.equal(e.status, 401)
    assert.equal(px.state.tokenRequests, 2, 'it tried a fresh token once and stopped')
    px.close()
  })

  it('a wrong secret or an unknown client is refused, and the secret is not in the message', async () => {
    const wrong = createClient({ endpoint: ENDPOINT, clientId: process.env.SYNTHIGY_CLIENT_ID, clientSecret: 'definitely-not-the-secret' })
    const e = await wrong.search('user', { _limit: 1 }, ['xid']).catch((x) => x)
    assert.ok(e instanceof SynthigyError, String(e))
    assert.equal(e.code, 'INVALID_CLIENT')
    assert.equal(e.status, 401)
    assert.match(e.hint, /client id and secret/)
    assert.ok(!JSON.stringify(e).includes('definitely-not-the-secret'))
    assert.ok(!String(e.message).includes('definitely-not-the-secret'))
    const unknown = createClient({ endpoint: ENDPOINT, clientId: 'no-such-client', clientSecret: 'x' })
    assert.ok((await unknown.search('user', { _limit: 1 }, ['xid']).catch((x) => x)) instanceof SynthigyError)
  })

  it('a bearer token given up front is used as it is; a bad one is UNAUTHORIZED with no token request', async () => {
    px = await proxy()
    const minted = await connect().token()
    const given = createClient({ endpoint: px.url, token: minted })
    assert.equal((await given.search('user', { _limit: 1 }, ['xid'])).length, 1)
    const bad = createClient({ endpoint: px.url, token: `${minted.slice(0, -6)}AAAAAA` })
    await assert.rejects(bad.search('user', { _limit: 1 }, ['xid']), { code: 'UNAUTHORIZED' })
    assert.equal(px.state.tokenRequests, 0, 'nothing to refresh with')
    px.close()
  })

  it('with no credential at all createClient says NO_TOKEN and how to fix it', () => {
    const saved = process.env.SYNTHIGY_TOKEN
    delete process.env.SYNTHIGY_TOKEN
    try {
      assert.throws(() => createClient({ endpoint: ENDPOINT }), (e) => e instanceof SynthigyError && e.code === 'NO_TOKEN' && /clientId/.test(e.message))
    } finally {
      if (saved !== undefined) process.env.SYNTHIGY_TOKEN = saved
    }
  })

  it('token() is a JWT for the platform audience, of this client, still valid', async () => {
    const c = connect()
    const jwt = await c.token()
    const p = claims(jwt)
    assert.ok([].concat(p.aud).includes(PLATFORM_AUDIENCE), JSON.stringify(p.aud))
    assert.ok(p.exp * 1000 > Date.now())
    assert.equal(await c.token(), jwt, 'cached')
    assert.equal([p.client_id, p.azp, p.cid].includes(process.env.SYNTHIGY_CLIENT_ID), true)
  })

  it('a call that outlasts the client\'s timeout ends with a timeout error, not a hang', async () => {
    px = await proxy()
    const c = connect({ endpoint: px.url, timeout: 400 })
    await c.search('user', { _limit: 1 }, ['xid'])
    px.stall()
    const t0 = Date.now()
    const e = await c.search('user', { _limit: 1 }, ['xid']).catch((x) => x)
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`)
    assert.ok(e instanceof Error)
    assert.match(`${e.code} ${e.name}`, /TIMEOUT|Timeout|NETWORK/i)
    px.unstall()
    px.close()
  })
})

describe('transport failures', { skip }, () => {
  after(() => closeAll())

  it('a reset connection is a SynthigyError of category network, not retryable: the request may have gone out', async () => {
    const px = await proxy()
    const c = connect({ endpoint: px.url })
    await c.whoami()
    px.block()
    px.sever()
    const e = await c.whoami().catch((x) => x)
    assert.ok(e instanceof SynthigyError, `${e?.constructor?.name}: ${e?.message}`)
    assert.equal(e.category, 'network')
    assert.equal(e.retryable, false)
  })

  it('a call that outlasts the timeout is a SynthigyError of category network', async () => {
    const px = await proxy()
    const c = connect({ endpoint: px.url, timeout: 400 })
    await c.whoami()
    px.stall()
    const e = await c.whoami().catch((x) => x)
    assert.ok(e instanceof SynthigyError, `${e?.constructor?.name}: ${e?.message}`)
    assert.equal(e.category, 'network')
  })

  it('nothing listening at the endpoint fails the call, it does not hang', async () => {
    const free = net.createServer()
    await new Promise((r) => free.listen(0, '127.0.0.1', r))
    const port = free.address().port
    await new Promise((r) => free.close(r))
    const dead = createClient({ endpoint: `http://127.0.0.1:${port}`, token: 'x', timeout: 2000 })
    const t0 = Date.now()
    const e = await dead.search('user', {}, ['xid']).catch((x) => x)
    assert.deepEqual([e.code, e.retryable], ['NETWORK_ERROR', true], 'refused before sending: safe to retry')
    assert.ok(Date.now() - t0 < 3000)
  })
})

describe('acting sessions', { skip }, () => {
  let c
  let c2
  const norole = newXid()

  before(async () => {
    c = connect()
    c2 = connect({ clientId: process.env.SYNTHIGY_CLIENT2_ID ?? process.env.SYNTHIGY_CLIENT_ID, clientSecret: process.env.SYNTHIGY_CLIENT2_SECRET ?? process.env.SYNTHIGY_CLIENT_SECRET })
    await ensureModel(c, 'movies@0.5.json', 'movie')
    await c.stack('user', { xid: norole, name: `${T}-norole`, type: 'PERSON', active: true })
  })

  after(async () => {
    await c.purge('user', { name: like(`${T}%`) }).catch(() => {})
    await c.purge('movie', { title: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('whoami is the client itself, and through a session the session\'s user', async () => {
    const own = await c.whoami()
    assert.ok(own.xid)
    assert.equal(own.client.may_act, true)
    const sid = await seedSession(c, norole)
    const as = await c.whoami({ actingSession: sid })
    assert.equal(as.xid, norole)
    assert.equal(as.name, `${T}-norole`)
    assert.notEqual(as.xid, own.xid)
  })

  it('each seeded session is a session of its own', async () => {
    const [a, b] = [await seedSession(c, norole), await seedSession(c, { xid: norole })]
    assert.equal(typeof a, 'string')
    assert.notEqual(a, b)
    assert.equal((await c.whoami({ actingSession: b })).xid, norole)
  })

  it('a session belongs to the client that made it', async () => {
    if (!process.env.SYNTHIGY_CLIENT2_ID) return
    const sid = await seedSession(c, norole)
    await assert.rejects(c2.whoami({ actingSession: sid }), { code: 'SESSION_CLIENT_MISMATCH' })
  })

  const verbs = {
    search: (x, o) => x.search('movie', {}, ['xid'], o),
    get: (x, o) => x.get('movie', { xid: newXid() }, ['xid'], o),
    sync: (x, o) => x.sync('movie', { xid: newXid(), title: `${T}-acting`, release_year: 1 }, o),
    stack: (x, o) => x.stack('movie', { xid: newXid(), title: `${T}-acting`, release_year: 1 }, o),
    slice: (x, o) => x.slice('movie', { xid: eq(newXid()) }, { actors: [{ args: { xid: eq(newXid()) } }] }, o),
    delete: (x, o) => x.delete('movie', { xid: newXid() }, o),
    purge: (x, o) => x.purge('movie', { title: eq(`${T}-never`) }, ['xid'], o),
    claim: (x, o) => x.claim('ticket', { _limit: 1 }, ['xid'], o),
    renew: (x, o) => x.renew('ticket', [newXid()], ['xid'], o),
    release: (x, o) => x.release('ticket', [newXid()], o),
    query: (x, o) => x.query('movie (limit 1)\n  xid', {}, o),
    sqlTemplate: (x, o) => x.sqlTemplate('SELECT count(*) AS n FROM {movie}', {}, o),
    exec: (x, o) => x.exec([{ op: 'search', entity: 'movie', args: { _limit: 1 }, selections: { xid: null } }], o),
    whoami: (x, o) => x.whoami(o),
    searchTree: (x, o) => x.searchTree('folder', 'parent', {}, ['xid'], o),
    getTree: (x, o) => x.getTree('folder', newXid(), 'parent', ['xid'], o),
  }

  for (const [name, call] of Object.entries(verbs)) {
    it(`${name} acts through the session it is given: a dead session is refused with its code`, async () => {
      await ensureModel(c, 'helpdesk@0.1.0.json', 'ticket')
      const e = await call(c, { actingSession: 'no-such-sid' }).catch((x) => x)
      assert.ok(e instanceof SynthigyError, `${name} did not fail: ${JSON.stringify(e)?.slice(0, 120)}`)
      assert.equal(e.code, 'SESSION_NOT_FOUND', `${name}: ${e.code} ${e.message}`)
    })
  }

  it('the same session narrows every read path to what its user may see', async () => {
    const sid = await seedSession(c, norole)
    const as = { actingSession: sid }
    await assert.rejects(c.search('user', {}, ['xid'], as), { code: 'ENTITY_FORBIDDEN' })
    assert.ok((await c.search('user', {}, ['xid'])).length > 0, 'the client itself reads users')
    await assert.rejects(c.query('user (limit 1)\n  xid', {}, as), { code: 'ENTITY_FORBIDDEN' })
    await assert.rejects(c.sqlTemplate('SELECT count(*) AS n FROM {user}', {}, as), (e) => /FORBIDDEN/.test(e.code))
    await assert.rejects(c.exec([{ op: 'search', entity: 'user', args: {}, selections: { xid: null } }], as).then((r) => { if (!r[0].ok) throw Object.assign(new Error(r[0].error.message), { code: r[0].error.code }) }), { code: 'ENTITY_FORBIDDEN' })
    await assert.rejects(c.search('user', {}, ['xid'], { actingSession: sid, keyFormat: 'camel' }), { code: 'ENTITY_FORBIDDEN' }, 'together with a key format')
  })

  it('a write through a session is made by that user', async () => {
    const sid = await seedSession(c, norole)
    const x = newXid()
    await c.sync('movie', { xid: x, title: `${T}-by-user`, release_year: 1 }, { actingSession: sid })
    const t0 = new Date(Date.now() - 60000).toISOString()
    const rows = await c.history.events({ recordXid: x, between: [t0, new Date().toISOString()] })
    assert.deepEqual([...new Set(rows.map((r) => r.actor))], [norole])
    await c.sync('movie', { xid: newXid(), title: `${T}-by-me`, release_year: 1 })
  })

  it('a key format and a session go together on every path that has both', async () => {
    const sid = await seedSession(c, norole)
    const both = { actingSession: sid, keyFormat: 'camel' }
    const x = newXid()
    const wrote = await c.sync('movie', { xid: x, title: `${T}-camel`, releaseYear: 7 }, { ...both, returning: true })
    assert.equal(wrote.releaseYear, 7)
    assert.equal((await c.search('movie', { xid: eq(x) }, { releaseYear: null }, both))[0].releaseYear, 7)
    assert.equal((await c.get('movie', { xid: x }, { releaseYear: null }, both)).releaseYear, 7)
    assert.equal((await c.query('movie (xid = ?x:string)\n  release_year', { x }, both))[0].releaseYear, 7, 'XSQL is written in snake case; the answer follows the key format')
    assert.equal((await c.stack('movie', { xid: x, releaseYear: 8 }, { ...both, returning: true })).releaseYear, 8)
    const gone = await c.purge('movie', { xid: eq(x) }, { releaseYear: null }, both)
    assert.equal(gone[0].releaseYear, 8)
  })
})

describe('login — the confidential-client half of the authorization-code flow', { skip }, () => {
  const redirectUri = 'http://localhost:5174/cb'
  after(() => closeAll())

  it('start returns the authorize URL with PKCE S256, a state and a nonce, and keeps the login for the callback', async () => {
    const store = new MemoryLoginStore()
    const c = connect({ loginStore: store })
    const { url } = await c.login.start({ redirectUri, returnTo: '/after' })
    const u = new URL(url)
    assert.equal(u.origin + u.pathname, `${ENDPOINT}/oauth/authorize`)
    const q = Object.fromEntries(u.searchParams)
    assert.deepEqual([q.response_type, q.client_id, q.redirect_uri, q.code_challenge_method, q.scope], ['code', process.env.SYNTHIGY_CLIENT_ID, redirectUri, 'S256', 'openid'])
    assert.ok(q.state.length >= 20 && q.nonce.length >= 20 && q.code_challenge.length >= 40)
    assert.notEqual((await c.login.start({ redirectUri })).url, url, 'every login has its own state')
    assert.deepEqual(await c.login.cancel(q.state), { returnTo: '/after' })
  })

  it('complete with a code the engine does not accept is LOGIN_EXCHANGE_FAILED with the engine\'s answer, and spends the state', async () => {
    const c = connect({ loginStore: new MemoryLoginStore() })
    const state = new URL((await c.login.start({ redirectUri })).url).searchParams.get('state')
    const e = await c.login.complete({ code: 'not-a-code', state, redirectUri }).catch((x) => x)
    assert.ok(e instanceof SynthigyError)
    assert.equal(e.code, 'LOGIN_EXCHANGE_FAILED')
    assert.equal(e.status, 400)
    assert.equal(JSON.parse(e.details).error, 'invalid_request')
    await assert.rejects(c.login.complete({ code: 'not-a-code', state, redirectUri }), { code: 'LOGIN_STATE_UNKNOWN' })
  })

  it('an unknown state is refused before any request goes out', async () => {
    const px = await proxy()
    const c = connect({ endpoint: px.url, loginStore: new MemoryLoginStore() })
    await assert.rejects(c.login.complete({ code: 'x', state: 'never-issued', redirectUri }), { code: 'LOGIN_STATE_UNKNOWN' })
    await assert.rejects(c.login.complete({ code: 'x', redirectUri }), { code: 'LOGIN_STATE_UNKNOWN' })
    assert.equal(px.state.accepted, 0)
  })

  it('a login older than the window is refused even when the store still has it', async () => {
    const old = { codeVerifier: 'v', nonce: 'n', returnTo: '/', createdAt: Date.now() - 11 * 60_000 }
    const c = connect({ loginStore: { put() {}, take: () => old } })
    await assert.rejects(c.login.complete({ code: 'x', state: 's', redirectUri }), { code: 'LOGIN_STATE_UNKNOWN' })
  })

  it('cancel gives back where the visitor was headed, once; an unknown state is null', async () => {
    const c = connect({ loginStore: new MemoryLoginStore() })
    const state = new URL((await c.login.start({ redirectUri, returnTo: '/deep/link' })).url).searchParams.get('state')
    assert.deepEqual(await c.login.cancel(state), { returnTo: '/deep/link' })
    assert.equal(await c.login.cancel(state), null)
    assert.equal(await c.login.cancel('nope'), null)
  })

  it('start says what is missing: a login store, a secret, a redirect uri', async () => {
    await assert.rejects(connect().login.start({ redirectUri }), { code: 'NO_LOGIN_STORE' })
    const bearer = createClient({ endpoint: ENDPOINT, token: await connect().token(), loginStore: new MemoryLoginStore() })
    await assert.rejects(bearer.login.start({ redirectUri }), { code: 'LOGIN_REQUIRES_CONFIDENTIAL_CLIENT' })
    await assert.rejects(connect({ loginStore: new MemoryLoginStore() }).login.start({}), (e) => e instanceof SynthigyError && /redirectUri/.test(e.message))
  })
})

describe('acting sessions — row level security on the Project Management model', {
  skip: skip || !process.env.SYNTHIGY_ACTING_TEST_ALICE || !process.env.SYNTHIGY_ACTING_TEST_BOB,
}, () => {
  let c
  let alice
  let bob

  before(async () => {
    c = connect()
    ;[alice, bob] = [await seedSession(c, process.env.SYNTHIGY_ACTING_TEST_ALICE), await seedSession(c, process.env.SYNTHIGY_ACTING_TEST_BOB)]
  })
  after(() => closeAll())

  const names = (rows) => rows.map((r) => r.name).sort()

  it('alice and bob see different projects through search, XSQL, a SQL template and a live query', async () => {
    const asA = { actingSession: alice }
    const asB = { actingSession: bob }
    const all = names(await c.search('project', {}, ['name']))
    const a = names(await c.search('project', {}, ['name'], asA))
    const b = names(await c.search('project', {}, ['name'], asB))
    assert.deepEqual(b, ['Mobile App', 'Website Relaunch'], 'bob owns Mobile App and manages Website Relaunch (the example seed)')
    assert.ok(a.includes('Hiring Plan') && a.includes('Mobile App'))
    assert.ok(all.length >= a.length)

    assert.deepEqual(names(await c.query('project\n  name', {}, asB)), b)
    assert.deepEqual((await c.sqlTemplate('SELECT count(*) AS n FROM {project}', {}, asB))[0].n, b.length)
    assert.deepEqual(names(await c.search('project', { name: in_(['Hiring Plan', 'Mobile App']) }, ['name'], asB)), ['Mobile App'])
    assert.equal(await c.get('project', { name: 'Hiring Plan' }, ['name'], asB), null, 'a record the user cannot see is not there')

    const live = c.watchQuery('project', {}, ['name'], { searchOpts: asB })
    await live.ready()
    assert.deepEqual(names(live.list()), b)
    live.close()
  })

  it('writes to a record the session\'s user cannot see are refused, and the record is untouched', async () => {
    const [hiring] = await c.search('project', { name: eq('Hiring Plan') }, ['xid', 'name', 'description'])
    const as = { actingSession: bob }
    await assert.rejects(c.stack('project', { xid: hiring.xid, description: `${T}-bob-was-here` }, as), { code: 'ROW_FORBIDDEN' })
    await assert.rejects(c.sync('project', { xid: hiring.xid, name: 'Hiring Plan', description: `${T}-bob-was-here` }, as), { code: 'ROW_FORBIDDEN' })
    await assert.rejects(c.delete('project', { xid: hiring.xid }, as), { code: 'DELETE_FORBIDDEN' })
    assert.deepEqual(await c.purge('project', { xid: eq(hiring.xid) }, ['xid'], as), [], 'a purge only reaches what the user can see')
    const [now] = await c.search('project', { xid: eq(hiring.xid) }, ['name', 'description'])
    assert.deepEqual([now.name, now.description], [hiring.name, hiring.description])
  })
})

describe('scopes and claims follow the roles and groups an identity holds', { skip }, () => {
  let c
  let role
  let roleScopes
  let svc
  let person
  const id = { cc: `${T}-cc`, ac: `${T}-ac`, svc: `${T}-svc`, person: `${T}-person` }
  const secret = `${T}-${randomBytes(24).toString('base64url')}`
  const password = `${T}-${randomBytes(12).toString('base64url')}`
  const redirect = 'http://localhost:5199/callback'
  const form = (o) => new URLSearchParams(o)
  const scopes = (p) => (p.scope ?? '').split(' ').filter(Boolean).sort()

  const serviceClaims = async () => {
    const r = await fetch(`${ENDPOINT}/oauth/token`, {
      method: 'POST',
      body: form({ grant_type: 'client_credentials', client_id: id.cc, client_secret: secret, audience: PLATFORM_AUDIENCE }),
    })
    assert.equal(r.status, 200, await r.clone().text())
    return claims((await r.json()).access_token)
  }

  const personClaims = async (scope) => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorize = await fetch(`${ENDPOINT}/oauth/authorize?${form({
      client_id: id.ac, redirect_uri: redirect, response_type: 'code', scope, state: 'claims', code_challenge: challenge, code_challenge_method: 'S256',
    })}`, { redirect: 'manual' })
    assert.equal(authorize.status, 302)
    const state = new URL(authorize.headers.get('location'), ENDPOINT).searchParams.get('state')
    const login = await fetch(`${ENDPOINT}/oauth/login`, {
      method: 'POST', headers: { accept: 'application/json' }, body: form({ username: id.person, password, state }),
    })
    const signedIn = await login.json()
    assert.equal(signedIn.ok, true, JSON.stringify(signedIn))
    const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ')
    const token = await fetch(`${ENDPOINT}/oauth/token`, {
      method: 'POST', headers: { cookie },
      body: form({
        grant_type: 'authorization_code', code: new URL(signedIn.redirect).searchParams.get('code'),
        client_id: id.ac, client_secret: secret, redirect_uri: redirect, code_verifier: verifier,
      }),
    })
    assert.equal(token.status, 200, await token.clone().text())
    return claims((await token.json()).access_token)
  }

  before(async () => {
    c = connect()
    ;[role] = await c.search('user_role', { name: eq('XSQL Developer') }, { name: null, scopes: { name: null } })
    roleScopes = role.scopes.map((x) => x.name).sort()
    assert.ok(roleScopes.length > 0, 'the role this test leans on grants a scope')
    const [api] = await c.search('oauth_api', { audience: eq(PLATFORM_AUDIENCE) }, ['xid'])
    ;[svc, person] = [newXid(), newXid()]
    await c.sync('user', [
      { xid: svc, name: id.svc, type: 'SERVICE', active: true },
      { xid: person, name: id.person, type: 'PERSON', active: true, password },
    ])
    await c.sync('oauth_client', [
      { id: id.cc, name: id.cc, type: 'confidential', active: true, secret, settings: { 'allowed-grants': ['client_credentials'] }, service_user: { xid: svc }, apis: [{ xid: api.xid }] },
      {
        id: id.ac, name: id.ac, type: 'confidential', active: true, secret, apis: [{ xid: api.xid }],
        settings: { 'allowed-grants': ['authorization_code', 'refresh_token'], redirections: [redirect], 'logout-redirections': [redirect] },
      },
    ])
  })

  after(async () => {
    await c.purge('oauth_client', { id: like(`${T}%`) }).catch(() => {})
    await c.purge('user', { name: like(`${T}%`) }).catch(() => {})
    closeAll()
  })

  it('a client whose service user holds no role is granted no scope', async () => {
    assert.deepEqual(scopes(await serviceClaims()), [])
  })

  it('the scopes are those of the roles its service user holds, and they go with the role', async () => {
    await c.stack('user', { xid: svc, roles: [{ xid: role.xid }] })
    const granted = await until(async () => { const p = await serviceClaims(); return scopes(p).length ? p : false }, 15000, 500)
    assert.deepEqual(scopes(granted), roleScopes)
    await c.slice('user', { xid: eq(svc) }, { roles: [{ xid: role.xid }] })
    await until(async () => scopes(await serviceClaims()).length === 0, 15000, 500)
  })

  it('a person who holds no role or group carries none in the token, by name or by xid', async () => {
    for (const scope of ['openid roles groups', 'openid roles:xid groups:xid']) {
      const p = await personClaims(scope)
      assert.deepEqual(p.roles ?? [], [], scope)
      assert.deepEqual(p.groups ?? [], [], scope)
    }
  })

  it('a person with a role carries that role and no other', async () => {
    await c.stack('user', { xid: person, roles: [{ xid: role.xid }] })
    const p = await until(async () => { const x = await personClaims('openid roles groups'); return (x.roles ?? []).length ? x : false }, 15000, 500)
    assert.equal(p.roles.length, 1)
    assert.match(p.roles[0], /^xsql.developer$/i, 'the claim names the role by its key')
    assert.deepEqual(p.groups ?? [], [])
  })
})
