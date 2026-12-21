import { SynthigyError, errorFromServer, errorOr, transportError } from './errors.js'
import { newRequestId } from './ids.js'
import { op, typedOp, decodeOperationResult } from './ops.js'
import { xsqlDocument } from './selection.js'
import { composeTree, composeForest } from './tree.js'
import { PLATFORM_AUDIENCE, TokenManager, SupervisedTokenSource, noTokenError } from './tokens.js'
import { listen, sleep } from './sse.js'
import { setSubscriptions } from './subscriptions.js'
import { createFilesApi } from './files.js'
import { createHistoryApi } from './history.js'
import { createLoginApi, rejectingLoginStore } from './login.js'
import { watch, watchSchema, getMultiplexer } from './watch.js'
import { watchQuery, watchSqlTemplate } from './watch-query.js'

/** Times a SERVER_BUSY request is sent in total; it never ran, so resending is safe. */
const BUSY_ATTEMPTS = 3

/** Cap on a Retry-After before jitter, so a proxy's long value can't park a call. */
const BUSY_MAX_SECONDS = 10

const env = (name) => (typeof process !== 'undefined' ? process.env?.[name] : undefined)

/** A client of one Synthigy endpoint; a call acts as a user only when it passes `{ actingSession }`. */
export class SynthigyClient {
  constructor(config = {}) {
    const endpoint = config.endpoint ?? env('SYNTHIGY_ENDPOINT')
    if (!endpoint) {
      throw new SynthigyError(
        'no endpoint — pass config.endpoint, or set SYNTHIGY_ENDPOINT (run under `synthigy exec`)',
        'NO_ENDPOINT')
    }
    if (config.actingSession !== undefined) {
      throw new SynthigyError('actingSession is a per-call option: the client runs as itself and a call acts as a user only when it passes { actingSession }',
        'CONFIG_ERROR')
    }
    this._endpoint = endpoint.replace(/\/$/, '')
    this._dataUrl = `${this._endpoint}/data`
    this._defaultKeyFormat = config.keyFormat ?? null
    this._timeout = config.timeout ?? null
    this._fetch = config.fetch ?? globalThis.fetch.bind(globalThis)
    this._clientId = config.clientId ?? null
    this._clientSecret = config.clientSecret ?? null
    this._loginStore = config.loginStore ?? rejectingLoginStore()
    this._keepAlive = config.keepAlive === true
    this._defaultAudience = config.audience ?? env('SYNTHIGY_AUDIENCE') ?? PLATFORM_AUDIENCE

    const envToken = env('SYNTHIGY_TOKEN')
    if (config.tokenProvider) {
      this._tokenManager = config.tokenProvider
    } else if (config.token !== undefined && config.token !== null) {
      this._tokenManager = null
      this._getToken = async () => config.token
    } else if (config.clientId && config.clientSecret) {
      this._tokenManager = new TokenManager({
        tokenUrl: `${this._endpoint}/oauth/token`,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        scope: config.scope,
        fetch: this._fetch,
      })
    } else if (env('SYNTHIGY_SUPERVISED') === '1') {
      this._tokenManager = new SupervisedTokenSource()
    } else if (envToken) {
      this._tokenManager = null
      this._getToken = async () => envToken
    } else {
      throw noTokenError()
    }
    if (this._tokenManager) this._getToken = () => this._tokenManager.getToken(this._defaultAudience)

    if (this._keepAlive) getMultiplexer(this)
  }

  /** Close every live watch and the event stream. */
  close() {
    if (this.__watchMux) this.__watchMux.close()
  }

  // ---------------------------------------------------------------- transport

  async _attempt(url, fetchOpts, applyTimeout, requestId) {
    const token = await this._getToken()
    const headers = { ...fetchOpts.headers }
    if (token) headers['Authorization'] = `Bearer ${token}`
    if (!headers['X-Request-Id'] && !headers['x-request-id']) headers['X-Request-Id'] = requestId ?? newRequestId()
    const opts = { ...fetchOpts, headers }
    if (applyTimeout && this._timeout && !opts.signal) opts.signal = AbortSignal.timeout(this._timeout)
    return this._fetch(url, opts)
  }

