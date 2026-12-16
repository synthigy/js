/** `client.watch()` and `client.watchSchema()`: live record events over one shared stream (notes: docs/plans/sdk/JS-WATCH-LAYER.md). */

// ============================================================================
// Errors
// ============================================================================

export class WatchError extends Error {
  constructor(message, code, details) {
    super(message)
    this.name = 'WatchError'
    this.code = code
    this.details = details
  }
}

// ============================================================================
// Schema resolver — attr-xid → attribute-name, entity-xid → entity-name
// ============================================================================

/** Attribute and entity xid to name maps from `client.schema()`, one per client. @private */
class SchemaResolver {
  constructor(client) {
    this._client = client
    this._loaded = false
    this._loading = null              // in-flight promise; coalesces concurrent waiters
    this._attrXidToName = new Map()   // 'JAN1Rh8…' → 'title'
    this._tableXidToName = new Map()  // 'CuquTM…' → 'movie'
    this._nameToTableXid = new Map()  // 'movie'   → 'CuquTM…'
    this._relsByEntity = new Map()    // entity-xid → [relation-xid]; both directions
  }

  /** Best-effort: returns the cached map; loads if not yet loaded. */
  async ensureLoaded() {
    if (this._loaded) return
    if (!this._loading) this._loading = this._fetch()
    await this._loading
  }

  /** Force a refresh (called on `runtime-model` deploy events). */
  async refresh() {
    this._loading = this._fetch()
    await this._loading
  }

  async _fetch() {
    try {
      // /schema is the SDK introspection surface — plain JSON, IAM-projected,
      // includes xid maps as of the schema-xid-augment landing. Source is
      // the runtime model (deployed + identity + audit + reference relations)
      // so we cover everything the wire actually emits.
      //
      // Shape:
      //   { 'id-key',
      //     entities: { '<kebab-name>': {
      //       name, xid,
      //       attributes: {<kebab-attr>: type-string},
      //       relations:  {<label>:     {to, cardinality}},
      //       constraints, xids: {attributes, relations} }}}
      const schema = await this._client.schema()
      const attr = new Map()
      const table = new Map()
      const nameToTable = new Map()
      const relsByEntity = new Map()

      const entities = schema?.entities ?? {}
      for (const [name, entity] of Object.entries(entities)) {
        const xid = entity?.xid
        if (xid) {
          table.set(String(xid), name)
          nameToTable.set(name, String(xid))
        }
        const attrXids = entity?.xids?.attributes ?? {}
        for (const [attrName, attrXid] of Object.entries(attrXids)) {
          if (attrXid) attr.set(String(attrXid), attrName)
        }
        const relXids = entity?.xids?.relations ?? {}
        const xids = Object.values(relXids).map(String).filter(Boolean)
        if (xid && xids.length) {
          const existing = relsByEntity.get(String(xid)) ?? []
          // Each side of a relation references the same xid; Set dedupes
          // when a future caller fuses across entities.
          relsByEntity.set(String(xid), [...new Set([...existing, ...xids])])
        }
      }

      this._attrXidToName = attr
      this._tableXidToName = table
      this._nameToTableXid = nameToTable
      this._relsByEntity = relsByEntity
      this._loaded = true
    } catch (e) {
      // Don't poison the cache on transient failure; next ensureLoaded retries.
      this._loading = null
      throw e
    }
  }

  /** Lookup; returns the xid string back if no mapping exists yet. */
  attrName(xid) {
    return this._attrXidToName.get(String(xid)) ?? String(xid)
  }
  entityName(xid) {
    return this._tableXidToName.get(String(xid)) ?? null
  }
  /** Kebab-case entity-name → entity-xid; null if not found. */
  entityXidByName(name) {
    return this._nameToTableXid.get(kebab(name)) ?? null
  }
  /** All relation xids that have `entityXid` on either from or to side. */
  relationsForEntity(entityXid) {
    if (!entityXid) return []
    return this._relsByEntity.get(String(entityXid)) ?? []
  }
  /** True if the resolver successfully populated its maps. */
  isLoaded() { return this._loaded }
}

function kebab(s) {
  if (s == null) return null
  return String(s)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase()
}

// ============================================================================
// Coalescing buffer — one per AsyncIterator
// ============================================================================

const SENTINELS = new Set(['connection/resumed', 'session/ended', 'records/unreadable', 'schema/changed', 'subscription/rejected', 'paused'])
const isKept = (ev) => ev.fromBackfill || SENTINELS.has(ev.type)

/** Per-iterator event queue, `coalesce` or `lossless`. @private */
export class CoalesceBuffer {
  constructor({ mode = 'coalesce', size = 100 } = {}) {
    this._mode = mode
    this._size = size
    this._queue = []                // ordered events
    this._byRecord = new Map()      // record-xid → queue index (for coalesce)
    this._waiters = []              // pending resolvers when buffer is empty
    this._closed = false
    this._paused = false
  }

