/**
 * Synthigy Data API Client SDK
 *
 * Thin, zero-dependency client for Synthigy's /data endpoint.
 * Handles service-identity token acquisition (client credentials) and
 * acting as a user through a session (`acting_sid`).
 *
 * `client.login` covers the OAuth2 authorization-code + PKCE exchange for a
 * server-side (confidential) app; sessions and routing stay yours.
 *
 * Intentionally out of scope — leave to the user's chosen libraries:
 *   - ID-token JWT verification (pick `jose`, `jsonwebtoken`, etc.)
 *   - HTTP pooling, and retrying anything but SERVER_BUSY (wrap `fetch` as you see fit)
 *
 * @example
 * ```js
 * import { createClient } from '@synthigy/sdk'
 *
 * const client = createClient({
 *   endpoint: 'https://synthigy.example.com',
 *   clientId: 'my-service',
 *   clientSecret: process.env.SYNTHIGY_CLIENT_SECRET
 * })
 *
 * // Entity names match your ERD model: 'User', 'user', 'user_role', 'UserRole'
 * const users = await client.search('User', {
 *   active: eq(true),
 *   _limit: 10
 * }, {
 *   name: null,
 *   email: null,
 *   roles: rel({ name: null })
 * }, { actingSession: req.session.sid })
 * ```
 */

import { watch as _watch, watchSchema as _watchSchema, getMultiplexer, Watch, SchemaWatch, WatchError } from './watch.js'
import { watchQuery as _watchQuery, watchSqlTemplate as _watchSqlTemplate, QueryWatch, SqlTemplateWatch } from './watch-query.js'
import { createLoginApi, rejectingLoginStore, MemoryLoginStore } from './login.js'
import { createBrowserLogin as _createBrowserLogin, silentCallback } from './browser-login.js'

export { Watch, SchemaWatch, WatchError, QueryWatch, SqlTemplateWatch, MemoryLoginStore, silentCallback }

/**
 * Browser login as a public client (PKCE, silent renew, tokens in memory).
 * Pass `login.tokenProvider()` to `createClient({ tokenProvider })`.
 */
export function createBrowserLogin(config) {
  return _createBrowserLogin(config, { SynthigyError })
}

// ============================================================================
// Operators — helper functions for building where clauses
// ============================================================================

export const eq = (v) => ({ _eq: v })
export const neq = (v) => ({ _neq: v })
export const gt = (v) => ({ _gt: v })
export const gte = (v) => ({ _ge: v })
export const lt = (v) => ({ _lt: v })
export const lte = (v) => ({ _le: v })
export const in_ = (...v) => ({ _in: v.flat() })
export const nin = (...v) => ({ _nin: v.flat() })
export const like = (v) => ({ _like: v })
export const ilike = (v) => ({ _ilike: v })
export const isNull = () => ({ _is_null: true })
export const isNotNull = () => ({ _is_not_null: true })

// Boolean composers — combine where clauses.
//   and({ active: eq(true) }, { age: gt(18) })  →  { _and: [...] }
export const and = (...clauses) => ({ _and: clauses.flat() })
export const or = (...clauses) => ({ _or: clauses.flat() })
export const not = (clause) => ({ _not: clause })

// ============================================================================
// Selection helpers
// ============================================================================

/**
 * Relation selection helper for complex cases (args, alias, multiple).
 *
 * For simple relations, just pass an object — the SDK wraps it automatically:
 *   { roles: { name: null } }  →  { roles: [{ selections: { name: null } }] }
 *
 * Use rel() when you need args, alias, or multiple occurrences:
 *   { roles: rel({ name: null }, { _limit: 5 }) }
 *   { roles: [
 *       rel({ name: null }, { active: { _eq: true } }, "activeRoles"),
 *       rel({ name: null }, { active: { _eq: false } }, "archived")
 *   ]}
 *
 * @param {Object} selections - Attribute selections for the relation
 * @param {Object} [args] - Optional filter arguments for the relation
 * @param {string} [alias] - Optional alias for the field
 * @returns {Object} Selection config object; use as-is or in an array for multiple
 */
export function rel(selections, args, alias) {
  const config = { selections: normalizeSelection(selections) }
  if (args) config.args = args
  if (alias) config.alias = alias
  return config
}

/**
 * Normalize a selection for the wire format.
 *
 * Accepts multiple shorthand forms:
 *
 *   Scalars:
 *     null, true        → null (include field)
 *
 *   Array of strings (flat selection):
 *     ['name', 'email'] → { name: null, email: null }
 *
 *   Object shorthand (relation):
 *     { roles: { name: true } }
 *     → { roles: [{ selections: { name: null } }] }
 *
 *   Explicit array (relation with args/alias/multiple):
 *     { roles: [{ selections: { name: null }, args: {...} }] }
 *     → passed through, nested selections normalized
 *
 * All forms can be mixed at any nesting level.
 *
 * Join semantics are the SERVER's: absent `_join` is LEFT (a selection is
 * a projection and never drops parents; relation args filter the related
 * rows). The client injects nothing — pass `args: { _join: 'inner' }`
 * explicitly when the relation's existence should scope its parent, or
 * `'none'` to keep only parents with no matching related row.
 */
/**
 * Ensure an XSQL operation DOCUMENT (STRICT wire: XSQL travels only as
 * {op: 'xsql', xsql: <document>}). Sources already starting with `@` pass
 * through — their @verb is authoritative; bare rooted bodies get a
 * synthetic `@<op> _q` header.
 */
function xsqlDocument(source, op) {
  return source.trimStart().startsWith('@') ? source : `@${op} _q\n${source}`
}

function normalizeSelection(selection) {
  if (selection === null || selection === undefined) return selection
  if (selection === true) return null

  // Array of strings → expand to object
  if (Array.isArray(selection)) {
    if (selection.length > 0 && typeof selection[0] === 'string') {
      const expanded = {}
      for (const field of selection) expanded[field] = null
      return expanded
    }
    // Array of rel() configs — normalize nested selections
    return selection.map(config => ({
      ...config,
      ...(config.selections ? { selections: normalizeSelection(config.selections) } : {}),
    }))
  }

  if (typeof selection !== 'object') return selection

  const normalized = {}
  for (const [key, value] of Object.entries(selection)) {
    if (value === null || value === undefined || value === true) {
      // Scalar field
      normalized[key] = null
    } else if (Array.isArray(value)) {
      if (value.length > 0 && typeof value[0] === 'string') {
        // Array of strings as flat selection shorthand
        normalized[key] = [{ selections: normalizeSelection(value) }]
      } else {
        // Array of rel() configs — normalize nested selections
        normalized[key] = value.map(config => ({
          ...config,
          ...(config.selections ? { selections: normalizeSelection(config.selections) } : {}),
        }))
      }
    } else if (typeof value === 'object') {
      if ('selections' in value) {
        // rel() config object — wrap in array
        normalized[key] = [{ ...value, selections: normalizeSelection(value.selections) }]
      } else {
        // Plain shorthand object → wrap as [{ selections: ... }]
        normalized[key] = [{ selections: normalizeSelection(value) }]
      }
    } else {
      normalized[key] = value
    }
  }
  return normalized
}

// ============================================================================
// Tree Composition — nest flat tree/search-tree results
// ============================================================================

/**
 * Read the parent-id off a record using the named FK relation.
 *
 * Accepts either shape:
 *   { father: { xid: "...", ... } }  ← relation included in selection
 *   { father: "..." }                ← or just the id string (rare)
 *   { father: null } or { father: undefined }
 *
 * Works on kebab, snake, or camel casings of the relation name.
 */
function parentId(record, on) {
  if (!record) return null
  // Try a few key-case variants so callers don't have to care
  const variants = [on, on.replace(/-/g, '_'), on.replace(/_/g, '-')]
  for (const k of variants) {
    if (k in record) {
      const v = record[k]
      if (v === null || v === undefined) return null
      if (typeof v === 'object') return v.xid ?? v.euuid ?? v._eid ?? null
      return v
    }
  }
  return null
}

function recordId(record) {
  return record?.xid ?? record?.euuid ?? record?._eid ?? null
}

/**
 * Compose a flat list of records into a single tree rooted at `rootId`.
 *
 * Typical use after `client.getTree(entity, root, on, selection)`:
 *
 *   const flat = await client.getTree('Human', howard, 'father',
 *     { first_name: null, father: { xid: null } })
 *   const tree = composeTree(flat, { on: 'father', rootId: howard })
 *   // → { xid, first_name, _children: [ {..., _children: [...]}, ... ] }
 *
 * Each record must include the parent-FK relation in the selection so the
 * composer can link children to parents. Each child gets attached under the
 * constant `children` key (regardless of which relation we walked).
 *
 * @param {Array<Object>} records - Flat result list (from getTree/searchTree)
 * @param {Object} opts
 * @param {string} opts.on - Relation name used to walk the tree
 * @param {string} [opts.rootId] - Root's id; if omitted, first record is root
 * @param {string} [opts.childrenKey='_children'] - Output nesting key
 * @returns {Object|null} Nested tree, or null if root isn't found
 */
// Two-pass indexing: record-by-id + parent→children-ids. Using id-level
// links avoids a snapshot bug where mutating a child's children after it's
// been copied into a parent leaves stale data in the parent.
function buildIndexes(records, on) {
  const byId = new Map()
  const kids = new Map()
  for (const r of records) {
    const id = recordId(r)
    if (id == null) continue
    byId.set(id, r)
    const pid = parentId(r, on)
    if (pid != null && pid !== id) {
      if (!kids.has(pid)) kids.set(pid, [])
      kids.get(pid).push(id)
    }
  }
  return { byId, kids }
}

function buildSubtree(byId, kids, childrenKey, id, visited) {
  if (visited.has(id)) return null        // cycle — break
  visited.add(id)
  const record = byId.get(id)
  const childIds = kids.get(id) ?? []
  const result = {
    ...record,
    [childrenKey]: childIds
      .map(cid => buildSubtree(byId, kids, childrenKey, cid, visited))
      .filter(x => x !== null),
  }
  visited.delete(id)
  return result
}

export function composeTree(records, { on, rootId, childrenKey = '_children' } = {}) {
  if (!Array.isArray(records) || records.length === 0) return null
  if (!on) throw new Error('composeTree: `on` (relation name) is required')

  const { byId, kids } = buildIndexes(records, on)
  const root = rootId ?? recordId(records[0])
  return byId.has(root) ? buildSubtree(byId, kids, childrenKey, root, new Set()) : null
}

/**
 * Compose a flat list into a forest — returns an array of trees where each
 * tree is rooted at a record whose parent isn't present in the set. Useful
 * for `search-tree` results where multiple independent ancestor chains may
 * be returned.
 *
 * @param {Array<Object>} records
 * @param {Object} opts
 * @param {string} opts.on - Relation name
 * @param {string} [opts.childrenKey='children']
 * @returns {Array<Object>}
 */
export function composeForest(records, { on, childrenKey = '_children' } = {}) {
  if (!Array.isArray(records) || records.length === 0) return []
  if (!on) throw new Error('composeForest: `on` (relation name) is required')

  const { byId, kids } = buildIndexes(records, on)
  const rootIds = []
  for (const r of records) {
    const id = recordId(r)
    if (id == null) continue
    const pid = parentId(r, on)
    if (pid == null || !byId.has(pid) || pid === id) rootIds.push(id)
  }
  return rootIds.map(id => buildSubtree(byId, kids, childrenKey, id, new Set()))
}

// ============================================================================
// Subscription descriptors
// ============================================================================

/**
 * Normalize a subscription descriptor argument.
 *
 *   ['xid-a', 'xid-b']                                    → {records: Set(2)}
 *   { records: ['xid-a'], operations: ['update'] }        → {records: Set(1), operations: Set(1)}
 *
 * Throws SynthigyError on bad input or the legacy entity-firehose form
 * (a plain string).
 *
 * @private
 */
function _normalizeDescriptor(arg) {
  if (typeof arg === 'string') {
    throw new SynthigyError(
      'Subscriptions are records-only. Pass an array of xids or {records: [...]} instead of an entity name.',
      'INVALID_SUBSCRIPTION'
    )
  }
  if (Array.isArray(arg)) {
    if (arg.length === 0) {
      throw new SynthigyError('records must be a non-empty array of xid strings',
                              'EMPTY_RECORDS')
    }
    return { records: new Set(arg) }
  }
  if (arg && typeof arg === 'object' && Array.isArray(arg.records)) {
    if (arg.records.length === 0) {
      throw new SynthigyError('records must be a non-empty array of xid strings',
                              'EMPTY_RECORDS')
    }
    const out = { records: new Set(arg.records) }
    if (arg.acting_sid) out.sid = String(arg.acting_sid)
    if (arg.operations !== undefined) {
      if (!Array.isArray(arg.operations)) {
        throw new SynthigyError('operations must be an array of vocab strings',
                                'INVALID_OPERATIONS')
      }
      out.operations = new Set(arg.operations)
    }
    return out
  }
  throw new SynthigyError(
    'Expected an array of xids or a {records, operations?} descriptor',
    'INVALID_SUBSCRIPTION'
  )
}

/**
 * Stable string key for a normalized descriptor — sorted records +
 * sorted operations, JSON-stringified. Used as the local mirror key
 * when the caller doesn't pass an explicit `key`. Re-subscribing with
 * the same records + operations is therefore idempotent.
 *
 * @private
 */
function _descriptorKey(descriptor) {
  const records = [...descriptor.records].sort()
  const operations = descriptor.operations
    ? [...descriptor.operations].sort()
    : null
  return JSON.stringify({ records, operations, sid: descriptor.sid ?? null })
}

// ============================================================================
// Token Manager — handles client credentials flow
// ============================================================================

class TokenManager {
  constructor({ tokenUrl, clientId, clientSecret, scope, fetch: fetchImpl }) {
    this._tokenUrl = tokenUrl
    this._clientId = clientId
    this._clientSecret = clientSecret
    this._scope = scope
    this._fetch = fetchImpl ?? globalThis.fetch.bind(globalThis)
    this._tokens = new Map()  // audience -> { token, expiresAt }
    this._inflight = new Map() // audience -> Promise<token>; parallel first calls share one request
  }

  async getToken(audience) {
    return _cachedToken(this, audience, () => this._mint(audience))
  }

  async _mint(audience) {
    const key = audience || ''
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

    if (!resp.ok) throw _tokenRefusal(resp.status, await resp.text())

    const data = await resp.json()
    this._tokens.set(key, {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    })
    return data.access_token
  }

  /** Drop every cached token — the next getToken() call refetches. */
  clear() {
    this._tokens.clear()
    this._inflight.clear()
  }
}