  /** An authorized fetch: one retry with a fresh token on 401, a second 401 throws UNAUTHORIZED. */
  async _fetchAuth(url, fetchOpts = {}, { applyTimeout = true, requestId } = {}) {
    const attempt = () => this._attempt(url, fetchOpts, applyTimeout, requestId).catch((e) => { throw transportError(e, fetchOpts.signal) })
    let resp = await attempt()
    if (resp.status === 401 && this._tokenManager) {
      this._tokenManager.clear()
      // a streamed body was consumed by the first send: never replay it, the caller resends
      if (fetchOpts.duplex !== 'half') resp = await attempt()
    }
    if (resp.status === 401) {
      throw new SynthigyError('Unauthorized', 'UNAUTHORIZED', undefined,
        { requestId: resp.headers?.get?.('x-request-id') ?? undefined, status: 401 })
    }
    return resp
  }

  /** POST /data, resending a SERVER_BUSY refusal within the client timeout. */
  async _post(body, callerSignal) {
    const payload = JSON.stringify(body)
    const deadline = this._timeout ? Date.now() + this._timeout : Infinity
    for (let attempt = 1; ; attempt++) {
      callerSignal?.throwIfAborted()
      const timeout = deadline === Infinity ? undefined : AbortSignal.timeout(Math.max(deadline - Date.now(), 1))
      const signals = [callerSignal, timeout].filter(Boolean)
      try {
        // old Safari lacks AbortSignal.any: the caller's signal then wins over the timeout
        const signal = signals.length > 1 ? (AbortSignal.any?.(signals) ?? callerSignal) : signals[0]
        return await this._postOnce(payload, signal)
      } catch (e) {
        if (attempt >= BUSY_ATTEMPTS || e?.code !== 'SERVER_BUSY') throw e
        const wait = this._busyDelay(e._retryAfter)
        if (Date.now() + wait >= deadline) throw e
        await sleep(wait, callerSignal)
      }
    }
  }