  push(ev) {
    if (this._closed) return
    if (this._mode === 'coalesce' && ev.type?.startsWith('record/')) {
      const xid = ev.record
      const existing = this._byRecord.get(xid)
      if (existing !== undefined) {
        const prev = this._queue[existing]
        if (!prev.fromBackfill && !ev.fromBackfill && prev.type !== 'record/delete') {
          if (ev.type === 'record/delete') {
            this._queue[existing] = ev
            return this._wake()
          }
          if (ev.type === 'record/update') {
            const merged = {
              ...ev,
              type: prev.type,
              after: prev.after && ev.after ? { ...prev.after, ...ev.after } : (ev.after ?? prev.after),
              changed: unionChanged(prev.changed, ev.changed),
            }
            if (prev.type === 'record/insert') delete merged.before
            else merged.before = prev.before ?? ev.before
            this._queue[existing] = merged
            return this._wake()
          }
        }
      }
    }
    if (!isKept(ev) && this._queue.length >= this._size && this._live() >= this._size) {
      if (this._mode === 'lossless') {
        if (!this._paused) {
          this._paused = true
          this._queue.push({ type: 'paused' })
          return this._wake()
        }
        return                                                   // already paused; drop silently
      }
      this._queue.splice(this._queue.findIndex((e) => !isKept(e)), 1)
      this._reindexAfterShift()
    }
    if (ev.type?.startsWith('record/')) this._byRecord.set(ev.record, this._queue.length)
    this._queue.push(ev)
    if (!isKept(ev)) this._paused = false
    this._wake()
  }

  _live() {
    let n = 0
    for (const e of this._queue) if (!isKept(e)) n++
    return n
  }

  async next() {
    if (this._queue.length) return this._shift()
    if (this._closed) return { done: true }
    return new Promise((resolve) => this._waiters.push(resolve))
  }

  close() {
    this._closed = true
    for (const w of this._waiters) w({ done: true })
    this._waiters = []
  }

  _shift() {
    const ev = this._queue.shift()
    // Any shift decrements every following index, so rebuild the coalesce map
    // whenever we're tracking one — not only when the shifted event was a
    // record event (a shifted relation/poke still invalidates record indices).
    if (this._mode === 'coalesce') this._reindexAfterShift(ev)
    return { value: ev, done: false }
  }

  _reindexAfterShift(_ev) {
    // Recompute the index map cheaply: walk the (now-shorter) queue.
    // Sized for typical UI buffers (<100); not worth a doubly-linked map.
    this._byRecord.clear()
    for (let i = 0; i < this._queue.length; i++) {
      const e = this._queue[i]
      if (e?.type?.startsWith('record/')) this._byRecord.set(e.record, i)
    }
  }

  _wake() {
    while (this._waiters.length && this._queue.length) {
      const w = this._waiters.shift()
      w(this._shift())
    }
  }
}

function unionChanged(a, b) {
  if (!a) return b
  if (!b) return a
  const set = new Set(a)
  for (const x of b) set.add(x)
  return [...set]
}

// ============================================================================
// WatchMultiplexer — one per client. Owns the single SSE + the union set.
// ============================================================================

/** One client's stream, watches and subscription union. @private */
export class WatchMultiplexer {
  constructor(client, { schema = true, keepAlive = false } = {}) {
    this._client = client
    this._wantSchema = schema
    // When true, the SSE stays open even when the user-watch set is empty.
    // Set by `createClient({ keepAlive: true })` for long-lived servers
    // (BFFs, services) where dropping to zero watches and tearing the
    // SSE down would lose plug session state keyed by [sub, client_id].
    this._keepAlive = keepAlive
    this._watches = new Set()
    this._sseAbort = null
    this._ssePromise = null
    this._flushScheduled = false
    this._flushInflight = null        // promise chain — serialize POSTs
    this._afterFlush = []
    this._lastUnion = null            // for change detection
    // True once the SSE fetch has handshaken at least once. Before this,
    // any /data/subscription/set POST would race the server's stream
    // creation; the sse/open sentinel branch in _runSse does the initial
    // flush. After this, the SDK SSE is established (or in a reconnect
    // loop) and it's safe for register/unregister/interest-change to
    // schedule flushes directly.
    this._sseEverOpened = false
    this._resolver = schema ? new SchemaResolver(client) : null
    // Warm the resolver eagerly when schema is wanted — design call:
    // events resolve from the first one rather than racing the first
    // event. Failures are non-fatal; events become {unresolved: true}.
    if (this._resolver) this._resolver.ensureLoaded().catch(() => {})
    // Eagerly open the SSE when keepAlive is on so the [sub, client_id]
    // plug session lands BEFORE the first user watch races to use it.
    if (this._keepAlive) this._ensureSseOpen()
  }

  /** Internal — the SchemaResolver feeding event name resolution. */
  get resolver() { return this._resolver }

  register(watch) {
    this._watches.add(watch)
    this._ensureSseOpen()
    // If the SSE has been opened at least once, the server already has a
    // bound session and it's safe to POST the new union immediately.
    // For the very first register (SSE not yet open), the flush is
    // deferred to the sse/open sentinel branch in _runSse — that avoids
    // racing the fetch handshake and having the subscription dropped.
    if (this._sseEverOpened) this._scheduleFlush()
  }

  unregister(watch) {
    if (!this._watches.delete(watch)) return
    this._scheduleFlush()
    // keepAlive holds the SSE open across empty-watch windows so the
    // server-side plug session (keyed by [sub, client_id]) isn't
    // torn down between user watches. Release explicitly via client.close().
    if (this._watches.size === 0 && !this._keepAlive) this._closeSse()
  }

  /**
   * Explicit teardown. Closes every live watch, releases the keepAlive
   * hold, and tears the SSE down. Called by `client.close()`.
   */
  close() {
    this._keepAlive = false
    for (const w of [...this._watches]) {
      try { w.close() } catch { /* ignore */ }
    }
    this._closeSse()
  }

