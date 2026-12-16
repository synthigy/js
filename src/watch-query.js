/**
 * Live query + aggregate primitives — pure compositions on `client.watch()`.
 *
 * Architecture:
 *
 *   1. Run the query / aggregate once to snapshot.
 *   2. Derive interest:
 *        - record-xids from the snapshot — top-level row xids AND xids of
 *          any nested records reached via the selection (so a record/update
 *          on a nested row, e.g. `movie.movie_ratings[i].value`, triggers
 *          a refresh of the parent query).
 *        - relation-xids that could expand the result set (all relations
 *          on the queried entity).
 *   3. Open a single `client.watch({records, relations})` covering both.
 *      This fuses onto the client's shared SSE + setSubscriptions POST.
 *   4. On any event in the watch set, coalesced re-run of the query
 *      (or aggregate). Diff against last result, emit added/removed/
 *      changed (or 'aggregate/changed' with new value).
 *   5. After each refresh, sync the watch's record set so newly-added
 *      members are watched and dropped members stop being watched.
 *
 * Zero new wire ops. Zero server-side state. SDK is in full control.
 *
 * Trade-off — re-runs the query on each event window: simplest and
 * always correct. (A local predicate check against the event's `after`
 * map could skip the HTTP for entity-scalar predicates; not currently
 * done.)
 *
 * Cost coalescing — events arriving within REFRESH_COALESCE_MS collapse
 * to one refresh. A burst of 100 events still produces at most a few
 * refreshes (each takes one /data round-trip).
 */

import { getMultiplexer, WatchError } from './watch.js'

const REFRESH_COALESCE_MS = 50

// ============================================================================
// EventBuffer — unbounded async queue feeding the public iterator
// ============================================================================

class EventBuffer {
  constructor() {
    this._queue = []
    this._waiters = []
    this._closed = false
  }
  push(ev) {
    if (this._closed) return
    if (this._waiters.length) {
      this._waiters.shift()({ value: ev, done: false })
    } else {
      this._queue.push(ev)
    }
  }
  close() {
    this._closed = true
    while (this._waiters.length) this._waiters.shift()({ done: true })
  }
  iterator() {
    const buf = this
    return {
      next() {
        if (buf._queue.length) {
          return Promise.resolve({ value: buf._queue.shift(), done: false })
        }
        if (buf._closed) return Promise.resolve({ done: true })
        return new Promise((resolve) => buf._waiters.push(resolve))
      },
      return() {
        return Promise.resolve({ done: true })
      },
    }
  }
}

// ============================================================================
// Row utilities — diff + equality (JSON-based)
// ============================================================================

function rowKey(r) { return r?.xid ?? r?.euuid ?? null }

function collectAllXids(rows) {
  const out = new Set()
  const visit = (v) => {
    if (v == null) return
    if (Array.isArray(v)) { for (const e of v) visit(e); return }
    if (typeof v !== 'object') return
    if (typeof v.xid === 'string') out.add(v.xid)
    for (const k of Object.keys(v)) {
      if (k === 'xid') continue
      visit(v[k])
    }
  }
  for (const r of rows) visit(r)
  return out
}

function shallowEq(a, b) {
  if (a === b) return true
  if (a == null || b == null) return false
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

function rowsEqual(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!shallowEq(a[k], b[k])) return false
  return true
}

function diffRow(before, after) {
  const changed = []
  const beforeMap = {}
  const afterMap = {}
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  for (const k of keys) {
    if (!shallowEq(before?.[k], after?.[k])) {
      changed.push(k)
      beforeMap[k] = before?.[k]
      afterMap[k] = after?.[k]
    }
  }
  return { changed, beforeMap, afterMap }
}

// ============================================================================
// LiveWatchEngine — snapshot, subscribe, refresh; the variants supply hooks
// ============================================================================

