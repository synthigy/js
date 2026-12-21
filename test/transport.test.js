import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createClient, SynthigyError } from '../src/index.js'
import { pkce } from '../src/login.js'

const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const tokenBody = { access_token: 't', expires_in: 300 }
const dataBody = { results: [{ ok: true, data: { xid: 'me' } }] }

describe('token requests', () => {
  it('calls that start together on a fresh client share one token request', async () => {
    let tokens = 0
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async (u) => {
      if (String(u).endsWith('/oauth/token')) { tokens++; await new Promise((r) => setTimeout(r, 20)); return ok(tokenBody) }
      return ok(dataBody)
    } })
    await Promise.all(Array.from({ length: 10 }, () => c.whoami()))
    assert.equal(tokens, 1)
  })

  it('a failed token request is not cached: the next call asks again', async () => {
    let tokens = 0
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async (u) => {
      if (String(u).endsWith('/oauth/token')) {
        tokens++
        return tokens === 1 ? new Response('{"error":"invalid_client"}', { status: 401 }) : ok(tokenBody)
      }
      return ok(dataBody)
    } })
    await assert.rejects(c.whoami(), { code: 'INVALID_CLIENT' })
    await c.whoami()
    assert.equal(tokens, 2)
  })
})

describe('transport failures', () => {
  const failing = (err, extra = {}) => createClient({ endpoint: 'http://e', token: 't', ...extra, fetch: async () => { throw err } })

  it('every failure before the request left is retryable', async () => {
    for (const code of ['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']) {
      const e = await failing(Object.assign(new TypeError('fetch failed'), { cause: { code } })).whoami().catch((x) => x)
      assert.deepEqual([e.code, e.retryable], ['NETWORK_ERROR', true], code)
    }
  })

  it('a refused connection is NETWORK_ERROR, category network, retryable, with the cause kept', async () => {
    const cause = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    const e = await failing(cause).whoami().catch((x) => x)
    assert.ok(e instanceof SynthigyError)
    assert.deepEqual([e.code, e.category, e.retryable], ['NETWORK_ERROR', 'network', true])
    assert.equal(e.cause, cause)
    assert.match(e.message, /ECONNREFUSED/)
  })

  it('a timeout is NETWORK_ERROR and not retryable: the write may have run', async () => {
    const e = await failing(new DOMException('The operation was aborted due to timeout', 'TimeoutError')).whoami().catch((x) => x)
    assert.deepEqual([e.code, e.category, e.retryable], ['NETWORK_ERROR', 'network', false])
  })

  it('a reset connection is NETWORK_ERROR and not retryable: the request may have been sent', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    const e = await failing(reset).whoami().catch((x) => x)
    assert.deepEqual([e.code, e.retryable], ['NETWORK_ERROR', false])
  })

  it('the caller\'s own abort stays an AbortError', async () => {
    const ac = new AbortController()
    ac.abort()
    const abort = new DOMException('aborted', 'AbortError')
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async () => { throw abort } })
    const e = await c._fetchAuth('http://e/x', { signal: ac.signal }).catch((x) => x)
    assert.equal(e, abort)
  })

  it('a token endpoint that cannot be reached is NETWORK_ERROR too', async () => {
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async () => { throw new TypeError('fetch failed') } })
    const e = await c.whoami().catch((x) => x)
    assert.equal(e.code, 'NETWORK_ERROR')
  })
})

describe('listen', () => {
  it('a frame without a type takes its SSE event name', async () => {
    const sse = 'event: runtime-model\ndata: {"action":"deploy","timestamp":"t"}\n\nevent: message\ndata: {"type":"record/update"}\n\n'
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async () => new Response(sse, { status: 200 }) })
    const ac = new AbortController()
    const got = []
    for await (const ev of c.listen({ signal: ac.signal })) {
      if (ev.type === 'sse/open') continue
      got.push(ev)
      if (got.length === 2) { ac.abort(); break }
    }
    assert.deepEqual(got, [{ action: 'deploy', timestamp: 't', type: 'runtime-model' }, { type: 'record/update' }])
  })
})

describe('subscription body', () => {
  it('the entity item keeps its operations on the wire', async () => {
    const bodies = []
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async (u, o) => { bodies.push(JSON.parse(o.body)); return ok({}) } })
    await c._setSubscriptions([{ type: 'entity', entities: ['movie'], operations: ['insert'] }], { stream: 's' })
    assert.deepEqual(bodies.at(-1).subscriptions, [{ type: 'entity', entities: ['movie'], operations: ['insert'] }])
  })
})

