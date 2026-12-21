import { SynthigyError } from './errors.js'

/** The platform API's audience: /data, /schema, /history, /logs and subscriptions need a token bound to it. */
export const PLATFORM_AUDIENCE = 'https://synthigy.com'

/** A cached token while it has 30 s left, else one shared request per audience. */
function cachedToken(src, audience, mint) {
  const key = audience || ''
  const cached = src._tokens.get(key)
  if (cached && Date.now() < cached.expiresAt - 30000) return cached.token
  let p = src._inflight.get(key)
  if (!p) {
    // a clear() during the mint drops its result: it must not overwrite a newer token
    p = mint()
      .then((t) => { if (src._inflight.get(key) === p) src._tokens.set(key, t); return t.token })
      .finally(() => { if (src._inflight.get(key) === p) src._inflight.delete(key) })
    src._inflight.set(key, p)
  }
  return p
}

const REFUSAL_CODES = {
  invalid_client: 'INVALID_CLIENT',
  invalid_scope:  'INVALID_SCOPE',
  invalid_target: 'INVALID_AUDIENCE',
}

/** An RFC 6749 §5.2 / RFC 8707 refusal under its own code; any other refusal is UNAUTHORIZED. */
function tokenRefusal(status, text) {
  let oauth = null
  try { oauth = JSON.parse(text) } catch {}
  if (typeof oauth?.error !== 'string' || oauth.error === '') {
    return new SynthigyError(`Token request failed (${status}): ${text}`, 'UNAUTHORIZED', undefined, { status })
  }
  const code = Object.hasOwn(REFUSAL_CODES, oauth.error) ? REFUSAL_CODES[oauth.error] : 'UNAUTHORIZED'
  const desc = typeof oauth.error_description === 'string' && oauth.error_description !== ''
    ? ` — ${oauth.error_description}` : ''
  return new SynthigyError(`Token request refused (${status}): ${oauth.error}${desc}`, code, oauth, {
    status,
    hint: code === 'INVALID_CLIENT' ? 'check the client id and secret, and that the client is active' : undefined,
  })
}

/** client_credentials tokens, cached per audience. */
export class TokenManager {
  constructor({ tokenUrl, clientId, clientSecret, scope, fetch: fetchImpl }) {
    this._tokenUrl = tokenUrl
    this._clientId = clientId
    this._clientSecret = clientSecret
    this._scope = scope
    this._fetch = fetchImpl ?? globalThis.fetch.bind(globalThis)
    this._tokens = new Map()
    this._inflight = new Map()
  }

  getToken(audience) {
    return cachedToken(this, audience, () => this._mint(audience))
  }

  async _mint(audience) {
    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this._clientId,
      client_secret: this._clientSecret,
    })
    if (this._scope) params.set('scope', this._scope)
    if (audience) params.set('audience', audience)
    const resp = await this._fetch(this._tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    })
    if (!resp.ok) throw tokenRefusal(resp.status, await resp.text())
    const data = await resp.json()
    if (typeof data?.access_token !== 'string' || data.access_token === '') {
      throw new SynthigyError('Token response carried no access_token', 'UNAUTHORIZED', data)
    }
    return { token: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 }
  }

  clear() {
    this._tokens.clear()
    this._inflight.clear()
  }
}

const SUPERVISED_TIMEOUT_MS = 5000

/** The process's one JSON-RPC channel to its supervising parent over stdio, with its token cache. */
class SupervisedIO {
  constructor() {
    this._pending = new Map()
    this._nextId = 0
    this._tokens = new Map()
    this._inflight = new Map()
    this._buffer = ''
    this._readerStarted = false
    this._writeGuarded = false
    this._writeBroken = false
  }

  _ensureReader() {
    if (this._readerStarted) return
    this._readerStarted = true
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => this._onData(chunk))
    process.stdin.on('end', () => this._onEnd())
    process.stdin.on('error', () => this._onEnd())
  }

  _ensureWriteGuard() {
    if (this._writeGuarded) return
    this._writeGuarded = true
    // without this listener an EPIPE 'error' event from a gone parent crashes the host process
    process.stdout.on('error', () => { this._writeBroken = true })
  }

  _onData(chunk) {
    this._buffer += chunk
    let idx
    while ((idx = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, idx)
      this._buffer = this._buffer.slice(idx + 1)
      this._handleLine(line)
    }
  }

  _handleLine(line) {
    try {
      const trimmed = line.trim()
      if (!trimmed || trimmed[0] !== '{') return
      const msg = JSON.parse(trimmed)
      if (msg.jsonrpc !== '2.0') return
      this._pending.get(msg.id)?.(msg)
    } catch { /* a malformed line must not end the listener */ }
  }

  _onEnd() {
    const waiters = [...this._pending.values()]
    this._pending.clear()
    for (const deliver of waiters) deliver(null)
  }

  /** One JSON-RPC request; null on timeout, parent EOF or a broken pipe. */
  _ask(method, params, timeoutMs) {
    this._ensureReader()
    this._ensureWriteGuard()
    process.stdin.ref?.()
    const id = ++this._nextId
    return new Promise((resolve) => {
      let settled = false
      let timer
      const deliver = (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._pending.delete(id)
        // a ref'd stdin keeps the event loop alive — the process would never exit
        if (this._pending.size === 0) process.stdin.unref?.()
        resolve(v)
      }
      timer = setTimeout(() => deliver(null), timeoutMs)
      this._pending.set(id, deliver)
      if (this._writeBroken) { deliver(null); return }
      try {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n')
      } catch {
        deliver(null)
      }
    })
  }

  getToken(audience) {
    return cachedToken(this, audience, () => this._askToken(audience))
  }

  async _askToken(audience) {
    const msg = await this._ask('auth.token', audience ? { audience } : {}, SUPERVISED_TIMEOUT_MS)
    if (!msg) {
      throw new SynthigyError(
        'Timed out waiting for auth.token from the supervising parent — ' +
        'a hung or missing parent must not hang the bot. Check the ' +
        'parent process (synthigy exec/agent, or the robotics commander) ' +
        'is still connected.', 'NO_TOKEN')
    }
    if (msg.error) throw new SynthigyError(msg.error.message || 'auth.token request denied', 'NO_TOKEN')
    const token = msg.result?.token
    if (!token) throw new SynthigyError('auth.token response carried no token', 'NO_TOKEN')
    const raw = msg.result?.expires_in
    const n = raw == null ? NaN : Number(raw)
    return { token, expiresAt: Date.now() + (Number.isFinite(n) ? n : 300) * 1000 }
  }

  clear() {
    this._tokens.clear()
    this._inflight.clear()
  }
}

let supervisedIO = null

/** Tokens asked of the supervising parent (SYNTHIGY_SUPERVISED=1); every client in the process shares one channel and cache. */
export class SupervisedTokenSource {
  getToken(audience) {
    supervisedIO ??= new SupervisedIO()
    return supervisedIO.getToken(audience)
  }

  clear() {
    supervisedIO?.clear()
  }
}

export function noTokenError() {
  return new SynthigyError(
    'no Synthigy token: set token, or clientId + clientSecret, or set ' +
    'SYNTHIGY_TOKEN, or run under `synthigy exec` (or a Synthigy agent) ' +
    'with SYNTHIGY_SUPERVISED=1 so a parent can supply one.', 'NO_TOKEN')
}
