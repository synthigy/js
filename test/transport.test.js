import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createClient, SynthigyError } from '../src/index.js'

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
