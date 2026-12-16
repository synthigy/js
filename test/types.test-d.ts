// Type-conformance gate for the hand-written core library (src/index.js +
// src/index.d.ts). These two files are maintained in parallel with nothing
// else forcing them to agree — this file is that check. `tsc --noEmit` here
// fails if the public type contract drifts (a re-added dead field, a resurrected
// removed op, a changed watch-event shape). Run via `npm run typecheck`.
//
// `satisfies` asserts a type without creating an unused binding; `@ts-expect-error`
// asserts that something is (still) NOT part of the surface.

import {
  connect, disconnect, getClient,
  search, sync, watch, sqlTemplate, op as opBuilders,
  delete as del, typedOp, decodeOperationResult,
} from '../src/index.js'
import type {
  SynthigyClient, RecordEvent, RelationEvent, LoginStore, PendingLogin, Operation,
} from '../src/index.js'
import * as sdk from '../src/index.js'

// ── single-client layer ────────────────────────────────────────────────────
const client = connect({ endpoint: 'http://x', token: '' })
client satisfies SynthigyClient
disconnect satisfies () => void
getClient() satisfies SynthigyClient | null

// bare verbs exist and are callable (the imports above already assert existence)
void search
void sync
void sqlTemplate
del satisfies (...a: any[]) => unknown   // `delete` is exported under its reserved-word key

// ── removed ops must STAY removed (aggregate op deprecated → sqlTemplate/XSQL) ──
// @ts-expect-error count() was removed from the SDK
sdk.count
// @ts-expect-error aggregate() was removed from the SDK
sdk.aggregate

// ── watch event contract ────────────────────────────────────────────────────
async function watchContract() {
  const w = watch({ records: ['x'] })
  for await (const ev of w.events) {
    if (ev.type === 'record/update') {
      ev satisfies RecordEvent
      ev.record satisfies string
      ev.after satisfies Record<string, unknown> | undefined
      ev.changed satisfies string[] | undefined
      // @ts-expect-error `entity` was removed from watch record events (dead field)
      ev.entity
      // @ts-expect-error record events carry no `data` tuple
      ev.data satisfies [string, string]
    }
    if (ev.type === 'relation/link') {
      ev satisfies RelationEvent
      ev.data satisfies [string, string]
    }
  }
}
void watchContract

// ── login: the store is user-implementable, the namespace is on the client ──
sdk.login satisfies () => SynthigyClient['login']
new sdk.MemoryLoginStore() satisfies LoginStore
new sdk.MemoryLoginStore({ ttlMs: 1000 }) satisfies LoginStore

// A hand-rolled store — sync or async, both must satisfy the interface.
const asyncStore: LoginStore = {
  async put(_state: string, _login: PendingLogin) {},
  async take(_state: string) { return null },
}
void asyncStore

async function loginContract() {
  const c = connect({ endpoint: 'http://x', clientId: 'a', clientSecret: 'b' })
  const { url } = await c.login.start({ redirectUri: 'http://app/cb' })
  url satisfies string
  const out = await c.login.complete({ code: 'c', state: 's', redirectUri: 'http://app/cb' })
  out.user.xid satisfies string | null
  out.user.scopes satisfies string[]
  out.returnTo satisfies string
  await c.login.cancel('s') satisfies { returnTo: string } | null
}
void loginContract

// error fields the runtime sets are typed — branch on them without a cast
function errorContract(e: unknown) {
  if (e instanceof sdk.SynthigyError) {
    e.retryable satisfies boolean
    e.category satisfies 'auth' | 'iam' | 'validation' | 'not_found' | 'conflict' | 'rate_limit' | 'network' | 'internal'
    e.hint satisfies string | undefined
    e.rule satisfies string | undefined
    e.doc satisfies string | undefined
    e.attribute satisfies string | undefined
    e.status satisfies number | undefined
    e.requestId satisfies string | undefined
  }
}
void errorContract

// a failed exec result is typed with the wire error's fields, and builds a SynthigyError as is
async function execErrorContract(c: SynthigyClient) {
  const [r] = await c.exec([])
  if (!r.ok) {
    r.error.rule satisfies string | undefined
    r.error.doc satisfies string | undefined
    r.error.attribute satisfies string | undefined
    new sdk.SynthigyError(r.error.message, r.error.code, r.error.details, r.error) satisfies sdk.SynthigyError
  }
}
void execErrorContract

// a rejected watch carries the error that refused it beside the reason
function rejectedContract(ev: sdk.WatchSentinel) {
  if (ev.type === 'subscription/rejected') {
    ev.reason satisfies string
    ev.error satisfies sdk.SynthigyError | Error | undefined
    if (ev.error instanceof sdk.SynthigyError) ev.error.code satisfies string
  }
}
void rejectedContract

// a session that ended, or lost records, says so with the engine's code
function sessionContract(ev: sdk.WatchSentinel) {
  if (ev.type === 'session/ended' || ev.type === 'records/unreadable') {
    ev.sid satisfies string
    ev.code satisfies string
    ev.records satisfies string[]
  }
}
void sessionContract

// sync/stack carry one record OR a list (bulk import), on the client, the
// module-level mirrors and the batch op builders alike.
async function bulkWriteContract(c: SynthigyClient) {
  await c.sync('movie', { title: 'A' })
  await c.sync('movie', [{ title: 'A' }, { title: 'B' }])
  await c.stack('movie', [{ xid: 'a' }], { returning: true })
  await sync('movie', [{ title: 'A' }])
  opBuilders.sync('movie', [{ title: 'A' }]) satisfies Operation
  opBuilders.stack('movie', { xid: 'a' }, true) satisfies Operation
}
void bulkWriteContract