/** A cached token while it has 30 s left, else one shared request per audience. */
function _cachedToken(src, audience, mint) {
  const key = audience || ''
  const cached = src._tokens.get(key)
  if (cached && Date.now() < cached.expiresAt - 30000) return cached.token
  let p = src._inflight.get(key)
  if (!p) {
    p = mint().finally(() => { if (src._inflight.get(key) === p) src._inflight.delete(key) })
    src._inflight.set(key, p)
  }
  return p
}

/** RFC 6749 §5.2 / RFC 8707 refusals with their own code; any other refusal is UNAUTHORIZED. */
const REFUSAL_CODES = {
  invalid_client: 'INVALID_CLIENT',
  invalid_scope:  'INVALID_SCOPE',
  invalid_target: 'INVALID_AUDIENCE',
}

function _tokenRefusal(status, text) {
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

// ============================================================================
// Supervised stdio — SYNTHIGY_SUPERVISED=1. The SDK never mints locally
// under this mode: the CLI/commander is the platform's stdio owner, so a
// token is asked for over JSON-RPC on the process's OWN stdio (supervise
// grammar) instead. {token, expires_in} is deliberately byte-compatible
// with robotics' request-access-token response, so this ask serves both
// parents (exec locally, the commander through a reacher agent in
// production). Node-only — a browser has neither process.stdin nor
// process.env, so this code path is only ever reached behind the
// `typeof process !== 'undefined'` guard in the constructor below.
//
// JS is single-threaded, so there's no read-race the way the Python SDK
// has (two OS threads calling readline() on the same stdin can steal each
// other's line there) — a persistent 'data' listener buffering chunks and
// splitting on '\n' is the whole story, no lock/thread machinery needed.
// Still ONE listener for the whole process lifetime (not one per ask):
// every SupervisedTokenSource shares the one supervising parent, so a
// second independent ask would just be a wasted round trip — and the
// cache lives here too, for the same reason.
// ============================================================================

const SUPERVISED_TIMEOUT_MS = 5000

class SupervisedIO {
  constructor() {
    this._pending = new Map()   // request id -> deliver(msg|null)
    this._nextId = 0
    this._tokens = new Map()    // audience -> { token, expiresAt }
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

  // Node raises stdout write failures (EPIPE — parent already gone) as an
  // async 'error' EVENT, not an exception from write() itself; an
  // unhandled 'error' event on a stream crashes the whole process. This
  // listener is the fix — once attached, a broken pipe just flips a flag
  // that future asks check, instead of taking the host process down with
  // it. Attached lazily (not at module load) so a process that never
  // touches a supervised token never installs it.
  _ensureWriteGuard() {
    if (this._writeGuarded) return
    this._writeGuarded = true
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

  // Strict candidate test (first byte '{', then parses, then carries
  // jsonrpc:"2.0") — the same rule the parent side uses. A malformed
  // candidate line must not take the dispatcher down with it — the whole
  // body is one try/catch, never letting a bad line kill future asks.
  _handleLine(line) {
    try {
      const trimmed = line.trim()
      if (!trimmed || trimmed[0] !== '{') return
      const msg = JSON.parse(trimmed)
      if (msg.jsonrpc !== '2.0') return
      const deliver = this._pending.get(msg.id)
      if (deliver) deliver(msg)
    } catch {
      // Malformed JSON, or anything else — keep listening.
    }
  }

  // EOF, or a stdin stream error: there is no listener anymore. Flush
  // every pending ask so it fails fast instead of idling to its own
  // timeout.
  _onEnd() {
    const waiters = [...this._pending.values()]
    this._pending.clear()
    for (const deliver of waiters) deliver(null)
  }

  // Sends one JSON-RPC request, resolves with the matching response, or
  // null on timeout, parent EOF, or a write failure.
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

  // Per-audience cache with a 30s pre-expiry buffer, matching
  // TokenManager's own discipline — extended process-wide (one cache) since
  // every SupervisedTokenSource in a process shares one supervising parent.
  async getToken(audience) {
    return _cachedToken(this, audience, () => this._askToken(audience))
  }

  async _askToken(audience) {
    const key = audience || ''
    const params = audience ? { audience } : {}
    const msg = await this._ask('auth.token', params, SUPERVISED_TIMEOUT_MS)

    if (!msg) {
      throw new SynthigyError(
        'Timed out waiting for auth.token from the supervising parent — ' +
        'a hung or missing parent must not hang the bot. Check the ' +
        'parent process (synthigy exec/agent, or the robotics commander) ' +
        'is still connected.', 'NO_TOKEN')
    }
    if (msg.error) {
      throw new SynthigyError(msg.error.message || 'auth.token request denied', 'NO_TOKEN')
    }
    const token = msg.result?.token
    if (!token) {
      throw new SynthigyError('auth.token response carried no token', 'NO_TOKEN')
    }
    // A malformed/non-numeric expires_in from the parent must not crash
    // the cache-expiry computation.
    const raw = msg.result?.expires_in
    const n = raw == null ? NaN : Number(raw)
    const expiresIn = Number.isFinite(n) ? n : 300
    this._tokens.set(key, { token, expiresAt: Date.now() + expiresIn * 1000 })
    return token
  }

  clear() {
    this._tokens.clear()
    this._inflight.clear()
  }
}

let _supervisedIO = null
function _getSupervisedIO() {
  if (!_supervisedIO) _supervisedIO = new SupervisedIO()
  return _supervisedIO
}

/**
 * Token source for SYNTHIGY_SUPERVISED=1 — asks `auth.token` over the
 * process's own stdio instead of minting locally (the CLI/commander is
 * the platform's stdio owner; this SDK never mints). Same public shape as TokenManager
 * (getToken/clear) so call sites don't care which source is installed —
 * a thin handle onto the real, process-wide SupervisedIO singleton
 * (cache and all), so multiple clients in one process share one cache
 * instead of each asking the parent independently.
 */
class SupervisedTokenSource {
  getToken(audience) {
    return _getSupervisedIO().getToken(audience)
  }

  clear() {
    _getSupervisedIO().clear()
  }
}

/** The teaching throw: the error IS the UX, no flag, no silent anonymous fallback. */
function _noTokenError() {
  return new SynthigyError(
    'no Synthigy token: set token, or clientId + clientSecret, or set ' +
    'SYNTHIGY_TOKEN, or run under `synthigy exec` (or a Synthigy agent) ' +
    'with SYNTHIGY_SUPERVISED=1 so a parent can supply one.', 'NO_TOKEN')
}

// ============================================================================
// Error
// ============================================================================

/**
 * Map from error code → category. Codes not in the table fall back to
 * `internal` at construction time.
 *
 * Categories are stable enums consumers can branch on:
 *   - auth        — token / session / IdP issues. Re-authenticate.
 *   - iam         — RBAC/RLS denial. Caller lacks permission.
 *   - validation  — caller's request shape is invalid.
 *   - not_found   — referenced entity/relation/record doesn't exist.
 *   - conflict    — constraint violation, optimistic-concurrency, etc.
 *   - rate_limit  — too many requests.
 *   - network     — transport failure (DNS, TCP, timeout, abort).
 *   - internal    — unexpected server error. Retry-safe; check logs.
 */
const ERROR_CATEGORIES = {
  // auth
  UNAUTHORIZED:               'auth',
  CLIENT_NOT_FOUND:           'auth',
  CLIENT_INACTIVE:            'auth',
  PUBLIC_CLIENT_FORBIDDEN:    'auth',
  SESSION_NOT_FOUND:          'auth',
  SESSION_INACTIVE:           'auth',
  SESSION_CLIENT_MISMATCH:    'auth',
  RECORD_NOT_READABLE:        'auth',
  USER_TOKEN_FORBIDDEN:       'auth',
  TARGET_FORBIDDEN:           'auth',
  USER_NOT_FOUND:             'auth',
  USER_INACTIVE:              'auth',
  PROVISION_FORBIDDEN:        'auth',
  CLAIM_INVALID:              'auth',
  NO_TOKEN:                   'auth', // client-side: no token source configured — retrying can't fix it
  NO_ENDPOINT:                'validation', // client-side: no endpoint configured — retrying can't fix it
  IMMUTABLE_VERSION_ALTERED:  'validation',
  ENTITY_NAME_CONFLICT:       'validation',
  FIELD_KEY_CONFLICT:         'validation',
  SYSTEM_ENTITY_RLS:          'validation',
  RLS_GUARD_BROKEN:           'validation',
  VERSION_NAME_TAKEN:         'validation',
  NO_LOGIN_STORE:             'auth', // client-side: no login store registered — retrying can't fix it
  LOGIN_NONCE_MISMATCH:       'auth',
  LOGIN_EXCHANGE_FAILED:      'auth',
  SILENT_TIMEOUT:             'auth',
  USERINFO_SUB_MISMATCH:      'auth',
  INVALID_CLIENT:             'auth',
  INVALID_SCOPE:              'auth',
  INVALID_AUDIENCE:           'auth',
  // OAuth error codes the IdP redirects back with (RFC 6749 4.1.2.1, OIDC 3.1.2.6)
  access_denied:              'auth',
  login_required:             'auth',
  consent_required:           'auth',
  interaction_required:       'auth',
  // iam
  FORBIDDEN:                  'iam',
  LINKS_DISABLED:             'iam',
  FORBIDDEN_OP:               'iam',
  ENTITY_FORBIDDEN:           'iam',
  ENTITY_NOT_READABLE:        'iam',
  RELATION_NOT_READABLE:      'iam',
  RELATION_FORBIDDEN:         'iam',
  ATTRIBUTE_FORBIDDEN:        'iam',
  ROW_FORBIDDEN:              'iam',
  CREATE_FORBIDDEN:           'iam',
  DELETE_FORBIDDEN:           'iam',
  SLOT_OCCUPIED:              'iam',
  SYSTEM_DATASET_ENGINE_OWNED: 'iam',
  SYSTEM_ENTITY_ALTERED:      'iam',
  ENGINE_OWNED:               'iam',
  // validation
  INVALID_BODY:               'validation',
  NO_OPERATIONS:              'validation',
  UNKNOWN_OP:                 'validation',
  UNKNOWN_OPERATOR:           'validation',
  INVALID_JOIN:               'validation',
  MISSING_ON:                 'validation',
  MISSING_ROOT:               'validation',
  UNKNOWN_TREE_RELATION:      'validation',
  MISSING_RECORDS:            'validation',
  EMPTY_RECORDS:              'validation',
  MISSING_ENTITIES:           'validation',
  EMPTY_ENTITIES:             'validation',
  MISSING_RELATIONS:          'validation',
  EMPTY_RELATIONS:            'validation',
  INVALID_RELATION_NAME:      'validation',
  INVALID_SUBSCRIPTION:       'validation',
  INVALID_OPERATIONS:         'validation',
  INVALID_INTEREST:           'validation',
  EMPTY_INTEREST:             'validation',
  UNSUPPORTED_TYPE:           'validation',
  XSQL_PARSE_ERROR:           'validation',
  TEMPLATE_BAD_CTE:           'validation',
  TEMPLATE_UNBALANCED_PARENS: 'validation',
  TEMPLATE_ERROR:             'validation',
  TEMPLATE_PARAM_ERROR:       'validation',
  QUERY_NOT_SELECT:           'validation',
  PARAM_MISSING:              'validation',
  PARAM_TYPE_MISMATCH:        'validation',
  NOT_CONNECTED:              'validation', // client-side guard — retrying without connecting can't fix it
  LOGIN_STATE_UNKNOWN:        'validation',
  LOGIN_REQUIRES_CONFIDENTIAL_CLIENT: 'validation',
  XID_REQUIRED:               'validation',
  NAMESPACE_REQUIRED:         'validation',
  DUPLICATE_OPERATION:        'validation',
  BATCH_MEMBER_UNRESOLVED:    'validation',
  CONFIG_ERROR:               'validation',
  CLAIM_METHOD_NOT_ALLOWED:   'validation',
  PASSWORD_TOO_WEAK:          'validation',
  RETURN_URL_NOT_REGISTERED:  'validation',
  NAME_REQUIRED:              'validation',
  FILE_TOO_LARGE:             'validation',
  ZIP_TOO_LARGE:              'validation',
  UNSUPPORTED_MEDIA_TYPE:     'validation',
  RANGE_NOT_SATISFIABLE:      'validation',
  // not_found
  UNKNOWN_ENTITY:             'not_found',
  UNKNOWN_RELATION:           'not_found',
  UNKNOWN_TEMPLATE_RELATION:  'not_found',
  HISTORY_UNAVAILABLE:        'not_found', // no audit provider — retrying can't fix it
  NOT_FOUND:                  'not_found',
  FILE_NOT_FOUND:             'not_found',
  LINK_NOT_FOUND:             'not_found',
  FOLDER_NOT_FOUND:           'not_found',
  FOLDER_NOT_EMPTY:           'conflict',
  FOLDER_NAME_TAKEN:          'conflict',
  FOLDER_CYCLE:               'conflict',
  INVALID_NAME:               'validation',
  INVALID_ACCESS:             'validation',
  UNKNOWN_GRANTEE:            'validation',
  INVALID_PATH:               'validation',
  INVALID_SETTINGS:           'validation',
  INVALID_QUERY:              'validation',
  METHOD_NOT_ALLOWED:         'validation',
  INVALID_SLICE:              'validation',
  INVALID_EXPIRES:            'validation',
  FILES_UNAVAILABLE:          'not_found', // the files module is not running — retrying can't fix it
  AUDIT_UNAVAILABLE:          'not_found', // file writes need audit history and none is running
  FILES_MIGRATING:            'internal',  // uploads paused while files move to a new store — retry shortly
  // conflict (e.g., DB constraint violations the server translates)
  FK_VIOLATION:               'conflict',
  MODEL_BUSY:                 'conflict',
  UNIQUE_VIOLATION:           'conflict',
  FILE_NAME_TAKEN:            'conflict',
  FILE_CHANGED:               'conflict',
  FILE_NOT_READY:             'conflict',
  VERSION_EXPIRED:            'not_found',
  CHECK_VIOLATION:            'conflict',
  NOT_NULL_VIOLATION:         'conflict',
  // validation (engine codes)
  BAD_ARGS_SHAPE:             'validation',
  BAD_DATA_SHAPE:             'validation',
  BAD_OP:                     'validation',
  BAD_ORDER_BY_SHAPE:         'validation',
  BAD_REQUEST:                'validation',
  BETWEEN_UPPER_REQUIRED:     'validation',
  CLIENT_REQUIRED:            'validation',
  CURSOR_REQUIRED:            'validation',
  DELETE_BATCH_LIMIT:         'validation',
  DIFF_TIMESTAMPS_REQUIRED:   'validation',
  ERASE_UNSUPPORTED:          'validation',
  INVALID_FILTER:             'validation',
  INVALID_LOG_CONFIG:         'validation',
  INVALID_LOG_CONFIG_ACTION:  'validation',
  INVALID_LOG_FILTER:         'validation',
  INVALID_OPERATION:          'validation',
  INVALID_ORDER:              'validation',
  INVALID_SELECTION:          'validation',
  INVALID_SELECTIONS:         'validation',
  INVALID_TEMPLATE_IDENTIFIER: 'validation',
  INVALID_TIMESTAMP:          'validation',
  INVALID_VALUE:              'validation',
  MISSING_ENTITY:             'validation',
  MISSING_REFS:               'validation',
  NON_UNIQUE_MATCH:           'validation',
  OP_REQUIRED:                'validation',
  PARAM_OPTIONAL_IN_OR:       'validation',
  RECORD_XID_REQUIRED:        'validation',
  SCHEMA_MISSING_CARDINALITY: 'validation',
  TYPE_MISMATCH:              'validation',
  UNIQUE_KEY_REQUIRED:        'validation',
  // not_found (engine codes)
  DOC_NOT_FOUND:              'not_found',
  REF_NOT_FOUND:              'not_found',
  SCHEMA_UNKNOWN_ATTRIBUTE:   'not_found',
  SCHEMA_UNKNOWN_ENTITY:      'not_found',
  SCHEMA_UNKNOWN_RELATION:    'not_found',
  UNKNOWN_ATTRIBUTE:          'not_found',
  UNKNOWN_ROLE:               'not_found',
  // conflict (engine codes)
  CONSTRAINT_VIOLATION:       'conflict',
  DEPENDENT_OBJECTS:          'conflict',
  GUARD_VIOLATION:            'conflict',
  HOOK_REFUSED:               'conflict',
  LOCKED:                     'conflict',
  SCHEMA_CONFLICT:            'conflict',
  // internal (engine codes)
  DB_UNAVAILABLE:             'internal',
  // rate / capacity
  TIMEOUT:                    'rate_limit',
  SERVER_BUSY:                'rate_limit',
  // network
  NETWORK_ERROR:              'network',
  // internal — fallback
  INTERNAL_ERROR:             'internal',
  OPERATION_ERROR:            'internal',
  HTTP_ERROR:                 'internal',
  OPERATION_FAILED:           'internal',
  USERINFO_FAILED:            'internal',
}

/**
 * Codes whose category is automatically retryable. Any other code is
 * one-shot: the caller must fix something before retrying. A code missing
 * from ERROR_CATEGORIES is retryable only when the server marks it so.
 */
const RETRYABLE_CATEGORIES = new Set(['network', 'rate_limit', 'internal'])

/** Times a request the engine turned away as SERVER_BUSY is sent in total; it never ran, so resending is safe. */
const BUSY_ATTEMPTS = 3

/** Cap on a Retry-After before jitter, so a proxy's long value can't park a call. */
const BUSY_MAX_SECONDS = 10

/**
 * SDK error class — every error the SDK throws is an instance.
 *
 * Always present:
 *   - .message  — human-readable description
 *   - .code     — stable string code (see ERRORS.md for the catalog)
 *   - .category — 'auth' | 'iam' | 'validation' | 'not_found' |
 *                 'conflict' | 'rate_limit' | 'network' | 'internal'
 *   - .retryable— boolean. True if the same request might succeed if retried.
 *
 * Optional, present when the server included them:
 *   - .details  — opaque payload from the server (legacy field; new
 *                 code should prefer the structured fields below)
 *   - .hint     — "Did you mean X?" suggestion for typos
 *   - .rule     — the rule that refused (e.g., 'relation_data')
 *   - .doc      — that rule's manual section (e.g., 'errors/relation_data'),
 *                 readable at GET /docs/errors/relation_data
 *   - .available— array of valid alternatives (e.g., relations on the entity)
 *   - .path     — JSON path into the request where validation failed
 *   - .entity   — entity name involved
 *   - .attribute— attribute name involved
 *   - .relation — relation name involved
 *   - .operator — operator name involved
 *   - .requestId— request ID for cross-correlation with server logs
 *   - .status   — HTTP status code (for transport-level errors)
 */
/**
 * The platform API this SDK is a client of. `/data`, `/schema`, `/history`,
 * `/logs` and subscriptions all require a token bound to it. It identifies the
 * API, never a deployment, so it is the same string on localhost and in
 * production — which is exactly why it is a constant here rather than
 * something every caller configures.
 */
export const PLATFORM_AUDIENCE = 'https://synthigy.com'

export class SynthigyError extends Error {
  constructor(message, code, details, extras) {
    super(message)
    this.name      = 'SynthigyError'
    this.code      = code
    this.category  = ERROR_CATEGORIES[code] ?? 'internal'
    this.retryable = typeof extras?.retryable === 'boolean'
      ? extras.retryable
      : Object.hasOwn(ERROR_CATEGORIES, code) && RETRYABLE_CATEGORIES.has(this.category)
    if (details !== undefined) this.details = details
    if (extras) {
      if (extras.hint        !== undefined) this.hint        = extras.hint
      if (extras.rule        !== undefined) this.rule        = extras.rule
      if (extras.doc         !== undefined) this.doc         = extras.doc
      if (extras.available   !== undefined) this.available   = extras.available
      if (extras.path        !== undefined) this.path        = extras.path
      if (extras.entity      !== undefined) this.entity      = extras.entity
      if (extras.attribute   !== undefined) this.attribute   = extras.attribute
      if (extras.relation    !== undefined) this.relation    = extras.relation
      if (extras.operator    !== undefined) this.operator    = extras.operator
      if (extras.requestId   !== undefined) this.requestId   = extras.requestId
      if (extras.status      !== undefined) this.status      = extras.status
      // Source position fields — populated for XSQL_PARSE_ERROR and
      // TEMPLATE_* errors. `line`/`col` are 1-based, suitable for
      // pointing an editor at the offending token. `start`/`end` are
      // range forms (`{line, col}` each) when the error spans a token.
      // `diagnostics` is the full array from the XSQL linter.
      if (extras.line        !== undefined) this.line        = extras.line
      if (extras.col         !== undefined) this.col         = extras.col
      if (extras.start       !== undefined) this.start       = extras.start
      if (extras.end         !== undefined) this.end         = extras.end
      if (extras.diagnostics !== undefined) this.diagnostics = extras.diagnostics
    }
  }
}

/**
 * Generate a fresh request ID for X-Request-Id headers. 16 chars of
 * URL-safe random — enough entropy to not collide in a single client's
 * lifetime, short enough to read in logs.
 * @internal
 */
/** A fresh id for one event stream: the engine keeps that stream's subscription set apart from the client's other streams. */
function _generateStreamId() {
  return globalThis.crypto.randomUUID().replaceAll('-', '')
}

function _generateRequestId() {
  const buf = new Uint8Array(12)
  ;(globalThis.crypto?.getRandomValues
    ? globalThis.crypto.getRandomValues(buf)
    : (() => { for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256) })())
  return Buffer.from(buf).toString('base64url')
}

/** A fetch rejection as NETWORK_ERROR; the caller's own abort and SynthigyErrors pass through. A timed-out call may have run, so only it is not retryable. */
// failures before the request left: a retry cannot repeat a write
const _NOT_SENT = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])