class LiveWatchEngine {
  constructor(client, hooks, opts = {}) {
    this._client = client
    this._hooks = hooks
    this._opts = opts
    this._data = null                  // last run() result
    this._buf = new EventBuffer()
    this._watch = null
    this._closed = false
    this._coalesceTimer = null
    this._refreshInflight = false
    this._refreshAgain = false
    // Capture bootstrap failure without re-throwing — un-awaited _readyPromise
    // used to surface as an unhandled rejection, forcing BFFs to install a
    // process-wide AbortError swallow. ready() throws on demand instead.
    this._readyError = null
    this._readyPromise = this._bootstrap().catch((e) => {
      this._readyError = e
      this._buf.push({ type: 'subscription/rejected',
        reason: e?.message ?? 'bootstrap failed', error: e, records: [] })
    })
    // Honor opts.signal so callers can cancel the watch via AbortController.
    if (opts.signal) {
      if (opts.signal.aborted) { this.close(); return }
      opts.signal.addEventListener('abort', () => this.close(), { once: true })
    }
  }

  get closed() { return this._closed }
  get watch() { return this._watch }

  async _bootstrap() {
    // 1. Optional variant warm-up (e.g. the schema resolver).
    if (this._hooks.prepare) await this._hooks.prepare()
    if (this._closed) return
    // 2. Snapshot.
    const data = await this._hooks.run()
    if (this._closed) return
    this._data = data
    this._hooks.onSnapshot(data)
    // 3. Open the underlying watch over the variant's derived interest —
    //    it fuses onto the client's shared SSE + setSubscriptions POST.
    this._watch = this._client.watch(this._hooks.interest(data))
    // 4. Drain underlying watch events → trigger refresh.
    this._drain()
    // 5. Writes between the snapshot and the subscription sent no event:
    //    refetch once the engine holds a covering subscription.
    await this._watch.subscribed?.()
    if (!this._closed) await this._refresh()
  }

  async _drain() {
    try {
      for await (const ev of this._watch.events) {
        if (this._closed) break
        if (this._hooks.triggers(ev)) {
          this._scheduleRefresh(ev)
        } else {
          // sentinels pass through to the consumer
          this._buf.push(ev)
          if (ev.type === 'connection/resumed' || ev.type === 'records/unreadable') this._scheduleRefresh(ev)
          if (ev.type === 'session/ended') break
        }
      }
    } catch (e) {
      this._buf.push({ type: 'subscription/rejected',
        reason: e?.message ?? 'underlying watch failed', error: e, records: [] })
    }
    this.close()
  }

  _scheduleRefresh(triggeringEvent) {
    if (this._closed || this._coalesceTimer) return
    this._coalesceTimer = setTimeout(() => {
      this._coalesceTimer = null
      this._refresh(triggeringEvent).catch((e) => {
        this._buf.push({ type: 'subscription/rejected',
          reason: e?.message ?? 'refresh failed', error: e, records: [] })
      })
    }, REFRESH_COALESCE_MS)
  }

  async _refresh(triggeringEvent) {
    if (this._closed) return
    if (this._refreshInflight) { this._refreshAgain = true; return }
    this._refreshInflight = true
    try {
      const next = await this._hooks.run()
      const prov = {
        ts: triggeringEvent?.ts,
        txid: triggeringEvent?.txid,
        actor: triggeringEvent?.actor,
        request: triggeringEvent?.request,
      }
      this._hooks.onRefresh(this._data, next, prov)
      this._data = next
    } finally {
      this._refreshInflight = false
      if (this._refreshAgain) {
        this._refreshAgain = false
        this._scheduleRefresh()
      }
    }
  }

  /** Resolves when the initial snapshot + watch are wired. Throws if bootstrap failed. */
  ready() {
    return this._readyPromise.then(() => {
      if (this._readyError) throw this._readyError
    })
  }

  /** Force a fresh server-side re-evaluation. */
  async refresh() { return this._refresh() }

  get events() {
    const buf = this._buf
    return {
      [Symbol.asyncIterator]() { return buf.iterator() },
    }
  }

  close() {
    if (this._closed) return
    this._closed = true
    if (this._coalesceTimer) clearTimeout(this._coalesceTimer)
    if (this._watch) this._watch.close()
    this._buf.close()
  }
}

