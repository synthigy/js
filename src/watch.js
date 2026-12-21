/** `client.watch()` and `client.watchSchema()`: live record events over one shared stream. */

export class WatchError extends Error {
  constructor(message, code, details) {
    super(message)
    this.name = 'WatchError'
    this.code = code
    this.details = details
  }
}

/** Attribute xid to name map from `client.schema()`, one per client. @private */
class SchemaResolver {
  constructor(client) {
    this._client = client
    this._loaded = false
    this._loading = null              // in-flight promise; coalesces concurrent waiters
    this._attrXidToName = new Map()   // 'JAN1Rh8…' → 'title'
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
      const schema = await this._client.schema()
      const attr = new Map()
      for (const entity of Object.values(schema?.entities ?? {})) {
        for (const [attrName, attrXid] of Object.entries(entity?.xids?.attributes ?? {})) {
          if (attrXid) attr.set(String(attrXid), attrName)
        }
      }
      this._attrXidToName = attr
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
}

const RETRY_MAX_MS = 30000

/** A subscription set the engine never applied: busy, unreachable or failing on its side. */
const isRetryableSet = (e) => e?.code === 'SERVER_BUSY' || e?.code === 'NETWORK_ERROR' || e?.retryable === true || e?.status >= 500

const SENTINELS = new Set(['connection/resumed', 'session/ended', 'records/unreadable', 'schema/changed', 'subscription/rejected', 'paused'])
const isKept = (ev) => ev.fromBackfill || SENTINELS.has(ev.type)

/** Default caps: coalesce counts only link events (records and touched names fold), lossless counts every live event. */
export const COALESCE_CAP = 10000
export const LOSSLESS_SIZE = 100

/** Per-iterator event queue: `coalesce` keeps one pending entry per record or touched name and says paused past the cap of other events; `lossless` says paused on overflow. @private */
export class CoalesceBuffer {
  constructor({ mode = 'coalesce', size } = {}) {
    this._mode = mode
    this._size = size ?? (mode === 'coalesce' ? COALESCE_CAP : LOSSLESS_SIZE)
    this._slots = []
    this._head = 0
    this._byRecord = new Map()
    this._byName = new Map()
    this._dead = new Map()          // record → its pending delete with a newer life queued behind it
    this._count = 0
    this._waiters = []
    this._closed = false
    this._paused = false
  }

  _counts(ev) {
    if (isKept(ev)) return false
    if (this._mode === 'lossless') return true
    const t = ev.type ?? ''
    return !(t.startsWith('record/') || t.endsWith('/touched'))
  }

  push(ev) {
    if (this._closed) return
    const t = ev.type ?? ''
    if (this._mode === 'coalesce') {
      if (t === 'entity/touched' || t === 'relation/touched') {
        const name = `${t} ${t === 'entity/touched' ? ev.entity : ev.relation}`
        const slot = this._byName.get(name)
        if (slot) slot.ev = ev
        else this._byName.set(name, this._append(ev))
        return this._wake()
      }
      if (t.startsWith('record/') && !ev.fromBackfill) {
        const slot = this._byRecord.get(ev.record)
        const prev = slot?.ev
        if (prev && !prev.fromBackfill && prev.type !== 'record/delete' && (t === 'record/delete' || t === 'record/update')) {
          const dead = this._dead.get(ev.record)
          this._dead.delete(ev.record)
          if (t === 'record/delete' && dead && !dead.gone) {
            slot.gone = true
            dead.ev = ev
            this._byRecord.set(ev.record, dead)
          } else if (t === 'record/delete') {
            slot.ev = ev
          } else {
            if (dead) this._dead.set(ev.record, dead)
            slot.ev = mergeUpdate(prev, ev)
          }
          return this._wake()
        }
      }
    }
    if (this._counts(ev)) {
      if (this._count >= this._size) {
        if (!this._paused) {
          this._paused = true
          this._append({ type: 'paused' })
          this._wake()
        }
        return                                                   // already paused; drop silently
      }
      this._paused = false
    }
    this._append(ev)
    this._wake()
  }