function _transportError(e, callerSignal) {
  const timedOut = e?.name === 'TimeoutError'
  if (e instanceof SynthigyError || (!timedOut && callerSignal?.aborted)) return e
  const cause = e?.cause?.code ?? e?.cause?.message ?? e?.message
  const err = new SynthigyError(
    timedOut ? 'The request timed out' : `The connection failed${cause ? ` (${cause})` : ''}`,
    'NETWORK_ERROR', undefined, { retryable: !timedOut && _NOT_SENT.has(e?.cause?.code) })
  err.cause = e
  return err
}

/**
 * Build a SynthigyError from a server-returned error object.
 * @internal
 */
function _errorFromServer(err, status, requestId) {
  return new SynthigyError(err.message, err.code, err.details, {
    hint:        err.hint,
    rule:        err.rule,
    doc:         err.doc,
    available:   err.available,
    path:        err.path,
    entity:      err.entity,
    attribute:   err.attribute,
    relation:    err.relation,
    operator:    err.operator,
    line:        err.line,
    col:         err.col,
    start:       err.start,
    end:         err.end,
    diagnostics: err.diagnostics,
    retryable:   err.retryable,
    requestId,
    status,
  })
}

/**
 * _errorFromServer for an error that may be missing, or lack its message or code.
 * @internal
 */
function _errorOr(err, status, message, code = 'HTTP_ERROR') {
  return _errorFromServer({ ...err, message: err?.message || message, code: err?.code || code }, status)
}

/**
 * The error of a non-ok /oauth/onboard[/complete] reply: a bare string code, unless the server sent its error object.
 * @internal
 */
async function onboardError(resp) {
  const data = await resp.json().catch(() => ({}))
  const code = (typeof data?.error === 'string' ? data.error : null)
  if (code) return new SynthigyError(`onboard failed: ${code}`, code.toUpperCase(), undefined, { status: resp.status })
  if (data?.error && typeof data.error === 'object') return _errorOr(data.error, resp.status, `onboard request failed (${resp.status})`)
  return new SynthigyError(`onboard request failed (${resp.status})`, 'HTTP_ERROR', undefined, { status: resp.status })
}

// ============================================================================
// Client
// ============================================================================

class SynthigyClient {
  /**
   * @param {Object} config
   * @param {string} [config.endpoint] - Synthigy base URL (default $SYNTHIGY_ENDPOINT)
   * @param {string} [config.clientId] - OAuth client ID (for client credentials)
   * @param {string} [config.clientSecret] - OAuth client secret
   * @param {string} [config.token] - Static bearer token (alternative to client credentials)
   * @param {{getToken: (audience?: string) => string|null|Promise<string|null>, clear: () => void}} [config.tokenProvider]
   *   - Caller-owned token source; `clear()` is called on a 401 before the one retry
   *
   * On Node, with none of the above, the constructor also falls back to —
   * when SYNTHIGY_SUPERVISED=1 — a supervised-stdio auth.token ask (the
   * pipe beats the env var: it can refresh mid-run), then the
   * SYNTHIGY_TOKEN env var.
   * With no source at all it throws a SynthigyError whose code is
   * NO_TOKEN and whose message teaches the fix. A browser has neither
   * env vars nor a stdio parent, so it always requires an explicit source.
   * @param {string} [config.scope] - OAuth scopes
   * @param {'kebab'|'snake'|'camel'} [config.keyFormat] - Default key-case for
   *                                     response payloads. Server defaults to
   *                                     snake_case; set "kebab" for kebab-case
   *                                     (or override per-call via opts.keyFormat).
   * @param {Function} [config.fetch] - Optional fetch implementation. Defaults
   *                                    to `globalThis.fetch`. For Node services
   *                                    that need pooled HTTP connections, pass
   *                                    `undici.fetch` with a shared `Agent`:
   *
   *     import { Agent, fetch } from "undici"
   *     const agent = new Agent({ keepAliveTimeout: 30_000, connections: 50 })
   *     const client = createClient({
   *       endpoint, clientId, clientSecret,
   *       fetch: (url, init) => fetch(url, { ...init, dispatcher: agent }),
   *     })
   */
  constructor(config = {}) {
    const endpoint = config.endpoint
      ?? (typeof process !== 'undefined' ? process.env?.SYNTHIGY_ENDPOINT : undefined)
    if (!endpoint) {
      throw new SynthigyError(
        'no endpoint — pass config.endpoint, or set SYNTHIGY_ENDPOINT (run under `synthigy exec`)',
        'NO_ENDPOINT')
    }
    this._endpoint = endpoint.replace(/\/$/, '')
    this._dataUrl = `${this._endpoint}/data`
    if (config.actingSession !== undefined) {
      throw new SynthigyError('actingSession is a per-call option: the client runs as itself and a call acts as a user only when it passes { actingSession }',
        'CONFIG_ERROR')
    }
    this._defaultKeyFormat = config.keyFormat ?? null
    this._timeout = config.timeout ?? null
    this._fetch = config.fetch ?? globalThis.fetch.bind(globalThis)
    // Stored so `client.login` can authenticate the code exchange.
    this._clientId = config.clientId ?? null
    this._clientSecret = config.clientSecret ?? null
    this._loginStore = config.loginStore ?? rejectingLoginStore(SynthigyError)
    // Long-lived contexts (BFFs, Node services) want the upstream SSE pinned
    // open across user-watch churn so the plug session keyed by
    // [sub, client_id] isn't torn down between watches. Replaces the
    // earlier "dummy keepalive watch" workaround.
    this._keepAlive = config.keepAlive === true
    // A client_credentials mint naming no audience resolves to the
    // identity-only OIDC audience, which /data rejects. This SDK is the client
    // for the platform API, so PLATFORM_AUDIENCE is what it asks for — there
    // is nothing for a caller to configure, and nowhere to look the value up
    // if there were: the server does not advertise it in discovery. Minting a
    // token for some OTHER API is a per-call argument on token(), not a
    // property of the client. The env var stays only as an escape hatch.
    this._defaultAudience = config.audience
      ?? (typeof process !== 'undefined' ? process.env?.SYNTHIGY_AUDIENCE : undefined)
      ?? PLATFORM_AUDIENCE

    if (config.tokenProvider) {
      // Caller-owned source ({ getToken(audience), clear() }) — e.g. the
      // browser login. clear() on a 401 is its cue to refresh.
      this._tokenManager = config.tokenProvider
      this._getToken = () => this._tokenManager.getToken(this._defaultAudience)
    } else if (config.token !== undefined && config.token !== null) {
      // Static token mode — empty string allowed for unauth / dev servers.
      this._tokenManager = null
      this._getToken = async () => config.token
    } else if (config.clientId && config.clientSecret) {
      // Client credentials mode
      this._tokenManager = new TokenManager({
        tokenUrl: `${this._endpoint}/oauth/token`,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        scope: config.scope,
        fetch: this._fetch,
      })
      this._getToken = () => this._tokenManager.getToken(this._defaultAudience)
    } else if (typeof process !== 'undefined' && process.env?.SYNTHIGY_SUPERVISED === '1') {
      // The pipe beats the env var: exec injects the cached token AND
      // supervises; only the pipe refreshes mid-run.
      this._tokenManager = new SupervisedTokenSource()
      this._getToken = () => this._tokenManager.getToken(this._defaultAudience)
    } else if (typeof process !== 'undefined' && process.env?.SYNTHIGY_TOKEN) {
      // A snapshot, not a live source: exec/connect refresh and rewrite
      // the profile's cache on THEIR next run, not this process's.
      const envToken = process.env.SYNTHIGY_TOKEN
      this._tokenManager = null
      this._getToken = async () => envToken
    } else {
      throw _noTokenError()
    }

    // Local mirror of the session's subscription set. The server uses
    // full set-replacement semantics on /data/subscription/set, so the
    // SDK tracks intent here and re-sends the full set on each change.
    // Each entry is a record descriptor
    // {records: Set<string>, operations?: Set<string>}. Keyed by either
    // a caller-supplied `key` or a stable hash of the descriptor.
    this._dataSubs     = new Map()    // key → descriptor (records, ops)
    this._modelSubs    = new Set()    // 'deployed-model' | 'runtime-model'
    this._entitySubs   = new Set()    // entity names — entity track union
    this._entityOps    = null         // operations the entity track is narrowed to; null = all
    this._relationSubs = new Set()    // 'entity.label' strings — relation track union

    // Eagerly construct the multiplexer when keepAlive is on so its
    // constructor opens the SSE before any user watch lands.
    if (this._keepAlive) getMultiplexer(this)
  }