  /** Called by a Watch when its interest changes (add/remove/setInterest). */
  notifyInterestChanged(settled) { this._scheduleFlush(settled) }

  /** Posts the union on the next microtask; `settled` runs once that post has settled, either way. */
  _scheduleFlush(settled) {
    if (settled) this._afterFlush.push(settled)
    if (this._flushScheduled) return
    this._flushScheduled = true
    queueMicrotask(() => {
      this._flushScheduled = false
      const after = this._afterFlush.splice(0)
      // Serialize: chain the next flush after any in-flight POST so the
      // server always observes the LATEST union last. Without this, two
      // POSTs can race and the smaller (older) union can land last.
      const next = (this._flushInflight ?? Promise.resolve()).then(
        () => this._flush(),
        () => this._flush(),
      )
      this._flushInflight = next
      next.catch((e) => {
        const faulty = REFUSED_NAME_CODES.has(e?.code) ? [...this._watches].filter((w) => namesRefused(w.interest, e)) : []
        for (const w of faulty.length ? faulty : [...this._watches]) w._pushSentinel({
          type: 'subscription/rejected',
          reason: e?.message ?? 'set-subscriptions failed',
          error: e,
          records: [],
        })
        for (const w of faulty) { w._endResume?.(); w.close() }
      }).finally(() => {
        if (this._flushInflight === next) this._flushInflight = null
        for (const f of after) f()
      })
    })
  }

  _settleSubscribed(watches = this._watches) {
    for (const w of watches) w._markSubscribed?.()
  }

  async _flush() {
    const covered = [...this._watches]
    let posted = true
    try {
      posted = await this._postUnion()
    } finally {
      if (posted !== false) this._settleSubscribed(covered)
    }
  }

  /** POSTs the union to this mux's open stream; false when there is none yet (the next sse/open posts it). */
  async _postToStream(items, sig) {
    const stream = this._streamId
    if (!stream) return false
    if (sig === this._lastUnion) return true
    try {
      const res = await this._client._setSubscriptions(items, { stream })
      if (this._streamId !== stream) return false
      this._lastUnion = sig
      this._applySessions(res?.sessions)
      return true
    } catch (e) {
      if (e?.code !== 'STREAM_NOT_FOUND') throw e
      if (this._streamId === stream) this._streamId = null
      return false
    }
  }

  _endSession(sid, code) {
    for (const w of [...this._watches]) {
      if (w.interest.actingSession !== sid) continue
      w._pushSentinel({ type: 'session/ended', sid, code, records: [] })
      w.close()
    }
  }

  _applySessions(sessions) {
    for (const [sid, { code, records }] of Object.entries(sessions ?? {})) {
      if (!records) { this._endSession(sid, code); continue }
      const gone = new Set(records)
      for (const w of [...this._watches]) {
        if (w.interest.actingSession !== sid) continue
        const lost = (w.interest.records ?? []).filter((x) => gone.has(x))
        if (!lost.length) continue
        w._pushSentinel({ type: 'records/unreadable', sid, code, records: lost })
        w._setInterest({ ...w.interest, records: w.interest.records.filter((x) => !gone.has(x)) })
      }
    }
  }

  async _postUnion() {
    if (!this._watches.size) {
      // empty union: still POST so server drops what we held
      const items = []
      return this._postToStream(items, JSON.stringify(items))
    }
    // Compute the union across all live Watches. Two distinct things
    // share unfortunate naming:
    //   - i.relationXids — relation-xid Set used LOCALLY by watchQuery
    //     to fan-out per-record relation events (NOT on the wire — the
    //     data track narrows by `records`/`endpoint-xids` server-side).
    //   - i.relations — relation NAME Set ("Movie.actors") for the
    //     new relation track on the wire.
    const bySid = new Map()
    const entities = new Set()
    const entityOps = new Set()
    let anyEntityAllOps = false
    const namedRelations = new Set()
    for (const w of this._watches) {
      const i = w.interest
      if (i.records?.length) {
        const key = i.actingSession ?? null
        const g = bySid.get(key) ?? { records: new Set(), ops: new Set(), anyOps: false, allOps: false }
        bySid.set(key, g)
        for (const x of i.records) g.records.add(x)
        if (i.ops?.length) { g.anyOps = true; for (const o of i.ops) g.ops.add(o) } else g.allOps = true
      }
      if (i.entities) {
        for (const e of i.entities) entities.add(e)
        if (i.entityOps?.length) { for (const o of i.entityOps) entityOps.add(o) }
        else anyEntityAllOps = true
      }
      if (i.relations) for (const r of i.relations) namedRelations.add(r)
    }
    // Wire items: one data item per session id (null = the client's own), then one per other track.
    const items = []
    for (const [sid, g] of [...bySid].sort(([a], [b]) => String(a).localeCompare(String(b)))) {
      const item = { type: 'data', records: [...g.records].sort() }
      if (sid) item.acting_sid = sid
      if (g.anyOps && !g.allOps) item.operations = [...g.ops].sort()
      items.push(item)
    }
    if (entities.size) {
      const item = { type: 'entity', entities: [...entities].sort() }
      if (!anyEntityAllOps && entityOps.size) item.operations = [...entityOps].sort()
      items.push(item)
    }
    if (namedRelations.size) {
      items.push({ type: 'relation', relations: [...namedRelations].sort() })
    }
    if (this._wantSchema || [...this._watches].some((w) => w instanceof SchemaWatch)) items.push({ type: 'runtime-model' })

    return this._postToStream(items, JSON.stringify(items))
  }

