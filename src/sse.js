import { SynthigyError, errorFromServer } from './errors.js'
import { newStreamId } from './ids.js'

const SSE_HEALTHY_MS = 5000
export const PING_MS = 120000
export const IDLE_MS = 60000

/** Resolves after `ms`, or at once when `signal` aborts. */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve() }
    const t = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** One /data/events session: an `open` frame once headers arrive, then parsed frames as `{ _sseEvent, _sseId, ...payload }`. */
async function* sseSession(client, { signal, lastEventId, stream, pingMs = PING_MS, idleMs = IDLE_MS }) {
  const headers = { Accept: 'text/event-stream' }
  if (lastEventId) headers['Last-Event-ID'] = lastEventId
  const link = new AbortController()
  const onAbort = () => link.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) link.abort()
  let dead = false
  let wake
  const deadP = new Promise((r) => { wake = r })
  const kill = () => { dead = true; link.abort(); wake() }
  let idle
  let pinger
  const stop = () => { clearTimeout(idle); clearInterval(pinger); signal?.removeEventListener('abort', onAbort) }
  let resp
  try {
    resp = await client._fetchAuth(
      `${client._endpoint}/data/events${stream ? `?stream=${encodeURIComponent(stream)}` : ''}`,
      { headers, signal: link.signal },
      { applyTimeout: false })
  } catch (e) { stop(); throw e }
  if (!resp.ok) {
    stop()
    const text = await resp.text().catch(() => '')
    let data
    try { data = JSON.parse(text) } catch { /* not JSON */ }
    if (data?.error) throw errorFromServer(data.error, resp.status)
    throw new SynthigyError(`SSE connect failed (${resp.status})`, 'HTTP_ERROR', text)
  }
  if (!resp.body) { stop(); throw new SynthigyError('SSE response has no body', 'HTTP_ERROR') }

  // subscriptions may be posted only after this frame: earlier posts race stream creation and are lost
  yield { _sseEvent: 'open', stream }

  const arm = () => { clearTimeout(idle); idle = setTimeout(kill, idleMs) }
  arm()
  if (stream) {
    pinger = setInterval(async () => {
      try {
        const r = await client._fetchAuth(`${client._endpoint}/data/subscription/ping?stream=${encodeURIComponent(stream)}`,
          { method: 'POST', signal: link.signal })
        if (r.status === 404) kill()
      } catch (e) {
        if (e?.code === 'UNAUTHORIZED') kill()
      }
    }, pingMs)
  }

  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let eventType = 'message'
  let dataLines = []
  let eventId = null
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), deadP.then(() => ({ done: true }))])
      if (done) break
      arm()
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split(/\r?\n/)
      buf = lines.pop()
      for (const line of lines) {
        if (line.startsWith('event:')) eventType = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        else if (line.startsWith('id:')) eventId = line.slice(3).trim()
        else if (line === '') {
          if (dataLines.length > 0) {
            let payload
            try { payload = JSON.parse(dataLines.join('\n')) } catch { /* malformed frame */ }
            if (payload !== undefined) yield { _sseEvent: eventType, _sseId: eventId, ...payload }
          }
          eventType = 'message'
          dataLines = []
          eventId = null
        }
      }
    }
  } catch (e) {
    if (!dead) throw e
  } finally {
    stop()
    // cancel() rejects on an aborted stream; without the catch that is an unhandled rejection
    try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
  }
}

/** Change notifications from /data/events, reconnecting with Last-Event-ID and backoff until `signal` aborts. */
export async function* listen(client, opts) {
  const signal = opts?.signal
  let delay = 1000
  let lastEventId = null
  while (!signal?.aborted) {
    const stream = newStreamId()
    let opened = false
    let healthy = false
    const started = Date.now()
    try {
      for await (const event of sseSession(client, { signal, lastEventId, stream, pingMs: opts?.pingMs, idleMs: opts?.idleMs })) {
        if (event._sseId) lastEventId = event._sseId
        if (event._sseEvent === 'open') {
          opened = true
          yield { type: 'sse/open', stream: event.stream }
          continue
        }
        const { _sseEvent, _sseId, ...payload } = event
        if (payload.type === undefined && _sseEvent && _sseEvent !== 'message') payload.type = _sseEvent
        healthy = true
        yield payload
      }
    } catch (e) {
      if (signal?.aborted || e?.name === 'AbortError') return
      if (e?.code === 'UNAUTHORIZED' || e?.code === 'FORBIDDEN' || e?.status === 403) throw e
    }
    if (opened && !signal?.aborted) yield { type: 'sse/close', stream }
    // a stream that closes at once, cleanly or not, must back off or every client loops on the server
    if (healthy || Date.now() - started >= SSE_HEALTHY_MS) {
      delay = 1000
    } else {
      await sleep(delay, signal)
      delay = Math.min(delay * 2, 30000)
    }
  }
}
