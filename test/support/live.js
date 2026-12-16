// Shared harness for the live (e2e) suites: env gating, clients, a recorder over `watch.events`,
// polling, and a TCP proxy that severs the SDK's connection so reconnect paths run against a real engine.
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient } from '../../src/index.js'

const env = process.env

export const ENDPOINT = env.SYNTHIGY_ENDPOINT
export const skip = (!ENDPOINT || !env.SYNTHIGY_CLIENT_ID || !env.SYNTHIGY_CLIENT_SECRET)
  ? 'Set SYNTHIGY_ENDPOINT, SYNTHIGY_CLIENT_ID and SYNTHIGY_CLIENT_SECRET (a SUPERUSER client on a scratch engine)'
  : false

export const RUN = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
export const tag = (s) => `__sdk_e2e_${s}_${RUN}__`
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const open = new Set()

export function connect(opts = {}) {
  const c = createClient({
    endpoint: ENDPOINT, clientId: env.SYNTHIGY_CLIENT_ID, clientSecret: env.SYNTHIGY_CLIENT_SECRET, ...opts,
  })
  open.add(c)
  return c
}

const proxies = new Set()
export function closeAll() {
  for (const c of open) c.close()
  open.clear()
  for (const p of proxies) p.close()
  proxies.clear()
}

export async function holds(client, xids) {
  const { subscriptions } = await client.subscriptions()
  const held = new Set(subscriptions.filter((s) => s.type === 'data').flatMap((s) => s.records ?? []))
  return xids.every((x) => held.has(x))
}

export async function until(check, ms = 10000, step = 25) {
  const end = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`condition not met within ${ms} ms`)
    await sleep(step)
  }
}

/** Consumes `watch.events` into an array; start it before the writes it should see. */
export function record(watch) {
  const events = []
  let wake = []
  let ended = false
  const pump = (async () => {
    try {
      for await (const ev of watch.events) {
        events.push(ev)
        for (const w of wake.splice(0)) w()
      }
    } finally {
      ended = true
      for (const w of wake.splice(0)) w()
    }
  })()
  return {
    events,
    get ended() { return ended },
    pump,
    types: () => events.map((e) => e.type),
    async wait(pred, ms = 10000) {
      const end = Date.now() + ms
      for (;;) {
        const hit = events.find(pred)
        if (hit) return hit
        if (ended) throw new Error('the event stream ended before the awaited event')
        if (Date.now() > end) throw new Error(`no matching event within ${ms} ms; saw ${JSON.stringify(events.map((e) => e.type))}`)
        await new Promise((r) => { wake.push(r); setTimeout(r, 50) })
      }
    },
    async count(pred, n, ms = 10000) {
      const end = Date.now() + ms
      while (events.filter(pred).length < n) {
        if (Date.now() > end) throw new Error(`only ${events.filter(pred).length} of ${n} matching events within ${ms} ms`)
        await sleep(25)
      }
    },
  }
}

/** A TCP proxy in front of the engine: `sever()` drops every open connection, `block()` refuses new ones. */
export function proxy(target = ENDPOINT) {
  const t = new URL(target)
  const sockets = new Set()
  const state = { blocked: false, stalled: false, delay: 0, corrupt: 0, accepted: 0, streams: 0, openStreams: 0, tokenRequests: 0, dataPosts: 0 }
  const server = net.createServer((client) => {
    if (state.blocked) { client.destroy(); return }
    state.accepted++
    const up = net.connect(Number(t.port), t.hostname)
    sockets.add(client)
    sockets.add(up)
    let isStream = false
    const drop = () => {
      if (isStream) { isStream = false; state.openStreams-- }
      client.destroy(); up.destroy(); sockets.delete(client); sockets.delete(up)
    }
    client.on('error', drop); up.on('error', drop); client.on('close', drop); up.on('close', drop)
    client.on('data', (chunk) => {
      const head = chunk.toString('latin1', 0, 64)
      if (head.startsWith('GET /data/events')) { state.streams++; state.openStreams++; isStream = true }
      if (head.startsWith('POST /oauth/token')) state.tokenRequests++
      if (head.startsWith('POST /data ')) state.dataPosts++
      if (state.corrupt > 0 && !head.startsWith('POST /oauth/token')) {
        const text = chunk.toString('latin1')
        const at = text.indexOf('Bearer ')
        if (at >= 0) {
          const end = text.indexOf('\r\n', at)
          state.corrupt--
          chunk = Buffer.from(text.slice(0, end - 4) + 'XXXX' + text.slice(end), 'latin1')
        }
      }
      if (state.delay > 0 && !isStream) setTimeout(() => up.write(chunk), state.delay)
      else up.write(chunk)
    })
    up.on('data', (chunk) => { if (!state.stalled) client.write(chunk) })
    up.on('end', () => client.end())
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(track({
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    sever: () => { for (const s of [...sockets]) s.destroy() },
    stall: () => { state.stalled = true },
    unstall: () => { state.stalled = false },
    delay: (ms) => { state.delay = ms },
    corruptNextAuth: (n = 1) => { state.corrupt = n },
    block: () => { state.blocked = true },
    unblock: () => { state.blocked = false },
    close: () => { for (const s of [...sockets]) s.destroy(); server.close() },
  }))))
}

function track(p) {
  proxies.add(p)
  return p
}

/** Deploys a fixture model unless its root entity is already there; the model stays for the next file. */
export async function ensureModel(client, file, entity) {
  const has = async () => Boolean((await client.schema())?.entities?.[entity])
  if (await has()) return
  try {
    await client.deploy(readFileSync(new URL(`../fixtures/e2e/${file}`, import.meta.url), 'utf8'))
  } catch (e) {
    if (!(await has())) throw e
  }
  await until(has, 15000, 200)
}

/** A consumer that pulls nothing until told to: the iterator exists (and buffers) from the start. */
export function stalled(watch) {
  const it = watch.events[Symbol.asyncIterator]()
  return {
    async drain(settleMs = 200) {
      const out = []
      for (;;) {
        const r = await Promise.race([it.next(), sleep(settleMs).then(() => 'idle')])
        if (r === 'idle' || r.done) break
        out.push(r.value)
      }
      await it.return?.()
      return out
    },
  }
}

/** Seeds an OAuth Session for `user` through a SUPERUSER client and returns its sid: test personas have no browser login. */
export async function seedSession(client, user) {
  const userXid = typeof user === 'string' ? user : user?.xid
  if (!userXid) throw new Error('seedSession needs a user xid')
  const [found] = await client.search('OAuth Client', { id: { _eq: client._clientId } }, { xid: null })
  if (!found) throw new Error(`no OAuth Client "${client._clientId}"`)
  const id = randomBytes(24).toString('base64url')
  const now = new Date().toISOString()
  await client.sync('OAuth Session', {
    id, active: true, started: now, authorized_at: now,
    context: { flow: 'seeded' }, user: { xid: userXid }, client: { xid: found.xid },
  }, { keyFormat: 'snake' })
  const [row] = await client.search('OAuth Session', { id: { _eq: id } }, { xid: null })
  if (!row) throw new Error('the seeded session was not readable back')
  return row.xid
}