  _ensureSseOpen() {
    if (this._ssePromise) return
    const ac = new AbortController()
    this._sseAbort = ac
    this._ssePromise = this._runSse(ac.signal).catch(() => null)
  }

  _closeSse() {
    if (this._sseAbort) {
      // Defer abort() to a microtask so any sync rejections from the
      // signal's listeners (Node 25's AbortController.abort() can
      // surface AbortError through its listener chain) don't escape
      // our caller's stack.
      const ac = this._sseAbort
      queueMicrotask(() => { try { ac.abort() } catch { /* ignore */ } })
    }
    this._sseAbort = null
    this._ssePromise = null
    this._lastUnion = null
    this._streamId = null
    this._sseEverOpened = false
  }

  /**
   * Long-lived SSE reader. Uses the client's existing `listen()` to keep
   * one shared reconnect/backoff implementation. On each reconnect we
   * re-flush so server-side state matches our union.
   */
  async _runSse(signal) {
    let firstSession = true
    let dropped = null
    const debug = typeof process !== 'undefined' && process.env?.SDK_DEBUG
    for (;;) {
      if (signal.aborted) return
      try {
        // No pre-fetch flush — flushing here would POST /subscription/set
        // before the SSE fetch handshake, which is exactly the race we're
        // trying to avoid. Both first session and reconnects flush from
        // the `sse/open` sentinel branch below.
        if (debug) console.log('[sdk-sse] OPEN', { watches: this._watches.size })
        // Use the client's listen() which handles SSE framing + backoff.
        for await (const ev of this._client.listen({ signal })) {
          if (debug) {
            console.log('[sdk-sse] RAW', {
              type: ev?.type,
              recordXid: ev?.['record-xid'],
              data: ev?.data,                  // relation tuple [subscribed, other]
              entity: ev?.entity,              // present on entity/touched poke only
              relation: ev?.relation,          // present on relation/touched poke only
              actor: ev?.actor,
            })
          }
          // SSE handshake landed — NOW it's safe to POST the subscription
          // union (server has created the event stream session). Mark
          // the mux as "SSE-opened-at-least-once" so subsequent
          // register/interest-change can flush directly without racing.
          if (ev?.type === 'sse/open') {
            if (this._streamId !== ev.stream) this._flushInflight = null
            this._streamId = ev.stream
            this._sseEverOpened = true
            this._lastUnion = null
            const resuming = firstSession ? [] : (dropped ?? [...this._watches]).filter((w) => this._watches.has(w))
            dropped = null
            for (const w of resuming) w._beginResume?.()
            const modelGap = this._modelBusy || this._modelPending
            this._modelBusy = false
            this._scheduleFlush(firstSession ? null : () => {
              if (this._sseAbort?.signal !== signal) return
              for (const w of resuming) if (this._watches.has(w)) w._pushSentinel({ type: 'connection/resumed', gap: [null, null] })
              if (modelGap) this._modelChanged()
            })
            firstSession = false
            continue
          }
          if (ev?.type === 'session/ended') {
            this._endSession(ev.sid, 'SESSION_ENDED')
            continue
          }
          if (ev?.type === 'sse/close') {
            dropped = [...this._watches]
            if (ev.stream === this._streamId) {
              this._streamId = null
              this._lastUnion = null
            }
            continue
          }
          if (ev?.type === 'runtime-model') {
            this._modelNotice(ev.action)
            continue
          }
          if (debug) {
            const matchedWatches = [...this._watches].filter((w) => w._matches(ev))
            console.log('[sdk-sse] DISPATCH', { matched: matchedWatches.length, of: this._watches.size })
          }
          await this._dispatch(ev, firstSession)
        }
      } catch (e) {
        if (signal.aborted) return
        // listen() already retries; if it throws here something is fatal.
        for (const w of this._watches) w._pushSentinel({
          type: 'subscription/rejected',
          reason: e?.message ?? 'sse failed',
          error: e,
          records: [],
        })
        for (const w of this._watches) w._endResume?.()
        this._settleSubscribed()
        if (this._sseAbort?.signal === signal) {
          this._sseAbort = null
          this._ssePromise = null
          this._lastUnion = null
          this._sseEverOpened = false
        }
        return
      }
    }
  }

  _fanOutSentinel(sentinel) {
    for (const w of this._watches) w._pushSentinel(sentinel)
  }

  /** The engine brackets a deploy or destroy with busy and idle and may send several deploy notices inside: announce once, at idle. */
  _modelNotice(action) {
    if (action === 'busy') { this._modelBusy = true; return }
    if (action === 'deploy') {
      this._modelPending = true
      if (!this._modelBusy) this._modelChanged()
      return
    }
    if (action === 'idle') {
      this._modelBusy = false
      if (this._modelPending) this._modelChanged()
    }
  }

  _modelChanged() {
    this._modelPending = false
    this._modelDirty = true
    if (this._modelRefreshing) return
    this._modelRefreshing = (async () => {
      while (this._modelDirty) {
        this._modelDirty = false
        try { await this._resolver?.refresh() } catch { /* the model still changed */ }
      }
      this._modelRefreshing = null
      this._fanOutSentinel({ type: 'schema/changed' })
    })()
  }