  /**
   * Tear the client down — close every live watch, release the keepAlive
   * hold, close the SSE. Use this when a long-lived BFF / service is
   * shutting down so the plug session is dropped cleanly server-side
   * (rather than waiting for the SSE to time out).
   */
  close() {
    if (this.__watchMux) this.__watchMux.close()
  }

  /**
   * Shared fetch transport — attaches Authorization header, retries once on 401
   * (token may have been rotated since it was cached). Throws SynthigyError on
   * UNAUTHORIZED. All other status codes are returned to the caller to handle.
   *
   * Auto-injects an X-Request-Id header (caller-supplied or freshly
   * generated). The server echoes it back as the response X-Request-Id
   * header and logs include it via request-completed events, so callers
   * can correlate client logs with server logs.
   */
  async _attempt(url, fetchOpts, applyTimeout, requestId) {
    const token = await this._getToken()
    const headers = { ...fetchOpts.headers }
    if (token) headers['Authorization'] = `Bearer ${token}`
    if (!headers['X-Request-Id'] && !headers['x-request-id']) {
      headers['X-Request-Id'] = requestId ?? _generateRequestId()
    }
    const opts = { ...fetchOpts, headers }
    if (applyTimeout && this._timeout && !opts.signal) opts.signal = AbortSignal.timeout(this._timeout)
    return this._fetch(url, opts)
  }

  async _fetchAuth(url, fetchOpts = {}, { applyTimeout = true, requestId } = {}) {
    const attempt = () => this._attempt(url, fetchOpts, applyTimeout, requestId).catch((e) => { throw _transportError(e, fetchOpts.signal) })

    let resp = await attempt()
    if (resp.status === 401 && this._tokenManager) {
      this._tokenManager.clear()
      resp = await attempt()
    }
    if (resp.status === 401) {
      const requestId = resp.headers?.get?.('x-request-id') ?? undefined
      throw new SynthigyError('Unauthorized', 'UNAUTHORIZED', undefined,
        { requestId, status: 401 })
    }
    return resp
  }

  /**
   * Shared POST transport for the /data endpoint — handles 403, 5xx, and JSON parsing.
   * Returns the parsed JSON body augmented with `_requestId` so callers
   * can thread it into any error they throw downstream from per-op
   * results (`{ok: false, error}`).
   */
  async _post(body) {
    const payload = JSON.stringify(body)
    const deadline = this._timeout ? Date.now() + this._timeout : Infinity
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._postOnce(payload, attempt > 1 && deadline !== Infinity
          ? AbortSignal.timeout(Math.max(deadline - Date.now(), 1)) : undefined)
      } catch (e) {
        if (attempt >= BUSY_ATTEMPTS || e?.code !== 'SERVER_BUSY') throw e
        const wait = this._busyDelay(e._retryAfter)
        if (Date.now() + wait >= deadline) throw e
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
  }

  /** Wait before resending a SERVER_BUSY request: Retry-After seconds (1 when absent) with ±50% jitter. */
  _busyDelay(retryAfter) {
    const s = Number.parseInt(retryAfter, 10)
    const base = Math.min(s > 0 ? s : 1, BUSY_MAX_SECONDS) * 1000
    return base / 2 + Math.random() * base
  }