describe('audit fixes 12-20', () => {
  const sse = (text) => new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })

  it('a stream that closes at once backs off instead of reconnecting in a loop', async () => {
    let opens = 0
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async () => { opens++; return sse('') } })
    const ac = new AbortController()
    const stop = setTimeout(() => ac.abort(), 1500)
    for await (const _ of c.listen({ signal: ac.signal })) { /* drain */ }
    clearTimeout(stop)
    assert.ok(opens <= 2, `opened ${opens} streams in 1.5 s`)
  })

  it('an abort during the reconnect wait ends listen at once', async () => {
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async () => { throw new TypeError('fetch failed') } })
    const ac = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ac.abort(), 50)
    for await (const _ of c.listen({ signal: ac.signal })) { /* drain */ }
    assert.ok(Date.now() - t0 < 500)
  })

  it('CRLF framed events are delivered', async () => {
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async () => sse('event: data\r\ndata: {"type":"record/update"}\r\n\r\n') })
    const ac = new AbortController()
    for await (const ev of c.listen({ signal: ac.signal })) {
      if (ev.type === 'sse/open') continue
      assert.equal(ev.type, 'record/update')
      ac.abort()
      break
    }
  })

  it('a data call takes an AbortSignal', async () => {
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: (_u, init) => new Promise((_r, reject) => {
      if (init.signal?.aborted) return reject(init.signal.reason)
      init.signal?.addEventListener('abort', () => reject(init.signal.reason))
    }) })
    const ac = new AbortController()
    const p = c.whoami({ signal: ac.signal })
    ac.abort()
    await assert.rejects(p, { name: 'AbortError' })
  })

  it('a 401 on a streamed upload is not replayed with the spent stream', async () => {
    let uploads = 0
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async (u) => {
      if (String(u).endsWith('/oauth/token')) return ok(tokenBody)
      uploads++
      return new Response('', { status: 401 })
    } })
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(new Uint8Array([1])); ctl.close() } })
    await assert.rejects(c.files.put('/a/b.bin', stream), { code: 'UNAUTHORIZED' })
    assert.equal(uploads, 1)
  })

  it('a token minted before clear() is not cached over the next one', async () => {
    let n = 0
    let release
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async (u) => {
      if (!String(u).endsWith('/oauth/token')) return ok(dataBody)
      const k = ++n
      if (k === 1) await new Promise((r) => { release = r })
      return ok({ access_token: `t${k}`, expires_in: 300 })
    } })
    const first = c.token()
    await new Promise((r) => setTimeout(r, 5))
    c._tokenManager.clear()
    assert.equal(await c.token(), 't2')
    release()
    assert.equal(await first, 't1')
    assert.equal(await c.token(), 't2')
  })

  it('a token response without access_token is refused, not cached', async () => {
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', fetch: async () => ok({ expires_in: 300 }) })
    await assert.rejects(c.token(), { code: 'UNAUTHORIZED' })
  })

  it('login.complete without a code refuses before spending the login state', async () => {
    const { MemoryLoginStore } = await import('../src/index.js')
    const c = createClient({ endpoint: 'http://e', clientId: 'a', clientSecret: 's', loginStore: new MemoryLoginStore(), fetch: async () => ok({}) })
    const { url } = await c.login.start({ redirectUri: 'http://app/cb' })
    const state = new URL(url).searchParams.get('state')
    await assert.rejects(c.login.complete({ state, redirectUri: 'http://app/cb' }), { code: 'LOGIN_EXCHANGE_FAILED' })
    assert.deepEqual(await c.login.cancel(state), { returnTo: '/' })
  })
})

describe('browser-safe ids', () => {
  it('a call works with no Buffer and no crypto.randomUUID (a plain-HTTP page)', async () => {
    const buffer = globalThis.Buffer
    const uuid = globalThis.crypto.randomUUID
    globalThis.Buffer = undefined
    globalThis.crypto.randomUUID = undefined
    try {
      let id
      const c = createClient({ endpoint: 'http://e', token: 't', fetch: async (_u, init) => {
        id = init.headers['X-Request-Id']
        return { ok: true, status: 200, headers: new Map(), json: async () => dataBody }
      } })
      await c.whoami()
      assert.match(id, /^[0-9a-f]{16}$/)
    } finally {
      globalThis.Buffer = buffer
      globalThis.crypto.randomUUID = uuid
    }
  })
})

describe('login on a plain-HTTP page', () => {
  it('pkce refuses with INSECURE_CONTEXT when crypto.subtle is hidden', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: (a) => real.get ? real.get.call(globalThis).getRandomValues(a) : real.value.getRandomValues(a) } })
    try {
      await assert.rejects(pkce(), (e) => e.code === 'INSECURE_CONTEXT' && e.category === 'auth' && !e.retryable)
    } finally {
      Object.defineProperty(globalThis, 'crypto', real)
    }
  })
})

describe('stream uploads outside Node', () => {
  it('a browser gets the stream buffered, without duplex', async () => {
    let sent
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async (_u, init) => {
      sent = init
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ xid: 'f1' }) }
    } })
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode('ab')); ctl.enqueue(new TextEncoder().encode('c')); ctl.close() } })
    const proc = Object.getOwnPropertyDescriptor(globalThis, 'process')
    Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined })
    let put
    try { put = c.files.put({ name: 'x.txt' }, stream) } finally { Object.defineProperty(globalThis, 'process', proc) }
    await put
    assert.ok(sent.body instanceof Blob, 'buffered to a Blob')
    assert.equal(await sent.body.text(), 'abc')
    assert.equal(sent.duplex, undefined)
  })
  it('a browser gets an async iterable buffered too', async () => {
    let sent
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async (_u, init) => {
      sent = init
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ xid: 'f1' }) }
    } })
    const chunks = (async function* () { yield new TextEncoder().encode('ab'); yield new TextEncoder().encode('c') })()
    const proc = Object.getOwnPropertyDescriptor(globalThis, 'process')
    Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined })
    let put
    try { put = c.files.put({ name: 'x.txt' }, chunks) } finally { Object.defineProperty(globalThis, 'process', proc) }
    await put
    assert.ok(sent.body instanceof Blob, 'buffered to a Blob')
    assert.equal(await sent.body.text(), 'abc')
    assert.equal(sent.duplex, undefined)
  })
  it('Node keeps streaming with duplex half', async () => {
    let sent
    const c = createClient({ endpoint: 'http://e', token: 't', fetch: async (_u, init) => {
      sent = init
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ xid: 'f1' }) }
    } })
    await c.files.put({ name: 'x.txt' }, (async function* () { yield new Uint8Array([1]) })())
    assert.equal(sent.duplex, 'half')
  })
})