  async _dispatch(envelope, _firstSession) {
    const type = envelope?.type
    if (typeof type !== 'string' || !type.includes('/')) return
    const event = await this._shape(envelope)
    if (!event) return
    for (const w of this._watches) {
      if (w._matches(envelope)) w._pushEvent(event)
    }
  }

  /**
   * Translate a raw channel envelope into the user-facing event shape.
   * Resolves attribute xids and (defensively) entity name via the schema
   * resolver. Falls back to {unresolved: true} when the resolver is cold.
   */
  async _shape(env) {
    const [track, op] = env.type.split('/')
    // Coalesced cache-invalidation pokes — entity/touched and
    // relation/touched. Server has stripped everything except the
    // client-supplied original entity (or relation) name + ts; we
    // pass through verbatim so the consumer's literal string round-trips.
    if (env.type === 'entity/touched') {
      return { type: env.type, entity: env.entity, ts: env.ts }
    }
    if (env.type === 'relation/touched') {
      return { type: env.type, relation: env.relation, ts: env.ts }
    }
    // Record-shaped envelopes on the data track (record/insert | update |
    // delete and relation/link | unlink). The server drops modeling-internal
    // decoration (element, entity name, entity-xid, relation label,
    // from-eid/to-eid). before/after keys are already
    // attribute-key keyed; data tuple `[subscribed, other]` carries
    // relation endpoints from the observer's perspective.
    const base = {
      type: env.type,
      ts: env.ts,
      txid: env.txid,
      actor: env.actor,
      request: env.request,
      tenant: env.tenant,
      scope: env.scope,
    }
    if (track === 'record') {
      const before = env.before
      const after = env.after
      const changed = computeChanged(before, after, op)
      const out = { ...base, record: env['record-xid'] }
      if (before) out.before = before
      if (after) out.after = after
      if (changed) out.changed = changed
      return out
    }
    if (track === 'relation') {
      return { ...base, data: env.data }
    }
    return null
  }

  _resolveAttrMap(m) {
    if (!this._resolver) return { ...m }
    const out = {}
    for (const [k, v] of Object.entries(m)) {
      out[this._resolver.attrName(k)] = v
    }
    return out
  }
}

function computeChanged(before, after, op) {
  if (op === 'insert') return after ? Object.keys(after) : null
  if (op === 'delete') return before ? Object.keys(before) : null
  if (!before || !after) return null
  const out = []
  for (const k of Object.keys(after)) {
    if (!shallowEq(before[k], after[k])) out.push(k)
  }
  return out
}