  _append(ev) {
    const slot = { ev, gone: false }
    if (this._mode === 'coalesce' && ev.type?.startsWith('record/')) {
      const prev = this._byRecord.get(ev.record)
      if (ev.fromBackfill) this._dead.delete(ev.record)
      else if (prev && !prev.gone && prev.ev.type === 'record/delete') this._dead.set(ev.record, prev)
      this._byRecord.set(ev.record, slot)
    }
    if (this._counts(ev)) this._count++
    this._slots.push(slot)
    return slot
  }

  _take() {
    while (this._head < this._slots.length) {
      const slot = this._slots[this._head]
      this._slots[this._head++] = undefined
      if (slot.gone) continue
      slot.gone = true
      const ev = slot.ev
      if (this._counts(ev)) this._count--
      if (this._byRecord.get(ev.record) === slot) this._byRecord.delete(ev.record)
      if (this._dead.get(ev.record) === slot) this._dead.delete(ev.record)
      if (ev.type?.endsWith('/touched')) this._byName.delete(`${ev.type} ${ev.type === 'entity/touched' ? ev.entity : ev.relation}`)
      if (this._head === this._slots.length) { this._slots = []; this._head = 0 }
      else if (this._head > 1024 && this._head * 2 > this._slots.length) { this._slots = this._slots.slice(this._head); this._head = 0 }
      return ev
    }
    return undefined
  }

  /** The newest pending event, or undefined. */
  last() {
    for (let i = this._slots.length - 1; i >= this._head; i--) if (!this._slots[i].gone) return this._slots[i].ev
    return undefined
  }

  async next() {
    const ev = this._take()
    if (ev) return { value: ev, done: false }
    if (this._closed) return { done: true }
    return new Promise((resolve) => this._waiters.push(resolve))
  }

  close() {
    this._closed = true
    for (const w of this._waiters) w({ done: true })
    this._waiters = []
  }

  _wake() {
    while (this._waiters.length) {
      const ev = this._take()
      if (!ev) return
      this._waiters.shift()({ value: ev, done: false })
    }
  }
}

function mergeUpdate(prev, ev) {
  const merged = {
    ...ev,
    type: prev.type,
    after: prev.after && ev.after ? { ...prev.after, ...ev.after } : (ev.after ?? prev.after),
    changed: unionChanged(prev.changed, ev.changed),
    merged: true,
  }
  if (prev.type === 'record/insert') delete merged.before
  else merged.before = prev.before ?? ev.before
  return merged
}

function unionChanged(a, b) {
  if (!a) return b
  if (!b) return a
  const set = new Set(a)
  for (const x of b) set.add(x)
  return [...set]
}

/** One client's stream, watches and subscription union. @private */
export class WatchMultiplexer {
  constructor(client, { schema = true, keepAlive = false } = {}) {
    this._client = client
    this._wantSchema = schema
    this._keepAlive = keepAlive
    this._watches = new Set()
    this._sseAbort = null
    this._ssePromise = null
    this._flushScheduled = false
    this._flushInflight = null        // promise chain — serialize POSTs
    this._afterFlush = []
    this._lastUnion = null            // for change detection
    this._retryTimer = null
    this._retries = 0
    this._sseEverOpened = false
    this._resolver = schema ? new SchemaResolver(client) : null
    if (this._resolver) this._resolver.ensureLoaded().catch(() => {})
    if (this._keepAlive) this._ensureSseOpen()
  }

  /** Internal — the SchemaResolver feeding event name resolution. */
  get resolver() { return this._resolver }

  register(watch) {
    this._watches.add(watch)
    this._ensureSseOpen()
    // before the first sse/open the flush waits for that frame: posting earlier races stream creation
    if (this._sseEverOpened) this._scheduleFlush()
  }

  unregister(watch) {
    if (!this._watches.delete(watch)) return
    this._scheduleFlush()
    if (this._watches.size === 0 && !this._keepAlive) this._closeSse()
  }

