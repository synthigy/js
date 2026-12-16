import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { WatchMultiplexer, Watch } from '../src/watch.js'
import { createClient } from '../src/index.js'

// Seconds-bounded endurance: concurrency, churn and reconnect storms stay
// healthy; the slow soak lives in CI policy, not here.

const settle = () => new Promise((r) => setTimeout(r, 10))
const until = async (cond, ms = 5000) => {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await settle()
  }
}

// A fake engine at the mux seam: every yielded frame goes through the real
// dispatch path, and _setSubscriptions records each consolidated POST.
function stormEngine() {
  const posts = []
  const queue = []
  const waiters = []
  const pull = (signal) => new Promise((r) => {
    const done = (v) => { const i = waiters.indexOf(done); if (i >= 0) waiters.splice(i, 1); r(v) }
    if (queue.length) return r(queue.shift())
    waiters.push(done)
    signal.addEventListener('abort', () => done(null), { once: true })
  })
  return {
    posts,
    deliver(frame) {
      queue.push(frame)
      waiters.splice(0).forEach((r) => r(queue.shift()))
    },
    client: {
      async _setSubscriptions(items) { posts.push(items) },
      async *listen({ signal }) {
        yield { type: 'sse/open', stream: 's-storm-1' }
        while (!signal.aborted) {
          const ev = await pull(signal)
          if (ev == null) return
          yield ev
        }
      },
    },
  }
}

describe('stress — endurance (seconds-bounded)', () => {
  test('concurrent calls all land', async () => {
    let requests = 0
    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body ?? '{}')
      requests++
      const data = body.operations?.[0]?.op === 'search' ? [] : {}
      return {
        ok: true, status: 200,
        json: async () => ({ results: [{ ok: true, data }] }),
        text: async () => '',
      }
    }
    const c = createClient({ endpoint: 'http://engine.test', token: 't' })
    const failures = []
    await Promise.all(Array.from({ length: 64 }, (_, n) => (async () => {
      for (let k = 0; k < 25; k++) {
        try {
          await c.search('movie')
          await c.sync('movie', { title: `t${n}` })
        } catch (e) { failures.push(String(e)); return }
      }
    })()))
    assert.deepEqual(failures, [])
    assert.equal(requests, 64 * 25 * 2, 'every call hit the wire exactly once')
  })

  test('watch churn keeps the mux healthy', async () => {
    const { client, posts, deliver } = stormEngine()
    const mux = new WatchMultiplexer(client, { schema: false })
    for (let i = 0; i < 30; i++) {
      const w = new Watch(mux, { records: [`c${i}`] })
      await w.subscribed()
      w.close()
    }
    assert.equal(mux._watches.size, 0, 'every churned watch unregistered')
    const last = new Watch(mux, { records: ['final'] })
    const it = last.events[Symbol.asyncIterator]()
    await last.subscribed()
    deliver({ type: 'record/update', 'record-xid': 'final', before: {}, after: {}, ts: 't1' })
    let record
    for (;;) {
      const ev = await Promise.race([it.next(), new Promise((r) => setTimeout(() => r({ value: null }), 5000))])
      if (ev.value?.type === 'record/update') { record = ev.value; break }
      if (!ev.value) break
    }
    assert.equal(record?.record, 'final', 'a fresh watch still delivers after the churn')
    assert.ok(posts.length >= 1, 'the mux kept posting consolidated sets')
    it.return?.()
    last.close()
    mux.close()
  })

  test('a reconnect storm loses nothing', async () => {
    const { client, posts } = stormEngine()
    let n = 0
    client.listen = async function* ({ signal }) {
      while (!signal.aborted && n < 25) {
        n++
        yield { type: 'sse/open', stream: `s-${n}` }
        yield { type: 'record/update', 'record-xid': 'r1', before: {}, after: {}, ts: `t${n}` }
        yield { type: 'sse/close', stream: `s-${n}` }
        await settle()
      }
    }
    const mux = new WatchMultiplexer(client, { schema: false })
    const w = new Watch(mux, { records: ['r1'] })
    const seen = []
    ;(async () => { for await (const ev of w.events) seen.push(ev) })()
    await until(() => seen.filter((e) => e.type === 'record/update').length >= 25)
    const ts = seen.filter((e) => e.type === 'record/update').map((e) => e.ts)
    assert.deepEqual(ts, Array.from({ length: 25 }, (_, i) => `t${i + 1}`), 'all 25 events, in order, none lost')
    assert.ok(posts.length >= 25, 'each new stream re-POSTed the subscription set')
    w.close()
    mux.close()
  })
})