function shallowEq(a, b) {
  if (a === b) return true
  if (a == null || b == null) return false
  if (typeof a !== typeof b) return false
  // Strings + numbers + booleans handled by ===; anything else: JSON compare,
  // good enough for change detection on attribute scalars.
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

// ============================================================================
// Watch — public surface
// ============================================================================

/** Live subscription handle returned by `client.watch()`; each `for await` gets its own iterator. */
export class Watch {
  constructor(mux, interest, { backpressure = 'coalesce', bufferSize = 100, signal, backfill = false, backfillLimit = 1000 } = {}) {
    backpressure ??= 'coalesce'
    if (backpressure !== 'coalesce' && backpressure !== 'lossless')
      throw new TypeError(`backpressure must be 'coalesce' or 'lossless', got ${JSON.stringify(backpressure)}`)
    this._mux = mux
    this._backfill = backfill ? { limit: backfillLimit } : null
    this._lastTs = null
    this._interest = normalizeInterest(interest)
    this._iterators = new Set()
    this._closed = false
    this._mutedRequests = new Map()  // request-id → timeoutId
    this._opts = { backpressure, bufferSize }
    this._interestDepWarned = false
    this._heldDropped = 0
    this._signal = signal
    this._subscribed = new Promise((resolve) => { this._markSubscribed = resolve })
    if (signal) {
      if (signal.aborted) { this._closed = true; return }
      signal.addEventListener('abort', () => this.close(), { once: true })
    }
    mux.register(this)
  }

  get interest() { return this._interest }
  get closed() { return this._closed }

  /** Resolves once the engine holds a subscription covering this watch (or it failed, as a sentinel says). */
  subscribed() { return this._subscribed }

  add(xids) {
    if (this._closed) return
    if (!xids || !xids.length) return
    this._warnInterestDeprecated('add')
    const next = new Set(this._interest.records ?? [])
    for (const x of xids) next.add(x)
    this._interest = { ...this._interest, records: [...next] }
    this._mux.notifyInterestChanged()
  }

  remove(xids) {
    if (this._closed) return
    if (!this._interest.records) return
    this._warnInterestDeprecated('remove')
    const set = new Set(this._interest.records)
    for (const x of xids) set.delete(x)
    this._interest = { ...this._interest, records: [...set] }
    this._mux.notifyInterestChanged()
  }

  setInterest(interest) {
    this._warnInterestDeprecated('setInterest')
    this._setInterest(interest)
  }

  /** `settled` runs once the engine holds the new interest (or the post failed). */
  _setInterest(interest, settled) {
    if (this._closed) return
    this._interest = normalizeInterest(interest)
    this._mux.notifyInterestChanged(settled)
  }

  _warnInterestDeprecated(what) {
    if (this._interestDepWarned) return
    this._interestDepWarned = true
    console.warn(`Watch.${what} is deprecated and will be removed in 0.8 — set the full interest at creation`)
  }

  /**
   * Tell the watch to drop the next event carrying this request-id.
   * Used to suppress events caused by writes this client already
   * applied optimistically. Auto-expires after `ttlMs` (default 30s).
   */
  muteRequest(requestId, { ttlMs = 30000 } = {}) {
    if (!requestId) return
    const prior = this._mutedRequests.get(requestId)
    if (prior) clearTimeout(prior)
    const t = setTimeout(() => this._mutedRequests.delete(requestId), ttlMs)
    this._mutedRequests.set(requestId, t)
  }

  close() {
    if (this._closed) return
    this._closed = true
    this._markSubscribed()
    for (const it of this._iterators) it.buf.close()
    this._iterators.clear()
    for (const t of this._mutedRequests.values()) clearTimeout(t)
    this._mutedRequests.clear()
    this._mux.unregister(this)
  }

  get events() {
    const w = this
    return {
      [Symbol.asyncIterator]() {
        if (w._closed) return { next: async () => ({ done: true }) }
        const buf = new CoalesceBuffer({
          mode: w._opts.backpressure,
          size: w._opts.bufferSize,
        })
        const handle = { buf }
        w._iterators.add(handle)
        return {
          async next() { return buf.next() },
          async return() {
            buf.close()
            w._iterators.delete(handle)
            return { done: true }
          },
        }
      },
    }
  }

  // ── Internal — called by multiplexer ──────────────────────────────────────

  _matches(envelope) {
    const i = this._interest
    // Data-track record events (record/insert | record/update | record/delete):
    if (envelope.type === 'record/insert'
        || envelope.type === 'record/update'
        || envelope.type === 'record/delete') {
      const xid = envelope['record-xid']
      if (i.records?.length && i.records.includes(xid)) return _opMatch(i.ops, envelope.type)
      return false
    }
    // Data-track relation events (relation/link | relation/unlink):
    // Server has rotated so envelope.data = [subscribed-xid, other-xid].
    // Per-watcher we only emit if data[0] is in this watcher's records
    // (when both endpoints are in the identity's union the server sends
    // two events — one per perspective — so each watcher gets the
    // correctly-rotated copy).
    if (envelope.type === 'relation/link' || envelope.type === 'relation/unlink') {
      if (i.records?.length && Array.isArray(envelope.data) && envelope.data.length >= 2) {
        if (i.records.includes(envelope.data[0])) {
          return _opMatch(i.ops, envelope.type)
        }
      }
      return false
    }
    // the engine echoes the posted name, and normalizeInterest posts entityKey(name)
    if (envelope.type === 'entity/touched') {
      if (i.entities?.length) {
        return i.entities.includes(envelope.entity) && _pokeOpMatch(i.entityOps, envelope.operations)
      }
      return false
    }
    // the engine echoes the posted name, and normalizeInterest posts relationKey(name)
    if (envelope.type === 'relation/touched') {
      if (i.relations?.length) {
        return i.relations.includes(envelope.relation)
      }
      return false
    }
    return false
  }

  _pushEvent(event) {
    if (this._closed) return
    if (this._interest.actingSession && (event.before || event.after || event.changed)) {
      const { before: _b, after: _a, changed: _c, ...signal } = event
      event = signal
    }
    if (this._replaying && !event.fromBackfill) {
      this._hold({ event }); return
    }
    if (event.request && this._mutedRequests.has(event.request)) {
      // Consumed: drop the muted record entry so a second event with
      // the same request-id (rare) is not silently dropped.
      const t = this._mutedRequests.get(event.request)
      if (t) clearTimeout(t)
      this._mutedRequests.delete(event.request)
      return
    }
    if (event.ts && (!this._lastTs || event.ts > this._lastTs)) this._lastTs = event.ts
    for (const it of this._iterators) it.buf.push(event)
  }

  /** From a reconnect until its resumed sentinel, live events are held so none reaches the consumer ahead of the sentinel or the replay. */
  _beginResume() {
    if (this._closed || (this._replaying && this._resuming)) return
    if (this._replaying) { this._replaying.push({ resume: true }); return }
    this._replaying = []
    this._heldDropped = 0
    this._resuming = true
  }

  /** Ends a hold no resumed sentinel will end (the watch is refused or the stream died): what it held goes out now. */
  _endResume() {
    if (!this._replaying) return
    this._resuming = false
    this._release(null, new Set())
  }

  _pushSentinel(sentinel) {
    if (this._closed) return
    if (sentinel.type === 'connection/resumed' && this._resuming) {
      this._resuming = false
      if (this._canReplay()) this._replayGap(sentinel)
      else this._release(sentinel, new Set())
      return
    }
    if (this._replaying && sentinel.type !== 'session/ended') {
      this._hold({ sentinel }); return
    }
    if (sentinel.type === 'connection/resumed' && this._canReplay()) {
      this._replaying = []
      this._heldDropped = 0
      this._replayGap(sentinel)
      return
    }
    for (const it of this._iterators) it.buf.push(sentinel)
  }

  _canReplay() {
    return Boolean(this._backfill && this._lastTs && this._interest.records?.length)
  }

  /** Ends a hold: the resumed sentinel, then the live events held meanwhile that the replay did not already deliver. */
  _release(sentinel, replayed) {
    const held = this._replaying ?? []
    this._replaying = null
    if (this._closed) return
    if (sentinel) {
      const resumed = this._heldDropped ? { ...sentinel, heldDropped: this._heldDropped } : sentinel
      for (const it of this._iterators) it.buf.push(resumed)
    }
    for (const h of held) {
      if (h.resume) { if (sentinel) this._beginResume() }
      else if (h.sentinel) this._pushSentinel(h.sentinel)
      else if (!wasReplayed(replayed, h.event)) this._pushEvent(h.event)
    }
  }

  _hold(entry) {
    const held = this._replaying
    if (held.length >= Backfill.heldLimit) {
      const i = held.findIndex((h) => h.event)
      if (i >= 0) { held.splice(i, 1); this._heldDropped++ }
      else if (entry.event) { this._heldDropped++; return }
    }
    held.push(entry)
  }

  /** Pushes the record events missed since the last one seen, from /history, then the resumed sentinel, then the live events held meanwhile. One budget covers the whole replay — a stuck /history read never freezes the watch longer. */
  async _replayGap(sentinel) {
    const replayed = new Set()
    try {
      const from = this._lastTs
      const between = [from, new Date(Date.now() + BACKFILL_SKEW_MS).toISOString()]
      const records = this._interest.records
      const rows = []
      const deadline = Date.now() + Backfill.pageMs
      for (let i = 0; i < records.length; i += 8) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const batch = records.slice(i, i + 8).map((recordXid) =>
          this._mux._client.history.events({ between, track: 'entity', recordXid, limit: this._backfill.limit })
            .then((page) => { rows.push(...(page ?? [])) }, () => {}))
        let budgetTimer
        try {
          await Promise.race([
            Promise.all(batch),
            new Promise((r) => { budgetTimer = setTimeout(r, remaining) }),
          ])
        } finally {
          clearTimeout(budgetTimer)
        }
      }
      for (const row of rows) {
        const xid = row['record-xid'] ?? row.recordXid
        if (row.txid) replayed.add(`${xid}::t:${row.txid}`)
        if (row.ts) replayed.add(`${xid}::s:${row.ts}`)
      }
      for (const ev of foldHistory(rows, new Set(records), from)) {
        if (_opMatch(this._interest.ops, ev.type)) {
          if (ev.after) ev.after = this._mux._resolveAttrMap(ev.after)
          this._pushEvent(ev)
        }
      }
    } catch { /* history unavailable: the sentinel still says there was a gap */ }
    this._release(sentinel, replayed)
  }
}