  /** Close every watch, release keepAlive and close the stream; `client.close()` calls it. */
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
      // serialize posts: an older, smaller union must never land last
      const next = (this._flushInflight ?? Promise.resolve()).then(
        () => this._flush(),
        () => this._flush(),
      )
      this._flushInflight = next
      next.then(() => { this._retries = 0 }, (e) => {
        if (isRetryableSet(e) && this._watches.size) return this._retrySoon(e)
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

  /** Resends the union after a backoff; a refused set never ran, so it is safe to send again. */
  _retrySoon(e) {
    if (this._retryTimer) return
    const hinted = Number.parseInt(e?._retryAfter, 10) * 1000
    const base = Math.min(RETRY_MAX_MS, hinted > 0 ? hinted : 500 * 2 ** this._retries)
    this._retries++
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null
      if (this._watches.size) this._scheduleFlush()
    }, base / 2 + Math.random() * base)
  }

  async _flush() {
    const covered = [...this._watches]
    let posted = true
    try {
      posted = await this._postUnion()
    } catch (e) {
      if (isRetryableSet(e)) posted = false
      throw e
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
    clearTimeout(this._retryTimer)
    this._retryTimer = null
    this._retries = 0
    if (this._sseAbort) {
      // abort in a microtask: Node's abort() can surface AbortError synchronously through listeners
      const ac = this._sseAbort
      queueMicrotask(() => { try { ac.abort() } catch { /* ignore */ } })
    }
    this._sseAbort = null
    this._ssePromise = null
    this._lastUnion = null
    this._streamId = null
    this._sseEverOpened = false
  }

  /** The long-lived reader on `client.listen()`; every new stream gets the union again. */
  async _runSse(signal) {
    let firstSession = true
    let dropped = null
    const debug = typeof process !== 'undefined' && process.env?.SDK_DEBUG
    for (;;) {
      if (signal.aborted) return
      try {
        if (debug) console.log('[sdk-sse] OPEN', { watches: this._watches.size })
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
          // the first post of a stream waits for this frame: earlier posts race stream creation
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

  /** A channel envelope in the public event shape, with attribute names resolved. */
  async _shape(env) {
    const [track, op] = env.type.split('/')
    if (env.type === 'entity/touched') {
      return { type: env.type, entity: env.entity, ts: env.ts }
    }
    if (env.type === 'relation/touched') {
      return { type: env.type, relation: env.relation, ts: env.ts }
    }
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
      if (env.merged) out.merged = true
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
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

/** Live subscription handle returned by `client.watch()`; each `for await` gets its own iterator. */
export class Watch {
  constructor(mux, interest, { backpressure = 'coalesce', bufferSize, signal, backfill = false, backfillLimit = 1000 } = {}) {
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
      if (signal.aborted) { this._closed = true; this._markSubscribed(); return }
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

  /** Drop the next event carrying this request id (a write already applied locally); expires after `ttlMs`. */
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
    // the server rotates relation events: data[0] is the subscribed endpoint, one copy per perspective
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

const INTEREST_KEYS = new Set(['records', 'actingSession', 'relations', 'ops', 'entities', 'entityOps'])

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
  // relation names go on the wire as the relation track
  if (interest?.relations) {
    if (!Array.isArray(interest.relations)) {
      throw new WatchError('interest.relations must be an array', 'INVALID_INTEREST')
    }
    out.relations = [...new Set(interest.relations.map(relationKey))]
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
      && !out.entities?.length
      && !out.actingSession) {
    throw new WatchError(
      'watch() requires at least one of: interest.records, interest.entities, interest.relations, interest.actingSession',
      'EMPTY_INTEREST'
    )
  }
  return out
}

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

/** The client's shared multiplexer, created on first use. */
export function getMultiplexer(client) {
  if (!client.__watchMux) {
    client.__watchMux = new WatchMultiplexer(client, { keepAlive: client._keepAlive === true })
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