// ── ops as data: keyed exec and execOp type through the generic ──────────────
async function keyedExecContract(c: SynthigyClient) {
  const rows = typedOp<{ xid: string }[]>(opBuilders.search('movie', undefined, {}), 'search')
  const one  = typedOp<{ xid: string } | null>(opBuilders.get('movie', { xid: 'x' }, {}), 'get')
  const w    = typedOp<{ count: number }>(opBuilders.stack('movie', { title: 'A' }), 'raw')
  const r = await c.exec({ rows, one, w, raw: opBuilders.search('movie', undefined, {}) })
  r.rows satisfies { xid: string }[] | sdk.SynthigyError
  r.one satisfies { xid: string } | null | sdk.SynthigyError
  r.w satisfies { count: number } | sdk.SynthigyError
  r.raw satisfies import('../src/index.js').OperationResult
  const out = await c.execOp(rows)
  out satisfies { xid: string }[]
  await c.exec({ rows }, { throwOnError: true })
  decodeOperationResult({ ok: true, data: null }, 'get') satisfies unknown
}
void keyedExecContract

// ── files contract ─────────────────────────────────────────────────────────
async function filesContract(c: SynthigyClient) {
  const f = await c.files.put('/site/img/logo.png', new Blob(['x']))
  f.hash satisfies string
  f.public satisfies boolean
  f.folder satisfies { xid: string; name?: string; path?: string } | null
  await c.files.put(f, 'v2', { ifMatch: f })
  await c.files.put({ name: 'scan.pdf' }, new Uint8Array([1]))
  const blob = await c.files.download(f.xid)
  blob satisfies Blob | null
  const text = await c.files.download('/site/img/logo.png', { as: 'text', range: [0, 9] })
  text satisfies string | null
  const buf = await c.files.download(f.xid, { as: 'arrayBuffer' })
  buf satisfies ArrayBuffer | null
  ;(await c.files.info('/site/img/logo.png'))?.xid satisfies string | undefined
  const { files, folders } = await c.files.list('/site/img/', { q: 'logo', limit: 10 })
  files satisfies import('../src/index.js').FileInfo[]
  folders[0]?.writable satisfies boolean | undefined
  const { results, truncated } = await c.files.search('site logo', { folder: '/site/', limit: 20 })
  truncated satisfies boolean
  for (const r of results) {
    if (r.type === 'file') r.path satisfies string | null
    else r.writable satisfies boolean
  }
  await c.files.list(null)
  await c.files.list()
  c.files.url(f) satisfies string
  c.files.url('/site/img/logo.png', { inline: true }) satisfies string
  f.uploaded_by?.name satisfies string | null | undefined
  ;(await c.files.versions(f.xid))[0]?.current satisfies boolean | undefined
  const [v] = await c.files.versions(f.xid)
  if (v) { await c.files.download(f.xid, { version: v }); await c.files.restore(f.xid, v.id) }
  const d = await c.files.folder('/site/', { public: true, cache: 3600 })
  d.writable satisfies boolean
  await c.files.move('/site/img/logo.png', '/site/brand/')
  await c.files.share(d, 'write', { users: ['U'] })
  ;(await c.files.access(d)).write.users satisfies { xid: string; name: string | null }[]
  const { url, revoke } = await c.files.objectUrl(f)
  url satisfies string
  revoke()
  ;(await c.files.serve(f, new Request('http://bff/x'))) satisfies Response
  await c.files.delete('/site/brand/')
  // @ts-expect-error access is read, write or delete
  await c.files.share(d, 'own', { users: ['U'] })
  // @ts-expect-error put needs a target
  await c.files.put(42, 'x')
}
void filesContract

// ── sessions, history rows, live-query options ────────────────────────────
// @ts-expect-error createSession was removed: a session comes from the login
client.createSession('U')
// @ts-expect-error the bare verb went with it
void sdk.createSession

async function historyContract(c: SynthigyClient) {
  const [e] = await c.history.events({ recordXid: 'X' })
  e['record-xid'] satisfies string | undefined
  e['attribute-xid'] satisfies string | undefined
  e.actor satisfies string | null
  e.request satisfies string | null
  e.seq satisfies number
  // @ts-expect-error the camelCase names were never on the wire
  void e.recordXid
}
void historyContract

async function liveContract(c: SynthigyClient) {
  const q = c.watchQuery('movie', {}, ['xid'], { entityOps: ['insert', 'update'] })
  await q.ready()
  c.watch({ records: ['X'], entities: ['movie'], entityOps: ['insert'], relationXids: ['R'] })
  const s = c.watchSchema()
  await s.subscribed()
  s.closed satisfies boolean
  q.closed satisfies boolean
  // @ts-expect-error a live query re-reads on every change: no backpressure to set
  c.watchQuery('movie', {}, ['xid'], { backpressure: 'lossless' })
  c.watchSqlTemplate("SELECT 1", {}, { entities: ["movie"] }).closed satisfies boolean
  // @ts-expect-error an unknown interest key is refused
  c.watch({ records: ['X'], operations: ['update'] })
}
void liveContract