const BACKFILL_SKEW_MS = 60 * 60 * 1000

/** Watch-backfill knobs: one budget for the whole replay (a stuck /history never freezes the watch longer) and the cap on events held while it runs. */
export const Backfill = { pageMs: 30000, heldLimit: 1000 }

function wasReplayed(replayed, ev) {
  if (!ev.record || !replayed.size) return false
  return (ev.txid && replayed.has(`${ev.record}::t:${ev.txid}`)) || replayed.has(`${ev.record}::s:${ev.ts}`)
}

/** Folds attribute-level /history rows, oldest first, into one record event per (record, op) after `from`, marked fromBackfill; the latest write supplies the values and provenance. */
export function foldHistory(rows, records, from) {
  const order = (r) => r.seq ?? 0
  const sorted = [...(rows ?? [])].reverse().sort((a, b) =>
    (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : order(a) - order(b)))
  const byKey = new Map()
  for (const row of sorted) {
    const xid = row['record-xid'] ?? row.recordXid
    if (!xid || !records.has(xid) || !(row.ts > from)) continue
    const type = `record/${row.op === 'change' ? 'update' : row.op}`
    const key = `${xid}::${type}`
    let ev = byKey.get(key)
    if (!ev) {
      ev = { type, record: xid, after: {}, fromBackfill: true }
      byKey.set(key, ev)
    }
    Object.assign(ev, {
      ts: row.ts, txid: row.txid,
      actor: wire(row, 'actor', 'actor-xid', 'actorXid'),
      request: wire(row, 'request', 'request-id', 'requestId'),
      scope: wire(row, 'scope', 'scope-xid', 'scopeXid'),
    })
    const attr = row['attribute-xid'] ?? row.attributeXid
    if (attr && attr !== '__delete__') ev.after[attr] = row.value
  }
  const out = [...byKey.values()].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
  for (const ev of out) if (ev.type === 'record/delete') delete ev.after
  return out
}

function wire(row, ...keys) {
  for (const k of keys) if (k in row) return row[k]
  return undefined
}

function _opMatch(ops, type) {
  if (!ops || !ops.length) return true
  const op = type.split('/')[1]
  return ops.includes(op)
}

// A poke names the operations it folded; absent (older engine) cannot narrow, so it matches.
function _pokeOpMatch(want, got) {
  if (!want?.length || !Array.isArray(got) || !got.length) return true
  const wanted = want.flatMap((o) => (o === 'change' ? ['insert', 'update'] : [o]))
  return got.some((o) => wanted.includes(o))
}

const INTEREST_KEYS = new Set(['records', 'actingSession', 'relations', 'relationXids', 'ops', 'entities', 'entityOps'])

const REFUSED_NAME_CODES = new Set(['UNKNOWN_ENTITY', 'ENTITY_NOT_READABLE', 'UNKNOWN_RELATION', 'RELATION_NOT_READABLE', 'INVALID_RELATION_NAME'])