// ============================================================================
// QueryWatch — live result-set (adapter over LiveWatchEngine)
// ============================================================================

export class QueryWatch {
  constructor(client, kind, queryArgs, opts = {}) {
    this._client = client
    this._kind = kind                  // 'search' | 'xsql'
    this._query = queryArgs            // { entity, args, selection } or { xsql, params, opts }
    this._opts = opts
    this._records = new Map()          // xid → record
    this._initial = null
    this._engine = new LiveWatchEngine(client, {
      prepare: () => this._warmResolver(),
      run: () => this._runQuery(),
      interest: (rows) => this._interestFor(rows),
      triggers: (ev) => typeof ev.type === 'string'
        && (ev.type.startsWith('record/') || ev.type.startsWith('entity/')
            || ev.type.startsWith('relation/')),
      onSnapshot: (rows) => {
        for (const r of rows) {
          const xid = rowKey(r)
          if (xid) this._records.set(xid, r)
        }
        this._initial = rows
      },
      onRefresh: (prevRows, rows, prov) => this._emitDiff(rows, prov),
    }, opts)
  }

  // Warm the schema resolver — we need entity + relation xids.
  async _warmResolver() {
    const mux = getMultiplexer(this._client)
    if (mux.resolver) await mux.resolver.ensureLoaded()
  }

  async _runQuery() {
    if (this._kind === 'search') {
      const { entity, args, selection } = this._query
      return this._client.search(entity, args, selection, this._opts.searchOpts)
    }
    if (this._kind === 'xsql') {
      const { xsql, params, queryOpts } = this._query
      const r = await this._client.query(xsql, params, queryOpts)
      // get ops return a single record or null; search ops return an array
      return Array.isArray(r) ? r : r ? [r] : []
    }
    return []
  }

  _interestFor(rows) {
    const mux = getMultiplexer(this._client)
    const entityXid = mux.resolver?.entityXidByName(this._query.entity) ?? null
    const relationXids = entityXid ? mux.resolver.relationsForEntity(entityXid) : []
    const interest = { records: [...collectAllXids(rows)] }
    const sid = this._opts.searchOpts?.actingSession
    if (sid) interest.actingSession = sid
    else { interest.entities = [this._query.entity]; interest.entityOps = this._opts.entityOps ?? ['insert'] }
    if (relationXids.length) interest.relationXids = relationXids
    return interest
  }

  _emitDiff(rows, prov) {
    const prev = this._records
    const next = new Map()
    for (const r of rows) {
      const xid = rowKey(r)
      if (xid) next.set(xid, r)
    }

    // Added + changed.
    for (const [xid, r] of next) {
      const before = prev.get(xid)
      if (!before) {
        this._engine._buf.push({ type: 'query/added', record: r, ...prov })
      } else if (!rowsEqual(before, r)) {
        const { changed, beforeMap, afterMap } = diffRow(before, r)
        this._engine._buf.push({
          type: 'query/changed', record: r,
          before: beforeMap, after: afterMap, changed,
          ...prov,
        })
      }
    }
    // Removed.
    for (const xid of prev.keys()) {
      if (!next.has(xid)) {
        this._engine._buf.push({ type: 'query/removed', recordXid: xid, ...prov })
      }
    }

    // Update record set + sync the underlying watch interest so new members
    // get entity events and dropped ones stop firing. Sync the full xid tree
    // (top-level + nested) so updates on freshly-arrived nested rows are
    // picked up on the next event window.
    this._records = next
    const watch = this._engine.watch
    if (watch) {
      const held = new Set(watch.interest.records ?? [])
      const records = [...collectAllXids(rows)]
      const grew = records.some((x) => !held.has(x))
      watch._setInterest({
        records,
        entities: watch.interest.entities,
        entityOps: watch.interest.entityOps,
        relationXids: watch.interest.relationXids,
        actingSession: watch.interest.actingSession,
      }, grew ? () => this._engine._scheduleRefresh() : undefined)
    }
  }

  /** First page of rows, ordered as the server returned. Null until ready. */
  get initial() { return this._initial }

  /** Live record map; mutated in place by SDK as events arrive. */
  get records() { return this._records }