  /** Retry-After seconds (1 when absent) with ±50% jitter. */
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
      throw errorFromServer(data.error ?? { message: 'Forbidden', code: 'FORBIDDEN' }, 403, requestId)
    }
    if (!resp.ok) {
      const text = await resp.text()
      let data
      try { data = JSON.parse(text) } catch { /* not JSON */ }
      if (data?.error) {
        const e = errorFromServer(data.error, resp.status, requestId)
        if (e.code === 'SERVER_BUSY') {
          Object.defineProperty(e, '_retryAfter', { value: resp.headers?.get?.('retry-after') ?? undefined })
        }
        throw e
      }
      throw new SynthigyError(`Request failed (${resp.status})`, 'HTTP_ERROR', text, { requestId, status: resp.status })
    }
    const body = await resp.json()
    if (body && typeof body === 'object' && requestId) body._requestId = requestId
    return body
  }

  async _json(path, body, message) {
    const resp = await this._fetchAuth(`${this._endpoint}${path}`, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw errorOr(data.error, resp.status, typeof message === 'function' ? message(resp.status) : message)
    }
    return resp.json()
  }

  /** The /data transport as a `(body) => Promise<{results}>`, for `@synthigy/buffer`. */
  fetchFn() {
    return (body) => this._post(body)
  }

  /** A bearer token for `audience` (default: the platform API). */
  async token(opts) {
    if (!this._tokenManager) return this._getToken()
    return this._tokenManager.getToken(opts?.audience ?? this._defaultAudience)
  }

  // ---------------------------------------------------------------- /data

  /** Run wire operations in one request: an array gives result slots, a `{ alias: op }` map gives decoded results by alias. */
  async exec(operations, opts) {
    if (!Array.isArray(operations)) return this._execKeyed(operations, opts)
    const body = { operations }
    if (opts?.actingSession) body.acting_sid = opts.actingSession
    const keyFormat = opts?.keyFormat ?? this._defaultKeyFormat
    if (keyFormat) body.key_format = keyFormat
    const { results, error, _requestId: requestId } = await this._post(body, opts?.signal)
    if (error) throw errorFromServer(error, undefined, requestId)
    if (requestId && Array.isArray(results)) {
      for (const r of results) if (r && typeof r === 'object') r._requestId = requestId
    }
    return results
  }

  /** Run one typed op and return its decoded result; a failed op throws. */
  async execOp(t, opts) {
    const [r] = await this.exec([t.operation], opts)
    const v = decodeOperationResult(r, t.unwrap)
    if (v instanceof SynthigyError) throw v
    return v
  }

  async _execKeyed(map, opts) {
    const entries = Object.entries(map)
    for (const [k] of entries)
      if (/^(0|[1-9]\d*)$/.test(k)) throw new TypeError(`exec alias '${k}' is integer-like: JS reorders such keys ahead of the rest, so write order would not hold`)
    const results = await this.exec(entries.map(([, v]) => v.operation ?? v), opts)
    const out = {}
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]
      const decoded = v && typeof v === 'object' && 'unwrap' in v ? decodeOperationResult(results?.[i], v.unwrap) : results?.[i]
      if (opts?.throwOnError && decoded instanceof SynthigyError) throw decoded
      out[k] = decoded
    }
    return out
  }

  search(entity, args, selection, opts) { return this.execOp(typedOp(op.search(entity, args, selection), 'search'), opts) }
  get(entity, args, selection, opts) { return this.execOp(typedOp(op.get(entity, args, selection), 'get'), opts) }
  sqlTemplate(template, params, opts) { return this.execOp(typedOp(op.sqlTemplate(template, params), 'search'), opts) }
  sync(entity, data, opts) { return this.execOp(typedOp(op.sync(entity, data, opts?.returning)), opts) }
  stack(entity, data, opts) { return this.execOp(typedOp(op.stack(entity, data, opts?.returning)), opts) }
  slice(entity, args, selection, opts) { return this.execOp(typedOp(op.slice(entity, args, selection)), opts) }
  delete(entity, data, opts) { return this.execOp(typedOp(op.delete(entity, data)), opts) }
  purge(entity, args, selection, opts) { return this.execOp(typedOp(op.purge(entity, args, selection)), opts) }
  claim(entity, args, selection, opts) { return this.execOp(typedOp(op.claim(entity, args, selection)), opts) }
  release(entity, data, opts) { return this.execOp(typedOp(op.release(entity, data)), opts) }
  deployedModel(opts) { return this.execOp(typedOp(op.deployedModel()), opts) }
  runtimeModel(opts) { return this.execOp(typedOp(op.runtimeModel()), opts) }
  whoami(opts) { return this.execOp(typedOp(op.whoami()), opts) }
  deploy(exportContents, opts) { return this.execOp(typedOp(op.deploy(exportContents)), opts) }

  /** Run an XSQL read; `opts.op` names the verb of a bare body (default `search`). */
  query(xsql, params, opts) {
    const verb = opts?.op ?? 'search'
    return this.execOp(typedOp(op.query(xsql, params, verb), verb === 'get' || verb === 'slice' ? verb : 'search'), opts)
  }

  /** Extend the lease on held records; one missing from the result is no longer held. */
  async renew(entity, xids, selection, opts) {
    if (!xids?.length) return []
    return this.claim(entity, { xid: { _in: xids }, _limit: xids.length }, selection ?? ['xid'], opts)
  }

  /** Destroy a dataset with every version, table and row; a dataset already gone is not an error. */
  async destroy(datasetXid, opts) {
    await this.execOp(typedOp(op.destroy(datasetXid)), opts)
    return true
  }

  /** Records matching `args` with their ancestors along `on`, as a forest (flat with `raw`). */
  async searchTree(entity, on, args, selection, opts) {
    const flat = await this.execOp(typedOp(op.searchTree(entity, on, args, selection), 'search'), opts)
    return opts?.raw ? flat : composeForest(flat, { on, childrenKey: opts?.childrenKey ?? '_children' })
  }

  /** `root` and its descendants along `on`, as one tree (flat with `raw`). */
  async getTree(entity, root, on, selection, opts) {
    const flat = await this.execOp(typedOp(op.getTree(entity, root, on, selection), 'search'), opts)
    return opts?.raw ? flat : composeTree(flat, { on, rootId: root, childrenKey: opts?.childrenKey ?? '_children' })
  }

  // ---------------------------------------------------------------- schema, xsql, onboarding

  /** The IAM-filtered model (GET /schema), optionally only `entities`. */
  schema(entities) {
    return this._json(`/schema${entities?.length ? `?entities=${encodeURIComponent(entities.join(','))}` : ''}`, undefined, 'Schema request failed')
  }

  /** Diagnostics for an XSQL source; `opts.entity` adds schema-aware checks. */
  async lint(source, opts) {
    const body = { source }
    if (opts?.entity) body.entity = opts.entity
    if (opts?.op) body.op = opts.op
    return (await this._json('/lint', body, (status) => `Lint request failed (${status})`)).diagnostics ?? []
  }

  /** The wire op an XSQL source compiles to; nothing runs. Edit it and send it through `exec`. */
  async compile(source, opts) {
    const op = { op: 'xsql', xsql: xsqlDocument(source, opts?.op ?? 'search') }
    if (opts?.params) op.params = opts.params
    const resp = await this._fetchAuth(`${this._endpoint}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations: [op] }),
    })
    const json = await resp.json().catch(() => ({}))
    if (!resp.ok) throw errorOr(json.error, resp.status, `Compile request failed (${resp.status})`)
    const [result] = json.results ?? []
    if (!result?.ok) throw errorOr(result?.error, undefined, 'Compile failed', 'XSQL_PARSE_ERROR')
    return result.operation
  }

  /** Mint a one-time claim link for an existing account (POST /oauth/onboard). */
  onboard(xid, opts) {
    const body = { xid }
    if (opts?.reset !== undefined) body.reset = opts.reset
    if (opts?.methods) body.methods = opts.methods
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds
    if (opts?.returnUrl !== undefined) body.return_url = opts.returnUrl
    return this._onboardPost('/oauth/onboard', body)
  }

  /** Redeem an onboarding ticket without a browser, as the client that minted it. */
  onboardComplete(ticket) {
    return this._onboardPost('/oauth/onboard/complete', { ticket })
  }

  async _onboardPost(path, body) {
    const resp = await this._fetchAuth(`${this._endpoint}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (resp.ok) return resp.json()
    const data = await resp.json().catch(() => ({}))
    if (typeof data?.error === 'string' && data.error) {
      throw new SynthigyError(`onboard failed: ${data.error}`, data.error.toUpperCase(), undefined, { status: resp.status })
    }
    if (data?.error && typeof data.error === 'object') throw errorOr(data.error, resp.status, `onboard request failed (${resp.status})`)
    throw new SynthigyError(`onboard request failed (${resp.status})`, 'HTTP_ERROR', undefined, { status: resp.status })
  }

  // ---------------------------------------------------------------- live data

  _setSubscriptions(items, opts) {
    return setSubscriptions(this, items, opts)
  }

  /** The subscription set the engine holds for this client's stream. */
  subscriptions() {
    const stream = this.__watchMux?._streamId
    return this._json(`/data/subscription/status${stream ? `?stream=${encodeURIComponent(stream)}` : ''}`, undefined, 'Subscription status failed')
  }

  /** Raw change notifications; most callers want `watch(...).events`. */
  listen(opts) {
    return listen(this, opts)
  }

  /** A live subscription on records, entities or relations, multiplexed onto one event stream. */
  watch(interest, opts) {
    return watch(this, interest, opts)
  }

  /** A stream of schema-deploy events. */
  watchSchema() {
    return watchSchema(this)
  }

  /** A live result set for a search; `watchQuery.xsql(...)` for XSQL. */
  get watchQuery() {
    if (!this._watchQueryFn) {
      const fn = (entity, args, selection, opts) => watchQuery(this, entity, args, selection, opts)
      fn.xsql = (xsql, params, opts) => watchQuery.xsql(this, xsql, params, opts)
      this._watchQueryFn = fn
    }
    return this._watchQueryFn
  }

  /** A live SQL-template result; `opts.entities` names what it reads. */
  watchSqlTemplate(template, params, opts) {
    return watchSqlTemplate(this, template, params, opts)
  }

  // ---------------------------------------------------------------- namespaces

  get files() {
    return (this._files ??= createFilesApi(this))
  }

  get history() {
    return (this._history ??= createHistoryApi(this))
  }

  get login() {
    return (this._login ??= createLoginApi(this))
  }
}