/** True when an engine refusal names an entity or relation this interest holds. */
function namesRefused(interest, e) {
  if (e.relation == null && e.entity != null && interest.entities?.includes(e.entity)) return true
  return (interest.relations ?? []).some((r) => {
    if (r === e.relation) return true
    const [entity, label] = r.split('.')
    return entity === e.entity && (e.relation == null || label === e.relation)
  })
}

/** The engine's own entity-name form, so every spelling posts and matches as one name. */
export function entityKey(name) {
  return String(name).replace(/[\s_\-.$[\]{}#]+/g, '_').toLowerCase()
}

/** `entity.label` in the engine's form; a name the engine cannot split is left for it to refuse. */
export function relationKey(name) {
  const [, entity, label] = String(name).trim().match(/^(.*?)\s*(?:->|\.|\s-\s|-)\s*(.+)$/) ?? []
  return entity ? `${entityKey(entity)}.${entityKey(label)}` : name
}

function normalizeInterest(interest) {
  for (const k of Object.keys(interest ?? {})) {
    if (!INTEREST_KEYS.has(k)) {
      throw new WatchError(`unknown interest key "${k}"; known: ${[...INTEREST_KEYS].join(', ')}`, 'INVALID_INTEREST', { key: k })
    }
  }
  const out = {}
  if (interest?.records) {
    if (!Array.isArray(interest.records)) {
      throw new WatchError('interest.records must be an array', 'INVALID_INTEREST')
    }
    out.records = [...new Set(interest.records)]
  }
  if (interest?.actingSession) out.actingSession = String(interest.actingSession)
  // relations: relation NAMES ("Movie.actors") for the relation track.
  // Goes on the wire as {type:"relation", relations:[...]} and matches
  // server-emitted relation/touched events.
  if (interest?.relations) {
    if (!Array.isArray(interest.relations)) {
      throw new WatchError('interest.relations must be an array', 'INVALID_INTEREST')
    }
    out.relations = [...new Set(interest.relations.map(relationKey))]
  }
  // relationXids: relation XIDS used LOCALLY by the data-track matcher
  // for relation/link / relation/unlink envelopes. NOT on the wire —
  // those events fan out per record xid via i.records server-side, and
  // i.relationXids gates the local match.
  if (interest?.relationXids) {
    if (!Array.isArray(interest.relationXids)) {
      throw new WatchError('interest.relationXids must be an array', 'INVALID_INTEREST')
    }
    out.relationXids = [...new Set(interest.relationXids)]
  }
  if (interest?.ops) {
    if (!Array.isArray(interest.ops)) {
      throw new WatchError('interest.ops must be an array', 'INVALID_INTEREST')
    }
    out.ops = [...new Set(interest.ops)]
  }
  if (interest?.entities) {
    if (!Array.isArray(interest.entities)) {
      throw new WatchError('interest.entities must be an array', 'INVALID_INTEREST')
    }
    out.entities = [...new Set(interest.entities.map(entityKey))]
  }
  if (interest?.entityOps) {
    if (!Array.isArray(interest.entityOps)) {
      throw new WatchError('interest.entityOps must be an array', 'INVALID_INTEREST')
    }
    out.entityOps = [...new Set(interest.entityOps)]
  }
  if (!out.records?.length
      && !out.relations?.length
      && !out.relationXids?.length
      && !out.entities?.length
      && !out.actingSession) {
    throw new WatchError(
      'watch() requires at least one of: interest.records, interest.entities, interest.relations, interest.relationXids',
      'EMPTY_INTEREST'
    )
  }
  return out
}

// ============================================================================
// SchemaWatch — separate stream of deploy events
// ============================================================================

/** Stream of `{ type: 'schema/changed' }`, one per deploy or destroy. */
export class SchemaWatch {
  constructor(mux) {
    this._mux = mux
    this._closed = false
    this._buf = new CoalesceBuffer({ mode: 'lossless', size: 32 })
    this.interest = {}
    this._subscribed = new Promise((resolve) => { this._markSubscribed = resolve })
    mux.register(this)
  }

  get closed() { return this._closed }

  /** Resolves once the engine streams model notices to this client. */
  subscribed() { return this._subscribed }

  close() {
    if (this._closed) return
    this._closed = true
    this._markSubscribed()
    this._buf.close()
    this._mux.unregister(this)
  }

  get events() {
    const self = this
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() { return self._buf.next() },
          async return() { self.close(); return { done: true } },
        }
      },
    }
  }

  _matches() { return false }
  _pushEvent() {}
  _pushSentinel(sentinel) {
    if (!this._closed && sentinel.type === 'schema/changed') this._buf.push(sentinel)
  }
}

// ============================================================================
// Public factory — wired onto the client in index.js
// ============================================================================

/**
 * Get (or lazily create) the shared multiplexer for a client.
 * @private
 */
export function getMultiplexer(client) {
  if (!client.__watchMux) {
    client.__watchMux = new WatchMultiplexer(client, {
      schema: client._schemaEnabled !== false,
      // Honor the client-level keepAlive flag set in createClient. Eager
      // SSE open + no teardown on empty-watch windows.
      keepAlive: client._keepAlive === true,
    })
  }
  return client.__watchMux
}

/** Create a new Watch on this client. */
export function watch(client, interest, opts) {
  const mux = getMultiplexer(client)
  return new Watch(mux, interest, opts)
}

/** Create a new SchemaWatch on this client. */
export function watchSchema(client) {
  const mux = getMultiplexer(client)
  return new SchemaWatch(mux)
}