  async _postOnce(payload, signal) {
    const resp = await this._fetchAuth(this._dataUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      ...(signal && { signal }),
    })
    const requestId = resp.headers?.get?.('x-request-id') ?? undefined
    if (resp.status === 403) {
      const data = await resp.json().catch(() => ({}))
      throw _errorFromServer(
        data.error ?? { message: 'Forbidden', code: 'FORBIDDEN' },
        403, requestId)
    }
    if (!resp.ok) {
      const text = await resp.text()
      let data
      try { data = JSON.parse(text) } catch { /* not JSON */ }
      if (data?.error) {
        const e = _errorFromServer(data.error, resp.status, requestId)
        if (e.code === 'SERVER_BUSY') {
          Object.defineProperty(e, '_retryAfter', { value: resp.headers?.get?.('retry-after') ?? undefined })
        }
        throw e
      }
      throw new SynthigyError(`Request failed (${resp.status})`, 'HTTP_ERROR', text,
        { requestId, status: resp.status })
    }
    const body_ = await resp.json()
    if (body_ && typeof body_ === 'object' && requestId) body_._requestId = requestId
    return body_
  }

  /**
   * Produce a `FetchFn` suitable for feeding to `@synthigy/buffer`'s
   * `connect({fetchFn})`.
   *
   * Pure transport: takes a body, attaches auth, POSTs to `/data`. Does not
   * modify the body — add `acting_sid` at the buffer level if needed.
   *
   * @returns {(body: object) => Promise<{results: Array}>} FetchFn
   *
   * @example
   * ```js
   * const buffer = await connect({
   *   fetchFn: client.fetchFn(),
   *   entities: ["user", "user-role"],
   *   actingSession: req.session.sid,
   * })
   * ```
   */
  fetchFn() {
    return (body) => this._post(body)
  }

  /**
   * Get an access token for a specific audience.
   *
   * Synthigy acts as the identity provider. Use this to get tokens
   * for external services (robotics, project management, etc.) that
   * trust Synthigy as their IdP.
   *
   * Tokens are cached per audience and auto-refreshed before expiry.
   *
   * @param {Object} [opts] - Options
   * @param {string} [opts.audience] - Target audience (omit to use the
   *                                   client's configured `audience`)
   * @returns {Promise<string>} Bearer access token
   *
   * @example
   * ```js
   * // Token for Synthigy itself (same as internal data operations)
   * const token = await client.token()
   *
   * // Token for Robotics API
   * const roboticsToken = await client.token({ audience: 'robotics' })
   *
   * // Use with any HTTP client
   * const resp = await fetch('https://robotics.example.com/api/robots', {
   *   headers: { 'Authorization': `Bearer ${roboticsToken}` },
   * })
   * ```
   */
  async token(opts) {
    if (!this._tokenManager) {
      // Static token mode — return the static token regardless of audience
      return this._getToken()
    }
    return this._tokenManager.getToken(opts?.audience ?? this._defaultAudience)
  }

  /**
   * Execute raw operations against the /data endpoint.
   *
   * @param {Array<Object>} operations - Array of operation objects
   * @param {Object} [opts] - Options
   * @param {string} [opts.actingSession] - Session id (`sid`) to act through
   * @param {'kebab'|'snake'|'camel'} [opts.keyFormat] - Response key-case override
   * @returns {Promise<Array>} Array of results
   */
  async exec(operations, opts) {
    if (!Array.isArray(operations)) return this._execKeyed(operations, opts)
    const body = { operations }
    const actingSession = opts?.actingSession
    if (actingSession) body.acting_sid = actingSession
    const keyFormat = opts?.keyFormat ?? this._defaultKeyFormat
    if (keyFormat) body.key_format = keyFormat

    const respBody = await this._post(body)
    const { results, error, _requestId: requestId } = respBody
    if (error) throw _errorFromServer(error, undefined, requestId)
    // Tag each per-op result with the request-id so downstream throw
    // sites (search, get, sync, etc.) can attach it to the SynthigyError.
    if (requestId && Array.isArray(results)) {
      for (const r of results) {
        if (r && typeof r === 'object') r._requestId = requestId
      }
    }
    return results
  }

  // Run one op-builder value and return its decoded result; throws SynthigyError on failure.
  async execOp(t, opts) {
    const [r] = await this.exec([t.operation], opts)
    const v = decodeOperationResult(r, t.unwrap)
    if (v instanceof SynthigyError) throw v
    return v
  }

  // Keyed exec: { alias: opBuilder } → { alias: result }, ONE request, key order
  // preserved (the engine runs writes in list order). A failed op decodes to a
  // SynthigyError value in its slot; `throwOnError` makes the first failure throw.
  async _execKeyed(map, opts) {
    const entries = Object.entries(map)
    for (const [k] of entries)
      if (/^(0|[1-9]\d*)$/.test(k)) throw new TypeError(`exec alias '${k}' is integer-like: JS reorders such keys ahead of the rest, so write order would not hold`)
    const results = await this.exec(entries.map(([, v]) => v.operation ?? v), opts)
    const out = {}
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]
      const decoded = v && typeof v === 'object' && 'unwrap' in v
        ? decodeOperationResult(results?.[i], v.unwrap)
        : results?.[i]
      if (opts?.throwOnError && decoded instanceof SynthigyError) throw decoded
      out[k] = decoded
    }
    return out
  }

  // --------------------------------------------------------------------------
  // Read operations
  // --------------------------------------------------------------------------

  /**
   * Search for multiple entities.
   *
   * @param {string} entity - Entity name (e.g., 'user', 'iam/user')
   * @param {Object} args - Query arguments (field conditions plus _and, _or, _not, _limit, _offset, _order_by, _distinct)
   * @param {Object} selection - Attributes and relations to return
   * @returns {Promise<Array>} Array of entity records
   *
   * @example
   * ```js
   * const users = await client.search('User', {
   *   active: eq(true),
   *   _limit: 10
   * }, {
   *   name: null,
   *   email: null,
   *   roles: rel({ name: null })
   * })
   * ```
   */
  async search(entity, args, selection, opts) {
    const [result] = await this.exec([
      { op: 'search', entity, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data ?? []
  }

  /**
   * Run an XSQL query — selection-DSL string with optional `?name:type[]`
   * placeholders. The wire envelope carries the XSQL source in
   * `selections` and a typed `params` map; the server compiles XSQL to
   * the wire AST and binds placeholder values via JDBC.
   *
   * `op` defaults to `"search"`. Pass `{ op: "get" }` for unique-key
   * identity reads; the XSQL `xid = ?xid:string` form lifts cleanly.
   * Other read-shape ops (`slice`, `purge`, `claim`) work too.
   *
   * @param {string} xsql - XSQL source string
   * @param {Object} [params] - `{name: value}` map for `?name:type[]` refs
   * @param {Object} [opts] - Options
   * @param {'search'|'get'|'slice'|'purge'|'claim'} [opts.op='search'] - Document
   *        verb for bare-body sources (and the unwrap: `get` → one record)
   * @param {string} [opts.actingSession] - Session id (`sid`) to act through
   * @param {'kebab'|'snake'|'camel'} [opts.keyFormat] - Response key case
   * @returns {Promise<Array>} Query result rows
   *
   * @example
   * ```js
   * const users = await client.query(`
   *   user (active = ?a:boolean, _limit ?n:int)
   *
   *   name
   *   email
   *   -roles
   *     name
   * `, { a: true, n: 50 })
   * ```
   *
   * @example
   * ```js
   * // get by unique key
   * const user = await client.query(`
   *   user (xid = ?xid:string)
   *     name
   *     active
   * `, { xid }, { op: 'get' })
   * ```
   */
  async query(xsql, params, opts) {
    // STRICT wire: XSQL travels only as the `xsql` DOCUMENT op — the
    // document carries verb/entity/selections/args. Bare rooted bodies get
    // a synthetic `@<op> _q` header client-side.
    const verb = opts?.op ?? 'search'
    const op = { op: 'xsql', xsql: xsqlDocument(xsql, verb) }
    if (params !== undefined) op.params = params
    const [result] = await this.exec([op], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    // `get` returns a single record or null, `slice` a relation → boolean map; everything else an array.
    return (verb === 'get') ? result.data : (verb === 'slice') ? (result.data ?? {}) : (result.data ?? [])
  }

  /**
   * Get a single entity by ID or filter.
   *
   * @param {string} entity - Entity name
   * @param {Object} args - Query arguments (must match exactly one record)
   * @param {Object} selection - Attributes and relations to return
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object|null>} Entity record or null
   */
  async get(entity, args, selection, opts) {
    // get takes flat unique constraint values — NO implicit _eq normalization
    const [result] = await this.exec([
      { op: 'get', entity, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Execute a SQL template with ERD-aware placeholders. Auto-generates
   * FROM and JOINs from {entity.field} / {entity->rel.field} references;
   * supports junction, self-FK (tree) and field-ref relation traversal.
   *
   * @param {string} template - SQL with {entity.field} and {entity->rel} placeholders
   * @param {Array} [params] - Query parameters for ? placeholders
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Array>} Query results
   *
   * @example
   * ```js
   * const report = await client.sqlTemplate(
   *   'SELECT {user.name}, COUNT({user->roles}._eid) as role_count FROM {user} WHERE {user.active} = ? GROUP BY {user.name}',
   *   [true]
   * )
   * ```
   */
  async sqlTemplate(template, params, opts) {
    const op = { op: 'sql-template', template, params: params || [] }
    const [result] = await this.exec([op], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data ?? []
  }

  /**
   * Search for entities matching `args`, walk `on` UP to their ancestors,
   * then compose the flat result into a forest (one tree per independent root).
   *
   * The `on` relation must be included in `selection` so the composer can
   * link children to parents: `{ name: null, parent: { xid: null } }`
   *
   * @param {string} entity - Entity name
   * @param {string} on - Name of the tree (self-FK) relation to walk
   * @param {Object} args - Filter conditions
   * @param {Object} selection - Attributes/relations to return (include `on` relation)
   * @param {Object} [opts] - Options
   * @param {boolean} [opts.raw] - Return flat array instead of composing into a forest
   * @param {string} [opts.childrenKey='_children'] - Key for nested children
   * @param {string} [opts.actingSession] - User to act as
   * @returns {Promise<Array>} Forest of composed trees (or flat array if raw: true)
   */
  async searchTree(entity, on, args, selection, opts) {
    const [result] = await this.exec([
      { op: 'search-tree', entity, on, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    const flat = result.data ?? []
    if (opts?.raw) return flat
    return composeForest(flat, { on, childrenKey: opts?.childrenKey ?? '_children' })
  }

  /**
   * Return the root + all descendants reachable via the tree relation `on`,
   * composed into a single nested tree.
   *
   * The `on` relation must be included in `selection` so the composer can
   * link children to parents: `{ name: null, parent: { xid: null } }`
   *
   * @param {string} entity - Entity name
   * @param {string} root - Root entity id (xid/euuid)
   * @param {string} on - Name of the tree (self-FK) relation to walk
   * @param {Object} selection - Attributes/relations to return (include `on` relation)
   * @param {Object} [opts] - Options
   * @param {boolean} [opts.raw] - Return flat array instead of composing into a tree
   * @param {string} [opts.childrenKey='_children'] - Key for nested children
   * @param {string} [opts.actingSession] - User to act as
   * @returns {Promise<Object|null>} Composed tree rooted at `root`, or null if not found (or flat array if raw: true)
   */
  async getTree(entity, root, on, selection, opts) {
    const [result] = await this.exec([
      { op: 'get-tree', entity, root, on, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    const flat = result.data ?? []
    if (opts?.raw) return flat
    return composeTree(flat, { on, rootId: root, childrenKey: opts?.childrenKey ?? '_children' })
  }

  // --------------------------------------------------------------------------
  // Write operations
  // --------------------------------------------------------------------------

  /**
   * Sync (upsert) an entity. Replaces the full state including relations.
   *
   * Writes are silent by default — the server answers `{ count }`. Pass
   * `returning: true` for the written records, or mint ids up front with
   * `newXid()`, which is the cheap way to know what you wrote.
   *
   * @param {string} entity - Entity name
   * @param {Object} data - Entity data
   * @param {Object} [opts] - Options ({ actingSession, returning })
   * @returns {Promise<Object>} `{ count }`, or the synced entity when returning
   */
  async sync(entity, data, opts) {
    const [result] = await this.exec(
      [{ op: 'sync', entity, data, returning: opts?.returning === true }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Stack (additive upsert) an entity. Adds relations without removing existing.
   * Same `returning` contract as sync.
   *
   * @param {string} entity - Entity name
   * @param {Object} data - Entity data
   * @param {Object} [opts] - Options ({ actingSession, returning })
   * @returns {Promise<Object>} `{ count }`, or the stacked entity when returning
   */
  async stack(entity, data, opts) {
    const [result] = await this.exec(
      [{ op: 'stack', entity, data, returning: opts?.returning === true }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Slice (remove) specific relations from an entity.
   *
   * @param {string} entity - Entity name
   * @param {Object} args - Filter to identify the entity (e.g. { xid: '...' })
   * @param {Object} [selection] - Which relations to slice (omit = all)
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Record<string, boolean>>} Map of relation-name → success
   */
  async slice(entity, args, selection, opts) {
    const [result] = await this.exec([
      { op: 'slice', entity, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Soft delete an entity.
   *
   * @param {string} entity - Entity name
   * @param {Object} data - Entity identifier
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<boolean>} true on success
   */
  async delete(entity, data, opts) {
    const [result] = await this.exec([{ op: 'delete', entity, data }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Hard delete (purge) entities matching arguments.
   *
   * @param {string} entity - Entity name
   * @param {Object} args - Filter for records to purge
   * @param {Object} [selection] - Fields to return for each purged record
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object>} Purged records
   */
  async purge(entity, args, selection, opts) {
    const [result] = await this.exec([
      { op: 'purge', entity, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Lock up to `args._limit` free records matching `args` to the caller and return them.
   *
   * @param {string} entity - Entity name (needs a Lock attribute)
   * @param {Object} args - Filter; `_limit` is required
   * @param {Object} [selection] - Fields to return for each claimed record
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object[]>} Claimed records
   */
  async claim(entity, args, selection, opts) {
    const [result] = await this.exec([
      { op: 'claim', entity, args, selections: normalizeSelection(selection) },
    ], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Extend the lease on records the caller holds; a record missing from the result is no longer held.
   *
   * @param {string} entity - Entity name
   * @param {string[]} xids - Records to keep
   * @param {Object} [selection] - Fields to return (default xid)
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object[]>} Records still held
   */
  async renew(entity, xids, selection, opts) {
    if (!xids?.length) return []
    return this.claim(entity, { xid: { _in: xids }, _limit: xids.length }, selection ?? ['xid'], opts)
  }

  /**
   * Clear the caller's locks on records named by a list of xids or a unique-key map.
   *
   * @param {string} entity - Entity name
   * @param {string[]|Object} data - xids, or a unique-key map
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<number>} Records released
   */
  async release(entity, data, opts) {
    const [result] = await this.exec([{ op: 'release', entity, data }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  // --------------------------------------------------------------------------
  // Subscriptions — records-only set-replace contract (POST /data/subscription/set)
  //
  // The wire is records-only: every data item carries
  // a `records: [xid, ...]` set. Record events fan out when record-xid is
  // in the set; relation events fan out when either endpoint of a link
  // is in the set (server rotates the wire so `data[0]` is always the
  // subscribed perspective). No entity field. No firehose.
  //
  // Internal: the watch multiplexer is the only caller; it posts the union
  // of every watch, so nothing else writes this client's subscription set.
  // --------------------------------------------------------------------------

  /**
   * Compose the wire `subscriptions` array from local state.
   * @private
   */
  _buildSubscriptionsBody() {
    const items = []
    for (const descriptor of this._dataSubs.values()) {
      const item = { type: 'data', records: [...descriptor.records].sort() }
      if (descriptor.sid) item.acting_sid = descriptor.sid
      if (descriptor.operations) item.operations = [...descriptor.operations].sort()
      items.push(item)
    }
    if (this._entitySubs.size) {
      const item = { type: 'entity', entities: [...this._entitySubs].sort() }
      if (this._entityOps) item.operations = [...this._entityOps].sort()
      items.push(item)
    }
    if (this._relationSubs.size) {
      items.push({ type: 'relation', relations: [...this._relationSubs].sort() })
    }
    for (const t of this._modelSubs) items.push({ type: t })
    return { subscriptions: items }
  }

  /**
   * POST the current local subscription state to the server.
   * @private
   */
  async _flushSubscriptions(opts) {
    const body = this._buildSubscriptionsBody()
    if (opts?.stream) body.stream = opts.stream
    if (typeof process !== 'undefined' && process.env?.SDK_DEBUG) {
      const summary = (body.subscriptions ?? []).map((s) => ({
        type: s.type,
        records: s.records?.length,
        operations: s.operations,
        entities: s.entities,
        relations: s.relations,
      }))
      console.log('[sdk-sub] POST /data/subscription/set', summary)
    }
    const resp = await this._fetchAuth(`${this._endpoint}/data/subscription/set`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw _errorOr(data.error, resp.status, 'Subscription set failed')
    }
    return resp.json()
  }

  /**
   * Subscribe to data change notifications for a set of record xids.
   * Adds the descriptor to the local subscription set and POSTs the
   * full set to the server.
   *
   * The descriptor can be:
   *   - an array of xids (shorthand): `client.subscribe(['xid-a', 'xid-b'])`
   *   - an object: `{ records: ['xid-a'], operations: ['update'] }`
   *
   * Pass `opts.key` to give the subscription a stable handle for later
   * `unsubscribe(key)`. Without an explicit key, the descriptor's
   * stable hash is used — re-subscribing with the same records+operations
   * is idempotent.
   *
   * Legacy entity-firehose form (`client.subscribe('User')`) is rejected
   * at the SDK with a clear migration error — the wire supports only
   * the records-only form.
   *
   * @param {string[]|{records: string[], operations?: string[]}} descriptor
   * @param {Object} [opts]
   * @param {string} [opts.key] - Stable handle for unsubscribe
   * @returns {Promise<{ok:boolean}>}
   */
  async _subscribe(descriptor, opts) {
    const normalized = _normalizeDescriptor(descriptor)
    const key = opts?.key ?? _descriptorKey(normalized)
    this._dataSubs.set(key, normalized)
    return this._flushSubscriptions()
  }

  /**
   * Unsubscribe from data change notifications. `handle` is either the
   * key passed at subscribe-time or a descriptor equal-by-hash to the
   * original (e.g. the same array of xids).
   *
   * @param {string|string[]|{records: string[], operations?: string[]}} handle
   * @returns {Promise<{ok:boolean}>}
   */
  async _unsubscribe(handle) {
    let key
    if (typeof handle === 'string' && !Array.isArray(handle)) {
      // String handle — treat as the key first; if no match, the caller
      // may have passed a single xid (degenerate case) — try that too.
      if (this._dataSubs.has(handle)) {
        key = handle
      } else {
        const fallback = _descriptorKey({ records: new Set([handle]) })
        if (this._dataSubs.has(fallback)) key = fallback
      }
    } else {
      const normalized = _normalizeDescriptor(handle)
      key = _descriptorKey(normalized)
    }
    if (key == null || !this._dataSubs.delete(key)) return { ok: true }
    return this._flushSubscriptions()
  }

  /**
   * Subscribe to model deploy notifications. Two variants:
   *   - runtime-model (default): augmented IAM-projected model, what the
   *     data console renders against.
   *   - deployed-model: raw deployed model (modeler).
   *
   * @param {Object} [opts]
   * @param {boolean} [opts.raw=false] - Subscribe to raw deployed-model
   *        instead of runtime-model.
   * @returns {Promise<{ok:boolean}>}
   */
  async _subscribeModel(opts) {
    const t = opts?.raw ? 'deployed-model' : 'runtime-model'
    this._modelSubs.add(t)
    return this._flushSubscriptions()
  }

  /**
   * Replace the entire subscription set in one call — full-set semantics
   * matching the wire contract. Each `data` item must carry a
   * non-empty `records` array of xid strings. Existing local state is
   * replaced.
   *
   * Items optionally carry a `key` field — used as the local-mirror
   * handle for subsequent `unsubscribe(key)` calls. Without one, a
   * stable hash of the descriptor is used.
   *
   * @param {Array<Object>} items - Subscription items
   * @returns {Promise<{ok:boolean}>}
   *
   * @example
   * ```js
   * await client.setSubscriptions([
   *   { type: 'data', records: ['u-abc', 'u-def'], operations: ['update'] },
   *   { type: 'data', records: ['r-1'] },
   *   { type: 'runtime-model' },
   * ])
   * ```
   */
  async _setSubscriptions(items, opts) {
    this._dataSubs.clear()
    this._modelSubs.clear()
    this._entitySubs.clear()
    this._entityOps = null
    this._relationSubs.clear()
    for (const item of items) {
      const t = item.type ?? 'data'
      if (t === 'data') {
        const normalized = _normalizeDescriptor({
          records: item.records,
          ...(item.acting_sid ? { acting_sid: item.acting_sid } : {}),
          ...(item.operations !== undefined ? { operations: item.operations } : {}),
        })
        const key = item.key ?? _descriptorKey(normalized)
        this._dataSubs.set(key, normalized)
      } else if (t === 'entity') {
        if (!Array.isArray(item.entities)) {
          throw new SynthigyError(`entity subscription requires entities array`, 'INVALID_SUBSCRIPTION')
        }
        for (const e of item.entities) this._entitySubs.add(e)
        if (item.operations) this._entityOps = item.operations
      } else if (t === 'relation') {
        if (!Array.isArray(item.relations)) {
          throw new SynthigyError(`relation subscription requires relations array`, 'INVALID_SUBSCRIPTION')
        }
        for (const r of item.relations) this._relationSubs.add(r)
      } else if (t === 'deployed-model' || t === 'runtime-model') {
        this._modelSubs.add(t)
      } else {
        throw new SynthigyError(`Unsupported subscription type: ${t}`, 'UNSUPPORTED_TYPE')
      }
    }
    return this._flushSubscriptions(opts)
  }

  /**
   * Clear all subscriptions for this session.
   *
   * @returns {Promise<{ok:boolean}>}
   */
  async _clearSubscriptions() {
    this._dataSubs.clear()
    this._modelSubs.clear()
    this._entitySubs.clear()
    this._entityOps = null
    this._relationSubs.clear()
    return this._flushSubscriptions()
  }

  /**
   * Get current subscription status from the server.
   *
   * @returns {Promise<{ subscriptions: Array<Object> }>}
   */
  async subscriptions() {
    const stream = this.__watchMux?._streamId
    const resp = await this._fetchAuth(`${this._endpoint}/data/subscription/status${stream ? `?stream=${encodeURIComponent(stream)}` : ''}`)
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw _errorOr(data.error, resp.status, 'Subscription status failed')
    }
    return resp.json()
  }

  // --------------------------------------------------------------------------
  // watch() — live data primitive (multiplexed, schema-resolved)
  //
  // One SSE per client; many `watch()` calls fuse onto the same connection
  // and the same consolidated `setSubscriptions` POST. Each Watch yields a
  // typed, attribute-name-keyed event stream. See watch.js for the design.
  // --------------------------------------------------------------------------

  /**
   * Open a live subscription on a set of records (and/or relations).
   *
   * @param {{records?: string[], relations?: string[],
   *          ops?: Array<'insert'|'update'|'delete'|'link'|'unlink'>}} interest
   * @param {{backpressure?: 'coalesce'|'lossless',
   *          bufferSize?: number,
   *          signal?: AbortSignal}} [opts]
   * @returns {Watch}
   */
  watch(interest, opts) {
    return _watch(this, interest, opts)
  }

  /**
   * Open a separate stream of schema-deploy events.
   * @returns {SchemaWatch}
   */
  watchSchema() {
    return _watchSchema(this)
  }

  /**
   * Live result-set for a query. Builds on `watch()`:
   *   - snapshots via search
   *   - watches the result xids + entity's relations
   *   - on any event, coalesced re-run + diff against last result
   *   - emits {query/added, query/changed, query/removed}
   *
   * `watchQuery.xsql(xsql, params, { entity, ... })` — XSQL variant.
   *
   * @returns {QueryWatch}
   */
  get watchQuery() {
    if (!this._watchQueryFn) {
      const self = this
      const fn = (entity, args, selection, opts) =>
        _watchQuery(self, entity, args, selection, opts)
      fn.xsql = (xsql, params, opts) =>
        _watchQuery.xsql(self, xsql, params, opts)
      this._watchQueryFn = fn
    }
    return this._watchQueryFn
  }

  /**
   * Live raw-SQL result. Composes `sqlTemplate()` snapshot with
   * `watch()` subscription on the named entities' relation xids.
   *
   * Required: `opts.entities` — list of entity names the SQL reads
   * from. The SDK subscribes to those entities' relation xids so the
   * SQL re-runs when records of those entities are linked/unlinked.
   * For per-row updates on existing rows to trigger refresh, also
   * pass `opts.records: [...]` explicitly.
   *
   * @example
   * ```js
   * const w = client.watchSqlTemplate(
   *   "SELECT count(*) AS n FROM {user_rating}", {},
   *   { entities: ['user_rating'] })
   * await w.ready()
   * w.first.n             // → 100981
   * for await (const ev of w.events) {
   *   if (ev.type === 'result/changed') console.log(ev.after[0].n)
   * }
   * ```
   *
   * @param {string} template - SQL with ?name:type placeholders
   * @param {Object|Array} [params] - named or positional params
   * @param {Object} [opts]
   * @param {string[]} opts.entities - entity names the SQL reads from (REQUIRED)
   * @param {string[]} [opts.records] - extra record xids to watch (for update refresh)
   * @param {Object} [opts.searchOpts] - forwarded to sqlTemplate (actingSession, etc.)
   * @returns {SqlTemplateWatch}
   */
  watchSqlTemplate(template, params, opts) {
    return _watchSqlTemplate(this, template, params, opts)
  }

  // --------------------------------------------------------------------------
  // Schema introspection
  // --------------------------------------------------------------------------

  /**
   * Fetch the IAM-filtered model schema via `GET /schema`.
   *
   * @param {string[]} [entities] - Optional kebab-case entity names to include. Omit for full schema.
   * @returns {Promise<Object>} `{ 'id-key', entities }` — entity name → `{ name, attributes, relations, constraints }`
   *
   * @example
   * ```js
   * const schema = await client.schema()
   * // schema['id-key'] → 'xid'
   * // schema.entities['user'].attributes → { name: 'string', active: 'boolean' }
   * // schema.entities['user'].relations['roles'] → { to: 'user-role', cardinality: 'many' }
   *
   * const partial = await client.schema(['user', 'user-role'])
   * ```
   */
  async schema(entities) {
    const url = new URL(`${this._endpoint}/schema`)
    if (entities?.length) url.searchParams.set('entities', entities.join(','))
    const resp = await this._fetchAuth(url.toString())
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw _errorOr(data.error, resp.status, 'Schema request failed')
    }
    return resp.json()
  }

  /**
   * Lint an XSQL source string against the IAM-projected schema.
   *
   * Returns an array of diagnostics. Each diagnostic carries
   * `severity` (`"error"` typically), `message`, byte-offset `from`/`to`
   * and 1-based `start`/`end` `{line, col}` for editor integration.
   *
   * `opts.entity` (kebab-case entity name) enables schema-aware checks
   * — unknown attributes, type mismatches, etc. When omitted, only
   * syntax-level and parameter-ref diagnostics are reported.
   *
   * @param {string} source - XSQL source
   * @param {Object} [opts]
   * @param {string} [opts.entity] - Root entity (kebab-case)
   * @param {'search'|'get'|'slice'|'purge'|'claim'} [opts.op='search']
   * @returns {Promise<Array<{severity: string, message: string, from: number, to: number, start: {line: number, col: number}, end: {line: number, col: number}}>>}
   *
   * @example
   * ```js
   * const diags = await client.lint(`user (active = ?a:bool)\n  name\n`,
   *                                 { entity: 'user' })
   * if (diags.length) console.error(diags)
   * ```
   */
  async lint(source, opts) {
    const body = { source }
    if (opts?.entity) body.entity = opts.entity
    if (opts?.op) body.op = opts.op
    const resp = await this._fetchAuth(`${this._endpoint}/lint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw _errorOr(data.error, resp.status, `Lint request failed (${resp.status})`)
    }
    const json = await resp.json()
    return json.diagnostics ?? []
  }

  /**
   * Compile an XSQL source to the wire operation the engine would execute,
   * via `POST /compile` — nothing runs. The compiler is the authority on
   * the wire format, so this is how you take programmatic control of a
   * query instead of hand-writing the JSON: edit the returned map and send
   * it through `batch()`.
   *
   * `params` bind exactly as they do on `query()`, so what comes back IS
   * what the engine receives.
   *
   * @param {string} source - XSQL source (bare body or full `@verb` document)
   * @param {Object} [opts]
   * @param {Object} [opts.params] - `?name:type` bindings
   * @param {'search'|'get'|'slice'|'purge'|'claim'} [opts.op='search'] - verb for a bare body
   * @returns {Promise<Object>} the wire op `{op, entity, args, selections}`
   *
   * @example
   * ```js
   * const op = await client.compile('movie (limit ?n:int=5)\n  title\n',
   *                                 { params: { n: 2 } })
   * op.args._limit = 10
   * const [rows] = await client.batch([op])
   * ```
   */
  async compile(source, opts) {
    const op = { op: 'xsql', xsql: xsqlDocument(source, opts?.op ?? 'search') }
    if (opts?.params) op.params = opts.params
    const resp = await this._fetchAuth(`${this._endpoint}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations: [op] }),
    })
    const json = await resp.json().catch(() => ({}))
    if (!resp.ok) {
      throw _errorOr(json.error, resp.status, `Compile request failed (${resp.status})`)
    }
    const [result] = json.results ?? []
    if (!result?.ok) {
      throw _errorOr(result?.error, undefined, 'Compile failed', 'XSQL_PARSE_ERROR')
    }
    return result.operation
  }

  /**
   * Mint a one-time account-claim link via `POST /oauth/onboard`.
   * Confidential client whose principal administers the account — RBAC
   * update on User plus the row inside its owner-group write scope, which
   * the shipped User Provisioner role grants — else `PROVISION_FORBIDDEN`.
   * This client's own client_credentials identity IS that principal, so no
   * separate credential is needed here.
   *
   * `xid` addresses an EXISTING account — onboarding no longer creates
   * accounts; create it first via `sync('iam/user', ...)` (with person_info,
   * roles, groups in one tree), then mint a ticket for it. A blank xid fails
   * with `XID_REQUIRED`; one that doesn't resolve fails with
   * `USER_NOT_FOUND`. `opts.reset` soft-recycles the account first (strips
   * its federated identities, nulls its password, revokes its live
   * sessions/tokens — leaves `active` untouched) before minting.
   * `opts.methods` restricts which claim methods the page offers (e.g.
   * `['password']`); omitted allows every active federation provider plus
   * password.
   *
   * @param {string} xid
   * @param {Object} [opts]
   * @param {boolean} [opts.reset]
   * @param {string[]} [opts.methods]
   * @param {number} [opts.ttlSeconds]
   * @param {string} [opts.returnUrl] Where a successful DIRECT (browser) claim
   *   redirects instead of Synthigy's generic status page. Must match one of
   *   THIS client's registered redirections (or be a loopback URI).
   * @returns {Promise<{onboard_url: string, expires_at: number, user: {xid: string}}>}
   *
   * @example
   * ```js
   * const { xid } = await client.sync('iam/user', { name: 'alice@example.com', active: false })
   * const { onboard_url } = await client.onboard(xid, { methods: ['password'] })
   * // email onboard_url to alice yourself — the SDK doesn't send it
   * ```
   */
  async onboard(xid, opts) {
    const body = { xid }
    if (opts?.reset !== undefined) body.reset = opts.reset
    if (opts?.methods) body.methods = opts.methods
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds
    if (opts?.returnUrl !== undefined) body.return_url = opts.returnUrl
    const resp = await this._fetchAuth(`${this._endpoint}/oauth/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      throw await onboardError(resp)
    }
    return resp.json()
  }

  /**
   * Redeem an onboarding ticket without a browser via
   * `POST /oauth/onboard/complete` — the indirect face of the SAME ticket
   * `onboard()` mints. Must be called by the SAME client that minted the
   * ticket; any other client's bearer is rejected with `CLAIM_INVALID`, and
   * the client must still administer the account (`PROVISION_FORBIDDEN`).
   *
   * The caller runs its own out-of-band proofing (email link, SMS OTP, push
   * approval, KYC, a phone call — Synthigy never learns which) and, once
   * satisfied, redeems the ticket itself instead of bouncing the user's
   * browser through `/oauth/claim`. This never sets a credential —
   * credentials are subject-only. The account activates with none; give it
   * one via the claim page (password or a federated identity) or a later
   * ticket.
   *
   * @param {string} ticket
   * @returns {Promise<{user: {xid: string}, active: boolean}>}
   */
  async onboardComplete(ticket) {
    const resp = await this._fetchAuth(`${this._endpoint}/oauth/onboard/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    if (!resp.ok) {
      throw await onboardError(resp)
    }
    return resp.json()
  }

  /**
   * Fetch the raw deployed ERD model — the modeler-authored shape,
   * without system attrs (xid/euuid/audit) or reference-as-relation
   * expansion. This is what the modeler/canvas reads. Most SDK
   * consumers want `runtimeModel()` instead.
   *
   * Requires `dataset:load` scope.
   *
   * Server returns this as a transit-encoded JSON string.
   *
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object|string>} Full ERD model
   */
  async deployedModel(opts) {
    const [result] = await this.exec([{ op: 'deployed-model' }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Who a call runs as, after `actingSession`: xid, name, active, superuser, roles,
   * groups, and `client` ({ id, may_act }) — may_act means it may act through sessions.
   *
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object>}
   */
  async whoami(opts) {
    const [result] = await this.exec([{ op: 'whoami' }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Deploy a dataset version from a modeler export. Pass the export file's
   * contents verbatim — the server decodes it. Requires `dataset:deploy`.
   *
   * @param {string} exportContents - Contents of a `<Dataset>@<version>.json` export
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<{deployed: boolean, version: string, dataset: string}>}
   */
  async deploy(exportContents, opts) {
    const [result] = await this.exec([{ op: 'deploy', data: exportContents }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  /**
   * Destroy a dataset: every version, every table, every row. Requires
   * `dataset:delete`. Idempotent — a dataset that is already gone is not an error.
   *
   * @param {string} datasetXid - The dataset xid (`deploy()` returns it)
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<boolean>}
   */
  async destroy(datasetXid, opts) {
    const [result] = await this.exec([{ op: 'delete', entity: 'dataset', data: { xid: datasetXid } }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return true
  }

  /**
   * Fetch the runtime ERD model — the deployed model augmented with:
   *   - `xid` / `euuid` identity attrs on every entity
   *   - audit attrs (created-on / modified-on / created-by / modified-by)
   *     based on each entity's audit configuration
   *   - reference-typed attrs surfaced as first-class relations
   *
   * This is what the data console reads, and what the SDK's watch
   * resolver uses to map attr-xid → name for plug events. Use
   * this rather than `deployedModel()` if you want to see what the
   * running system actually emits (including audit timestamps).
   *
   * Requires `dataset:load` scope.
   *
   * Server returns this as a transit-encoded JSON string.
   *
   * @param {Object} [opts] - Options ({ actingSession })
   * @returns {Promise<Object|string>} Runtime ERD model
   */
  async runtimeModel(opts) {
    const [result] = await this.exec([{ op: 'runtime-model' }], opts)
    if (!result.ok) throw _errorFromServer(result.error, undefined, result._requestId)
    return result.data
  }

  // --------------------------------------------------------------------------
  // History — temporal query surface (POST /history)
  //
  // Five ops over the audit plug: get-at, events, diff, timeline,
  // since. Endpoint returns 404 when no audit provider is loaded in
  // the deployment.
  // --------------------------------------------------------------------------

  /** @private */
  async _historyPost(op, opts) {
    const resp = await this._fetchAuth(`${this._endpoint}/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, opts }),
    })
    if (resp.status === 404) {
      throw new SynthigyError(
        'History endpoint unavailable — no audit provider configured on the server',
        'HISTORY_UNAVAILABLE'
      )
    }
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw _errorOr(data.error, resp.status, `History op '${op}' failed (${resp.status})`)
    }
    const body = await resp.json()
    return body.result
  }

  /** @private */
  async _filesFetch(path, fetchOpts = {}, { bytes = false, actingSession } = {}) {
    if (actingSession) fetchOpts = { ...fetchOpts, headers: { ...fetchOpts.headers, 'X-Acting-Session': actingSession } }
    const kf = this._defaultKeyFormat
    const cased = kf && kf !== 'snake' ? `${path.includes('?') ? '&' : '?'}key_format=${kf}` : ''
    const resp = await this._fetchAuth(`${this._endpoint}/files${path}${cased}`, fetchOpts, { applyTimeout: !bytes })
    if (resp.ok || resp.status === 304) return resp
    const requestId = resp.headers?.get?.('x-request-id') ?? undefined
    if (resp.status === 416) {
      throw new SynthigyError('Range not satisfiable', 'RANGE_NOT_SATISFIABLE', undefined,
        { requestId, status: 416 })
    }
    const text = await resp.text().catch(() => '')
    let data
    try { data = JSON.parse(text) } catch { /* not JSON */ }
    if (data?.error?.code === 'NOT_FOUND' || (resp.status === 404 && !data?.error)) {
      throw new SynthigyError('Files are not available on this server — is the files module running?',
        'FILES_UNAVAILABLE', undefined, { requestId, status: resp.status })
    }
    if (data?.error) throw _errorFromServer(data.error, resp.status, requestId)
    throw new SynthigyError(`Files request failed (${resp.status})`, 'HTTP_ERROR', text,
      { requestId, status: resp.status })
  }

  // Bytes live behind /files, their rows behind /data: `files` speaks both.
  get files() {
    if (!this._files) {
      const self = this
      const body = (data, contentType) => {
        const type = contentType
          ?? (typeof Blob !== 'undefined' && data instanceof Blob && data.type ? data.type : undefined)
          ?? (typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream')
        if (/^application\/x-www-form-urlencoded/i.test(type)) {
          throw new SynthigyError('a form-encoded body is parsed as a form, not stored — send the bytes with their own type',
            'UNSUPPORTED_MEDIA_TYPE')
        }
        const streaming = (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream)
          || (data && typeof data[Symbol.asyncIterator] === 'function' && !(typeof Blob !== 'undefined' && data instanceof Blob))
        return {
          headers: { 'Content-Type': type },
          body: data,
          ...(streaming && { duplex: 'half' }),
        }
      }
      const isPath = (x) => typeof x === 'string' && x.startsWith('/')
      const xidOf = (x) => (typeof x === 'string' ? x : x?.xid)
      const isFolder = (x) => (isPath(x) && x.endsWith('/'))
        || (x !== null && typeof x === 'object' && typeof x.path === 'string' && x.path.endsWith('/'))
      const folderRef = (x) => (typeof x === 'string' ? x : (x?.path ?? x?.xid))
      const query = (params) => {
        const q = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
        }
        const s = q.toString()
        return s ? `?${s}` : ''
      }
      const encodePath = (p) => p.split('/').map((part) => encodeURIComponent(part)
        .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')
      const fileAt = (ref, tail = '') => (isPath(ref) ? `${tail}${query({ path: ref })}` : `/${encodeURIComponent(xidOf(ref))}${tail}`)
      const folderAt = (ref, tail = '') => {
        const r = folderRef(ref)
        return isPath(r) ? `/folders${tail}${query({ path: r })}` : `/folders/${encodeURIComponent(r)}${tail}`
      }
      const json = async (path, method, payload, opts = {}) => {
        const resp = await self._filesFetch(path, {
          method,
          ...(payload !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
        }, { actingSession: opts.actingSession })
        return resp.status === 204 ? undefined : resp.json()
      }
      const read = async (resp, as) => {
        switch (as) {
          case 'response': return resp
          case 'stream': return resp.body
          case 'arrayBuffer': return resp.arrayBuffer()
          case 'text': return resp.text()
          case 'json': return resp.json()
          default: return resp.blob()
        }
      }
      const xidAt = async (ref, opts = {}) => {
        if (!isPath(ref)) return xidOf(ref)
        const file = await self.files.info(ref, { actingSession: opts.actingSession })
        if (!file) throw new SynthigyError(`No such file: ${ref}`, 'FILE_NOT_FOUND', undefined, { status: 404 })
        return file.xid
      }
      const grantees = (who = {}) => ({ users: (who.users ?? []).map(xidOf), groups: (who.groups ?? []).map(xidOf) })
      this._files = {
        /**
         * Store bytes. A path ('/a/b/name', the folder must exist) creates the
         * file or replaces it; an xid or the file replaces that file;
         * `{ name }` makes a new file in no folder.
         */
        async put(target, data, opts = {}) {
          const { headers, ...rest } = body(data, opts.contentType)
          const expected = typeof opts.ifMatch === 'string' ? opts.ifMatch : opts.ifMatch?.hash
          let method = 'PUT'
          let path
          if (isPath(target)) path = query({ path: target })
          else if (xidOf(target)) path = `/${encodeURIComponent(xidOf(target))}`
          else if (target?.name) { method = 'POST'; path = query({ name: target.name }) }
          else throw new SynthigyError('put takes a path, an xid or file, or { name } for a file in no folder', 'INVALID_PATH')
          const resp = await self._filesFetch(path, {
            method, signal: opts.signal, ...rest,
            headers: { ...headers, ...(expected && { 'If-Match': `"${expected}"` }) },
          }, { bytes: true, actingSession: opts.actingSession })
          return resp.json()
        },

        /**
         * The bytes of a file; `as` picks the shape (default blob), `range:
         * [start, end]` (inclusive) reads part of it, `version` a kept one.
         */
        async download(ref, opts = {}) {
          const headers = {}
          if (opts.range) {
            const [start, end] = Array.isArray(opts.range) ? opts.range : [opts.range.start, opts.range.end]
            headers.Range = `bytes=${start ?? ''}-${end ?? ''}`
          }
          if (opts.ifNoneMatch) headers['If-None-Match'] = `"${opts.ifNoneMatch}"`
          const path = opts.version === undefined
            ? fileAt(ref)
            : `/${encodeURIComponent(await xidAt(ref, opts))}/versions/${encodeURIComponent(opts.version?.id ?? opts.version)}`
          const resp = await self._filesFetch(path, { method: 'GET', headers, signal: opts.signal }, { bytes: true, actingSession: opts.actingSession })
          if (resp.status === 304) return null
          return read(resp, opts.as)
        },

        /**
         * One zip of `files` and of everything inside `folders` (xids, paths
         * or the objects), read as you and streamed by the server; what you
         * cannot read is listed in its `_skipped.txt`. `as` as in download.
         */
        async zip({ files = [], folders = [] } = {}, opts = {}) {
          const fileRef = (x) => (typeof x === 'string' ? x : (x?.xid ?? x?.path))
          const resp = await self._filesFetch('/zip', {
            method: 'POST',
            signal: opts.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: files.map(fileRef), folders: folders.map(folderRef) }),
          }, { bytes: true, actingSession: opts.actingSession })
          return read(resp, opts.as)
        },

        /** The file, or null when it is not there or you cannot see it. */
        async info(ref, opts = {}) {
          try {
            return await (await self._filesFetch(fileAt(ref, '/info'), { method: 'GET' }, { actingSession: opts.actingSession })).json()
          } catch (err) {
            if (err instanceof SynthigyError && (err.code === 'FILE_NOT_FOUND' || err.code === 'FOLDER_NOT_FOUND')) return null
            throw err
          }
        },

        /**
         * A folder's files and subfolders. `null`: the files in no folder;
         * nothing: every file you can see, newest first (with `q`, a search).
         */
        async list(folder, opts = {}) {
          const page = { q: opts.q, limit: opts.limit, offset: opts.offset }
          const as = { actingSession: opts.actingSession }
          const files = async (params) => (await (await self._filesFetch(query(params), { method: 'GET' }, as)).json()).files
          if (folder === undefined) return { files: await files(page), folders: [] }
          if (folder === null) return { files: await files({ ...page, folderless: 'true' }), folders: [] }
          const ref = folderRef(folder)
          const [found, folders] = await Promise.all([
            files({ ...page, folder: ref }),
            self._filesFetch(`/folders${query({ parent: ref })}`, { method: 'GET' }, as).then((r) => r.json()).then((b) => b.folders),
          ])
          const words = (opts.q ?? '').trim().split(/\s+/).filter(Boolean)
          const holds = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*'), 'i')
          return { files: found, folders: words.length ? folders.filter((f) => holds.test(f.name)) : folders }
        },

        /**
         * Folders and files whose paths hold the words of `q` in order,
         * shortest path first; `folder` keeps it below that folder.
         */
        async search(q, opts = {}) {
          const params = { q, folder: opts.folder === undefined ? undefined : folderRef(opts.folder), limit: opts.limit, offset: opts.offset }
          return (await self._filesFetch(`/search${query(params)}`, { method: 'GET', signal: opts.signal }, { actingSession: opts.actingSession })).json()
        },

        /** Delete a file, or an empty folder (a path ending in / or the folder itself). */
        async delete(ref, opts = {}) {
          await self._filesFetch(isFolder(ref) ? folderAt(ref) : fileAt(ref), { method: 'DELETE' }, { actingSession: opts.actingSession })
        },

        /**
         * Where a file loads from, without a request: /files/<xid>, or
         * /files/path/... for a path. `inline` opens it in the browser
         * instead of downloading it.
         */
        url(ref, opts = {}) {
          let u
          if (isPath(ref)) {
            if (ref.endsWith('/')) throw new SynthigyError('url takes a file, not a folder', 'INVALID_PATH')
            u = `${self._endpoint}/files/path${encodePath(ref)}`
          } else {
            u = `${self._endpoint}/files/${encodeURIComponent(xidOf(ref))}`
          }
          return opts.inline ? `${u}?disposition=inline` : u
        },

        /**
         * Rename or move. A file goes to `to` ('/a/new.png'), or into a folder
         * when `to` ends in / (the name stays); a folder's `to` is its new path.
         */
        async move(from, to, opts = {}) {
          if (!isPath(to)) throw new SynthigyError('move takes the new path, for example /site/brand/logo.png', 'INVALID_PATH')
          if (isFolder(from)) {
            const parts = to.split('/').filter(Boolean)
            const name = parts.pop()
            if (!name) throw new SynthigyError('a folder moves to a path like /archive/2026/', 'INVALID_PATH')
            return json(folderAt(from), 'PATCH', { name, parent: parts.length ? `/${parts.join('/')}/` : '/' }, opts)
          }
          const cut = to.lastIndexOf('/')
          return json(fileAt(from), 'PATCH',
            to.endsWith('/') ? { folder: to } : { folder: to.slice(0, cut + 1), name: to.slice(cut + 1) }, opts)
        },

        /** The folder at `path`, made with every missing folder above it; `settings` sets its public, cache and canLink. */
        async folder(path, settings, opts = {}) {
          const { canLink, ...rest } = settings ?? {}
          return json(`/folders${query({ path })}`, 'PUT', canLink === undefined ? rest : { ...rest, can_link: canLink }, opts)
        },

        /** Give users and groups (xids or records) an access on a folder; writers of the folder may. */
        async share(folder, access, to, opts = {}) {
          await json(folderAt(folder, '/share'), 'POST', { access, ...grantees(to) }, opts)
        },

        /** Take an access on a folder away from users and groups. */
        async unshare(folder, access, from, opts = {}) {
          await json(folderAt(folder, '/unshare'), 'POST', { access, ...grantees(from) }, opts)
        },

        /** Who holds read, write and delete on a folder. */
        async access(folder, opts = {}) {
          return (await self._filesFetch(folderAt(folder, '/access'), { method: 'GET' }, { actingSession: opts.actingSession })).json()
        },

        /** The kept versions (the last ten), newest first. */
        async versions(ref, opts = {}) {
          return (await (await self._filesFetch(`/${encodeURIComponent(await xidAt(ref, opts))}/versions`, { method: 'GET' }, { actingSession: opts.actingSession })).json()).versions
        },

        /** Make a kept version current again; the bytes are not copied. */
        async restore(ref, version, opts = {}) {
          const id = version?.id ?? version
          return (await self._filesFetch(`/${encodeURIComponent(await xidAt(ref, opts))}/versions/${encodeURIComponent(id)}/restore`,
            { method: 'POST' }, { actingSession: opts.actingSession })).json()
        },

        /**
         * A link that downloads the file without signing in, in folders where
         * links are on: `expires` seconds (default 3600, at most 7 days),
         * `maxDownloads`, `inline`. Its `url` is shown only now.
         */
        async link(ref, opts = {}) {
          return json(`/${encodeURIComponent(await xidAt(ref, opts))}/links`, 'POST', {
            ...(opts.expires !== undefined && { expires: opts.expires }),
            ...(opts.maxDownloads !== undefined && { max_downloads: opts.maxDownloads }),
            ...(opts.inline !== undefined && { inline: opts.inline }),
          }, opts)
        },

        /** The file's live links you can see: your own, or all of them for File Admin. */
        async links(ref, opts = {}) {
          return (await json(`/${encodeURIComponent(await xidAt(ref, opts))}/links`, 'GET', undefined, opts)).links
        },

        /** End a link (the link or its xid) at once, on every engine. */
        async unlink(link, opts = {}) {
          await json(`/links/${encodeURIComponent(typeof link === 'string' ? link : link.xid)}`, 'DELETE', undefined, opts)
        },

        /** Browser: download with your token and get a blob: URL for <img> or <iframe>; call revoke when done. */
        async objectUrl(ref, opts = {}) {
          const blob = await self.files.download(ref, { as: 'blob', signal: opts.signal, actingSession: opts.actingSession })
          const url = URL.createObjectURL(blob)
          return { url, revoke: () => URL.revokeObjectURL(url) }
        },

        /**
         * Server: answer a browser's request with the file. Range, If-None-Match
         * and If-Range go through, and the answer keeps status, type, length,
         * ETag and name; a refusal comes back as the engine's own answer.
         */
        async serve(ref, request, opts = {}) {
          const headers = {}
          for (const k of ['range', 'if-none-match', 'if-range']) {
            const v = typeof request?.headers?.get === 'function' ? request.headers.get(k) : request?.headers?.[k]
            if (v) headers[k] = v
          }
          if (opts.actingSession) headers['X-Acting-Session'] = opts.actingSession
          const path = fileAt(ref)
          const url = `${self._endpoint}/files${path}${opts.inline ? `${path.includes('?') ? '&' : '?'}disposition=inline` : ''}`
          const resp = await self._fetchAuth(url, { method: request?.method === 'HEAD' ? 'HEAD' : 'GET', headers },
            { applyTimeout: false })
          const out = new Headers()
          for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag',
            'content-disposition', 'cache-control', 'x-content-type-options', 'content-security-policy']) {
            const v = resp.headers.get(k)
            if (v) out.set(k, v)
          }
          return new Response(resp.body, { status: resp.status, headers: out })
        },
      }
    }
    return this._files
  }

  get login() {
    if (!this._login) this._login = createLoginApi(this, { SynthigyError })
    return this._login
  }

  // Defined as a regular property so the .d.ts namespace `client.history.foo`
  // shape works at edit time.
  get history() {
    if (!this._history) {
      const self = this
      this._history = {
        /**
         * State of a record at timestamp T as an attribute map.
         */
        async getAt(recordXid, at, opts) {
          return self._historyPost('get-at', {
            'record-xid': recordXid,
            at,
            ...(opts?.tenant !== undefined && { tenant: opts.tenant }),
            ...(opts?.includeDeleted !== undefined && {
              'include-deleted?': opts.includeDeleted,
            }),
          })
        },

        /**
         * Events for a record (or any record) over a time range.
         *
         * The server requires an upper time bound; when `between` is omitted
         * we default it to `[null, now]` so `events()` means "recent events up
         * to now" (the server still defaults the lower bound to now − 30d).
         */
        async events(opts) {
          return self._historyPost('events', {
            ...(opts?.recordXid !== undefined && { 'record-xid': opts.recordXid }),
            between: opts?.between ?? [null, new Date().toISOString()],
            ...(opts?.tenant !== undefined && { tenant: opts.tenant }),
            ...(opts?.limit !== undefined && { limit: opts.limit }),
            ...(opts?.track !== undefined && { track: opts.track }),
          })
        },

        /**
         * Diff a record's state between two timestamps.
         */
        async diff(recordXid, fromTs, toTs, opts) {
          return self._historyPost('diff', {
            'record-xid': recordXid,
            'from-ts': fromTs,
            'to-ts': toTs,
            ...(opts?.tenant !== undefined && { tenant: opts.tenant }),
          })
        },

        /**
         * Events grouped by :request, :actor, or :scope.
         *
         * Defaults the upper time bound to "now" when `between` is omitted
         * (same contract as `events`).
         */
        async timeline(opts) {
          return self._historyPost('timeline', {
            between: opts?.between ?? [null, new Date().toISOString()],
            ...(opts?.groupBy !== undefined && { 'group-by': opts.groupBy }),
            ...(opts?.tenant !== undefined && { tenant: opts.tenant }),
            ...(opts?.limit !== undefined && { limit: opts.limit }),
          })
        },

        /**
         * Events strictly after the cursor timestamp or the seq, oldest-first; page by passing the last row's seq.
         */
        async since(opts) {
          return self._historyPost('since', {
            ...(opts?.cursor !== undefined && { cursor: opts.cursor }),
            ...(opts?.seq !== undefined && { seq: opts.seq }),
            ...(opts?.tenant !== undefined && { tenant: opts.tenant }),
            ...(opts?.limit !== undefined && { limit: opts.limit }),
            ...(opts?.track !== undefined && { track: opts.track }),
          })
        },
      }
    }
    return this._history
  }

  // --------------------------------------------------------------------------
  // Subscriptions — SSE listener
  // --------------------------------------------------------------------------

  /**
   * One SSE session against `/data/events`. Yields parsed event frames
   * as `{ _sseEvent, _sseId, ...payload }` — the payload is the SSE
   * `data:` line parsed as JSON, plus metadata fields with `_sse`
   * prefix so they can't collide with payload keys. Caller handles
   * reconnect (listen() runs an infinite reconnect loop around this;
   * the watch multiplexer re-sends its subscription set on each new
   * stream id).
   * @private
   */
  async *_sseSession(opts) {
    const signal = opts?.signal
    const headers = { Accept: 'text/event-stream' }
    if (opts?.lastEventId) headers['Last-Event-ID'] = opts.lastEventId

    const stream = opts?.stream
    const resp = await this._fetchAuth(
      `${this._endpoint}/data/events${stream ? `?stream=${encodeURIComponent(stream)}` : ''}`,
      { headers, signal },
      { applyTimeout: false }
    )
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      let data
      try { data = JSON.parse(text) } catch { /* not JSON */ }
      if (data?.error) throw _errorFromServer(data.error, resp.status)
      throw new SynthigyError(`SSE connect failed (${resp.status})`, 'HTTP_ERROR', text)
    }
    if (!resp.body) throw new SynthigyError('SSE response has no body', 'HTTP_ERROR')

    // Headers received = server has created the event stream session.
    // Emit a synthetic 'open' sentinel so callers can POST /subscription/set
    // here (and only here) — POSTing before this point races the
    // server's stream creation and silently drops subscriptions.
    yield { _sseEvent: 'open', stream }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let eventType = 'message'
    let dataLines = []
    let eventId = null

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop()

        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim())
          } else if (line.startsWith('id:')) {
            eventId = line.slice(3).trim()
          } else if (line === '') {
            if (dataLines.length > 0) {
              try {
                const payload = JSON.parse(dataLines.join('\n'))
                // Underscore-prefixed metadata so it can't collide with
                // payload keys (the Option-B channel envelope has its
                // own `type` field).
                yield { _sseEvent: eventType, _sseId: eventId, ...payload }
              } catch { /* ignore malformed frames */ }
            }
            eventType = 'message'
            dataLines = []
            eventId = null
          }
        }
      }
    } finally {
      // `reader.cancel()` returns a promise that REJECTS when the stream was
      // aborted (the common teardown path). `try/catch` only traps a sync
      // throw, so the rejected promise would dangle as an unhandled rejection.
      // Attach a no-op `.catch` to swallow it — an aborted SSE is a clean stop.
      try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
    }
  }

  /**
   * Open an SSE connection to `/data/events` and yield change notifications.
   *
   * Events are notification-only (no data payload). Fetch the updated records
   * via `exec`/`search`/`get` after receiving a notification.
   *
   * Yields objects: `{ type: 'change'|'delete', entity, relations?, xids? }`,
   * plus `{ type: 'sse/open', stream }` when a connection opens and
   * `{ type: 'sse/close', stream }` when it ends (before any reconnect).
   *
   * The async generator runs until the connection drops or the caller breaks.
   * It yields only what the client's subscription set selects; declare that
   * interest with `watch()`, which also re-sends the set after a reconnect.
   * Most callers want `client.watch(...).events` instead of this raw stream.
   *
   * @param {Object} [opts]
   * @param {AbortSignal} [opts.signal] - Cancel the listener
   * @yields {{ type: string, entity: string, relations?: string[], xids?: string[] }}
   *
   * @example
   * ```js
   * const w = client.watch({ entities: ['User'] })
   * for await (const event of w.events) {
   *   const users = await client.search('User', {}, { name: null })
   *   render(users)
   * }
   * ```
   */
  async *listen(opts) {
    const signal = opts?.signal
    let delay = 1000
    let lastEventId = null

    while (!signal?.aborted) {
      const stream = _generateStreamId()
      let opened = false
      let failed = false
      try {
        for await (const event of this._sseSession({ signal, lastEventId, stream })) {
          if (event._sseId) lastEventId = event._sseId
          delay = 1000
          // Surface the synthetic 'open' sentinel as `{ type: 'sse/open' }`
          // so the multiplexer can POST /subscription/set only after the
          // server has created the event stream (otherwise the POST races
          // stream creation and the subscription is silently lost).
          if (event._sseEvent === 'open') {
            opened = true
            yield { type: 'sse/open', stream: event.stream }
            continue
          }
          // Strip internal SSE metadata before handing the payload to
          // callers. listen() exposes the channel-shaped event verbatim
          // — for Option B that means the full delta envelope.
          const { _sseEvent, _sseId, ...payload } = event
          if (payload.type === undefined && _sseEvent && _sseEvent !== 'message') payload.type = _sseEvent
          yield payload
        }
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') return
        if (e?.code === 'UNAUTHORIZED' || e?.code === 'FORBIDDEN' || e?.status === 403) throw e
        failed = true
      }
      if (opened && !signal?.aborted) yield { type: 'sse/close', stream }
      if (failed) {
        await new Promise(r => setTimeout(r, delay))
        delay = Math.min(delay * 2, 30000)
      }
    }
  }
}

// ============================================================================
// Client-minted identity
// ============================================================================

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/**
 * A fresh 22-char Base58 xid — client-minted identity for sync/stack, the
 * same derivation the server uses (UUID bytes → base58, left-padded with '1').
 *
 * Mint one before a write to know a record's id up front, or to make a retried
 * write idempotent — the server accepts a caller-supplied id as-is, and the
 * alternative (`returning: true`) costs the full echo on every write.
 *
 * @returns {string} 22-character Base58 xid
 */
export function newXid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  // UUIDv4 bit layout, so the value round-trips the server's uuid->nanoid.
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  // Schoolbook base-256 → base-58, the same conversion Bitcoin-style base58
  // libraries use.
  const digits = [0]
  for (const b of bytes) {
    let carry = b
    for (let i = 0; i < digits.length; i++) {
      const x = digits[i] * 256 + carry
      digits[i] = x % 58
      carry = Math.floor(x / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  const s = digits.reverse().map(d => BASE58[d]).join('')
  return '1'.repeat(Math.max(0, 22 - s.length)) + s
}

// ============================================================================
// Operation builders — for use with exec()
// ============================================================================

export const op = {
  search:      (entity, args, selection) => ({ op: 'search',      entity, args, selections: normalizeSelection(selection) }),
  get:         (entity, args, selection) => ({ op: 'get',         entity, args, selections: normalizeSelection(selection) }),
  sync:        (entity, data, returning) => ({ op: 'sync',        entity, data, returning: returning === true }),
  stack:       (entity, data, returning) => ({ op: 'stack',       entity, data, returning: returning === true }),
  slice:       (entity, args, selection) => ({ op: 'slice',       entity, args, selections: normalizeSelection(selection) }),
  delete:      (entity, data)            => ({ op: 'delete',      entity, data }),
  purge:       (entity, args, selection) => ({ op: 'purge',       entity, args, selections: normalizeSelection(selection) }),
  claim:       (entity, args, selection) => ({ op: 'claim',       entity, args, selections: normalizeSelection(selection) }),
  release:     (entity, data)            => ({ op: 'release',     entity, data }),
  searchTree:  (entity, on, args, sel)   => ({ op: 'search-tree', entity, on, args, selections: normalizeSelection(sel) }),
  getTree:     (entity, root, on, sel)   => ({ op: 'get-tree',    entity, root, on, selections: normalizeSelection(sel) }),
  sqlTemplate: (template, params)        => ({ op: 'sql-template', template, params: params || [] }),
  query:       (xsql, params, verb = 'search') => ({ op: 'xsql', xsql: xsqlDocument(xsql, verb), ...(params !== undefined && { params }) }),
  deployedModel: () => ({ op: 'deployed-model' }),
  runtimeModel: () => ({ op: 'runtime-model' }),
  whoami:       ()                       => ({ op: 'whoami' }),
  deploy:       (exportContents)         => ({ op: 'deploy', data: exportContents }),
  destroy:      (datasetXid)             => ({ op: 'delete', entity: 'dataset', data: { xid: datasetXid } }),
}

// A generated op as a value: the wire operation plus how its result slot decodes.
export function typedOp(operation, unwrap = 'raw') {
  return { operation, unwrap }
}

// Decode one /data result slot — a failed op decodes to a SynthigyError value;
// `get` yields a record or null, `slice` a relation→boolean map, list-shaped verbs
// rows, `raw` the data as-is.
export function decodeOperationResult(r, unwrap = 'raw') {
  if (!r?.ok) {
    const e = r?.error ?? {}
    return _errorFromServer({ ...e, message: e.message || 'operation failed', code: e.code || 'OPERATION_FAILED' }, undefined, r?._requestId)
  }
  if (unwrap === 'get') return r.data ?? null
  if (unwrap === 'slice') return r.data ?? {}
  if (unwrap === 'raw') return r.data
  return r.data ?? []
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create a Synthigy client.
 *
 * @param {Object} config
 * @param {string} [config.endpoint] - Synthigy base URL (default $SYNTHIGY_ENDPOINT)
 * @param {string} [config.clientId] - OAuth client ID
 * @param {string} [config.clientSecret] - OAuth client secret
 * @param {string} [config.token] - Static bearer token (alternative to client credentials)
 * @param {string} [config.scope] - OAuth scopes
 * @returns {SynthigyClient}
 *
 * @example
 * ```js
 * // Client credentials (service-to-service)
 * const client = createClient({
 *   endpoint: 'https://synthigy.example.com',
 *   clientId: 'my-service',
 *   clientSecret: process.env.SYNTHIGY_CLIENT_SECRET,
 * })
 *
 * // Per-request user context
 * const users = await client.search('iam/user', {}, { name: null },
 *   { actingSession: req.session.sid })
 *
 * // Static token (testing, scripts)
 * const client = createClient({
 *   endpoint: 'https://synthigy.example.com',
 *   token: 'my-access-token'
 * })
 * ```
 */
export function createClient(config = {}) {
  return new SynthigyClient(config)
}

// ---------------------------------------------------------------------------
// Single-client layer — the JS analog of the Go SDK's global.go and the
// Clojure SDK's process-wide `*client*` dynvar.
//
// THE INVARIANT: one process, one client, one backend. A service connects to
// Synthigy as exactly ONE OAuth client — identity is multiplexed per-call with
// `opts.actingSession`, never a second `connect`. `connect` installs a module-wide
// default and the bare verbs below (search, sync, watch, …) operate on it, so
// callers never thread a client.
//
// The escape hatch is `createClient` itself: construct a client and call its
// methods directly (tests, a rare second endpoint) — the analog of Clojure's
// `binding *client*`.
// ---------------------------------------------------------------------------

let _defaultClient = null

/**
 * Create a client from `config` and install it as the module-wide default —
 * the server-restart idiom: any PREVIOUS default is destroyed first (its live
 * watches close, its SSE session drops) before the new one replaces it. Call
 * once at startup; call again to reconnect.
 * @param {Object} config - same shape as {@link createClient}
 * @returns {SynthigyClient} the installed client (for introspection)
 */
export function connect(config = {}) {
  const prev = _defaultClient
  _defaultClient = new SynthigyClient(config)
  if (prev) prev.close() // destroy the old one, server-restart style
  return _defaultClient
}

/**
 * Destroy the current default client — closing every live watch and dropping
 * the SSE session — and uninstall it. No-op when not connected. `connect`
 * calls this on the previous client automatically.
 */
export function disconnect() {
  const prev = _defaultClient
  _defaultClient = null
  if (prev) prev.close()
}

/**
 * The module-wide client installed by `connect`, or null when not connected.
 * The bare verbs already operate on it; this is for introspection or handing
 * the client to code that needs an explicit instance.
 * @returns {SynthigyClient|null}
 */
export function getClient() {
  return _defaultClient
}

/** Resolve the default client or throw — using the SDK before `connect`. */
function _dflt() {
  if (!_defaultClient) {
    throw new SynthigyError('not connected — call connect() first', 'NOT_CONNECTED')
  }
  return _defaultClient
}

// CRUD + XSQL
export const search      = (...a) => _dflt().search(...a)
export const get         = (...a) => _dflt().get(...a)
export const sync        = (...a) => _dflt().sync(...a)
export const stack       = (...a) => _dflt().stack(...a)
export const slice       = (...a) => _dflt().slice(...a)
export const purge       = (...a) => _dflt().purge(...a)
export const claim       = (...a) => _dflt().claim(...a)
export const renew       = (...a) => _dflt().renew(...a)
export const release     = (...a) => _dflt().release(...a)
export const sqlTemplate = (...a) => _dflt().sqlTemplate(...a)
export const query       = (...a) => _dflt().query(...a)
export const searchTree  = (...a) => _dflt().searchTree(...a)
export const getTree     = (...a) => _dflt().getTree(...a)
export const exec        = (...a) => _dflt().exec(...a)
// `delete` is a reserved word — no top-level binding of that name is legal, so
// it's exported under the `delete` key via aliasing. Reach it with a namespace
// import (`synthigy.delete(...)`) or `import { delete as del }`.
const _delete = (...a) => _dflt().delete(...a)
export { _delete as delete }

// Schema / introspection
export const schema        = (...a) => _dflt().schema(...a)
export const lint          = (...a) => _dflt().lint(...a)
export const compile       = (...a) => _dflt().compile(...a)
export const onboard       = (...a) => _dflt().onboard(...a)
export const onboardComplete = (...a) => _dflt().onboardComplete(...a)
export const deploy        = (...a) => _dflt().deploy(...a)
export const destroy       = (...a) => _dflt().destroy(...a)
export const deployedModel = (...a) => _dflt().deployedModel(...a)
export const whoami        = (...a) => _dflt().whoami(...a)
export const runtimeModel  = (...a) => _dflt().runtimeModel(...a)
export const token         = (...a) => _dflt().token(...a)
export const history       = () => _dflt().history
export const files         = () => _dflt().files
export const login         = () => _dflt().login

// Streaming + live watches
export const listen           = (...a) => _dflt().listen(...a)
export const watch            = (...a) => _dflt().watch(...a)
export const watchSchema      = (...a) => _dflt().watchSchema(...a)
export const watchQuery       = (...a) => _dflt().watchQuery(...a)
export const watchSqlTemplate = (...a) => _dflt().watchSqlTemplate(...a)

// Subscriptions
export const subscriptions      = (...a) => _dflt().subscriptions(...a)