  /** Snapshot the current records as an array. */
  list() { return [...this._records.values()] }

  /** Resolves when the initial snapshot + watch are wired. Throws if bootstrap failed. */
  ready() { return this._engine.ready() }

  /** Force a fresh server-side re-evaluation. */
  async refresh() { return this._engine.refresh() }

  get events() { return this._engine.events }
  get closed() { return this._engine.closed }

  close() { this._engine.close() }
}

// ============================================================================
// Public factories — wired onto the client in index.js
// ============================================================================

/** `client.watchQuery(entity, args, selection, opts?)` */
export function watchQuery(client, entity, args, selection, opts) {
  return new QueryWatch(client, 'search',
    { entity, args, selection }, opts)
}

/** `client.watchQuery.xsql(xsql, params?, opts?)` — XSQL variant. */
watchQuery.xsql = function watchQueryXsql(client, xsql, params, opts) {
  // The xsql path runs `client.query(xsql, params, queryOpts)`. To know
  // which relations to watch we still need the entity name — pass it via
  // `opts.entity`. The server does not infer it from the XSQL.
  const entity = opts?.entity
  if (!entity) {
    throw new Error('watchQuery.xsql requires opts.entity (kebab-case root)')
  }
  return new QueryWatch(client, 'xsql',
    { xsql, params, queryOpts: { ...opts?.searchOpts, op: opts?.op, entity }, entity }, opts)
}

// ============================================================================
// SqlTemplateWatch — live raw-SQL result (adapter over LiveWatchEngine)
// ============================================================================

export class SqlTemplateWatch {
  constructor(client, template, params, opts = {}) {
    this._client = client
    this._template = template
    this._params = params ?? {}
    this._opts = opts
    this._entities  = Array.isArray(opts.entities)  ? opts.entities  : []
    this._relations = Array.isArray(opts.relations) ? opts.relations : []
    if (!this._entities.length && !this._relations.length) {
      throw new WatchError(
        "watchSqlTemplate requires opts.entities and/or opts.relations — " +
        "list the entity names and/or relation names ('Entity.label') " +
        "the SQL reads from (e.g. { entities: ['Movie'], relations: ['Movie.actors'] }).",
        'INVALID_INTEREST',
      )
    }
    this._value = null
    this._engine = new LiveWatchEngine(client, {
      run: () => this._client.sqlTemplate(this._template, this._params, this._opts.searchOpts),
      interest: () => {
        const interest = {}
        if (this._entities.length)  interest.entities  = [...this._entities]
        if (this._relations.length) interest.relations = [...this._relations]
        if (Array.isArray(this._opts.records) && this._opts.records.length) {
          interest.records = [...this._opts.records]
          if (this._opts.searchOpts?.actingSession) interest.actingSession = this._opts.searchOpts.actingSession
        }
        return interest
      },
      // Cache-invalidation pokes plus record-shaped data-track envelopes
      // when the caller passed opts.records explicitly.
      triggers: (ev) => typeof ev.type === 'string'
        && (ev.type === 'entity/touched' || ev.type === 'relation/touched'
            || ev.type.startsWith('record/') || ev.type.startsWith('relation/')),
      onSnapshot: (value) => { this._value = value },
      onRefresh: (before, after, prov) => {
        this._value = after
        // Result is typically an array of rows; deep-compare via JSON.
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          this._engine._buf.push({ type: 'result/changed', before, after, ...prov })
        }
      },
    }, opts)
  }

  /** Current SQL result (array of rows). */
  get value() { return this._value }
  /** Convenience: first row of the result, or null. */
  get first() { return Array.isArray(this._value) ? this._value[0] ?? null : null }
  ready() { return this._engine.ready() }
  async refresh() { return this._engine.refresh() }

  get events() { return this._engine.events }
  get closed() { return this._engine.closed }

  close() { this._engine.close() }
}

/** `client.watchSqlTemplate(template, params?, opts?)` */
export function watchSqlTemplate(client, template, params, opts) {
  return new SqlTemplateWatch(client, template, params, opts)
}
