# Changelog

All notable changes to `@synthigy/sdk`. Follows [semver](https://semver.org).
Pre-1.0: breaking changes can land on minor bumps.

## 0.7.1

### Breaking
- **`relationXids` is gone from the watch interest** (it now throws `INVALID_INTEREST`). It was never sent nor
  matched, so a watch on it alone delivered nothing; watch relations by name with `relations`.

### Added
- `listen()` heartbeat: it POSTs `/data/subscription/ping` every 120 s per open stream and treats 60 s without a byte (keepalives count), or a ping answered 404/401, as a dead stream: it closes and reconnects with the usual backoff. An engine with the ping endpoint then keeps the stream open without its 15-minute forced close.
- Record events carry `merged: true` when the engine or the client folded several updates of one record into
  one (first `before`, last `after`). `lossless` now means nothing that reached the client is dropped.
- A watch whose subscribe the engine turns away as busy (`SERVER_BUSY`), or cannot reach, resends it with backoff
  (Retry-After, else 0.5 s doubling to 30 s, jittered) until it lands or the watch closes; `subscribed()` resolves
  then. Only refusals that would fail again end the watch with `subscription/rejected`.
- Data calls (`exec` and every verb built on it) take `{ signal }` to abort; a write already sent may still have run.

### Changed
- The source is split by job (client, errors, tokens, sse, subscriptions, files, history, ops, selection, tree,
  filters, ids); the package entry point and every export are unchanged. The verbs (`search`, `get`, `sync`, …)
  now build their wire ops with `op.*`, so `op`, `exec` and the verbs cannot drift apart.

### Fixed
- `listen()` backs off when a stream closes at once without an error; before, it reconnected in a tight loop.
  An abort during the backoff now ends it at once instead of after the wait.
- SSE frames separated by CRLF are delivered.
- A 401 on a streamed upload is returned as `UNAUTHORIZED` instead of replaying the spent stream (a misleading
  `NETWORK_ERROR`); resend with a fresh stream.
- A token minted before a `clear()` no longer overwrites the newer token; a token response without
  `access_token` is refused instead of cached.
- Browser login: a silent renewal that lands after `removeUser()` no longer signs the user back in.
- `login.complete` without a `code` refuses before using up the login state; a cancelled callback goes to `login.cancel`.
- Request ids no longer use Node's `Buffer`: in a browser without a polyfilling bundler every request threw. Request
  and stream ids now come from `crypto.getRandomValues` (works on plain-HTTP pages too); request ids are 16 hex chars.
- Streamed uploads (`ReadableStream`, async iterable) in browsers: Firefox stored the text `[object ReadableStream]`
  as the file, Chrome refused the request over HTTP/1.1. Browsers now buffer the stream and send it whole; Node and
  Deno still stream.
- Login on a plain-HTTP page throws `INSECURE_CONTEXT` (category `auth`) instead of a TypeError from `crypto.subtle`.
- Node 20.3 or later is required (`AbortSignal.any`, used for `{ signal }` together with the client `timeout`).
- `get()` returns `null` for a missing record (it could return `undefined`), as the types say.
- A live query or live aggregate (`watchQuery`, `watchSqlTemplate`, generated `watchList`) whose `events` nobody
  reads no longer keeps every change forever: it holds up to 1000 unread events, then one `paused`; `list()` and
  `value` stay current. Reconnects (one per 15-minute stream) leave a single unread `connection/resumed`.
  Unread `result/changed` events of a live aggregate fold into one (first `before`, latest `after`).
- A watch created with an already-aborted `signal` resolves `subscribed()` instead of hanging.
- A watch (`backpressure: 'coalesce'`, the default) no longer drops events when the reader falls behind: it
  dropped the oldest past 100 unread (a reader doing 5 ms of work per event saw 101-102 of 300 updated records).
  Record events now fold to one pending event per record, at its first position, with the newest state;
  `entity/touched` and `relation/touched` fold to one per name. Links and unlinks stay in order, never merged;
  past `bufferSize` of them (now 10000 by default in coalesce mode, 100 in lossless) the watch sends one `paused`
  and drops further ones until the reader catches up. Push and pop are O(1).
- `watchQuery.xsql` without `opts.entity` throws `WatchError` `INVALID_INTEREST` instead of a plain `Error`.

- **The default `coalesce` buffer is bounded.** A consumer that stops reading now leaves at most `bufferSize` live events queued (default 100) and the oldest goes (replaced in 0.7.0 by one entry per record and a `paused` past the cap); before, only `sliding` (removed in this release) and `lossless` were bounded, so the default grew without limit. Replayed history (`fromBackfill`) and sentinels are never dropped and do not count against the size.

## 0.7.0

### Added
- `history.since({ seq })`: rows after a `seq`. Page history by passing the last row's `seq` (0 to start); the engine ends each
  page on a whole change, so no row is skipped or repeated. Needs an engine with `seq` on `since`.

### Breaking
- **Acting is session-only: `actingAs` is now `actingSession`, and its value is a session id.** The user is the
  session's, so no user id is passed. `/data` sends `acting_sid`, `/files` sends `X-Acting-Session`, and a watch
  can carry `actingSession` in its interest (the engine checks the session and that it may read the records when
  the watch subscribes; events then carry no row values, so re-read them with the same `actingSession`).
  `NOT_TRUSTED` is gone, and the client setting `trusted` no longer exists: any confidential client may act.
  New error codes, category `auth`: `SESSION_NOT_FOUND`, `SESSION_INACTIVE`, `SESSION_CLIENT_MISMATCH`,
  `RECORD_NOT_READABLE`, `USER_TOKEN_FORBIDDEN`, `TARGET_FORBIDDEN`.
- **`whoami().client.trusted` is now `client.may_act`.**
- **No `createSession`.** A session comes from the login (`login.complete()` returns `user.sid`); seeding one needs a
  SUPERUSER client, which belongs in a test or example harness, not the SDK.
- **`files.folders.share` with a user or group that does not exist is refused** with `UNKNOWN_GRANTEE`
  (category `validation`); before, the engine created an empty user for an unknown id.
- **A watch interest with an unknown key throws `INVALID_INTEREST`**, naming the key. Before, `{ operations: [...] }`
  was dropped silently and the watch saw every operation.
- **A failed connection or a timeout is a `SynthigyError` with code `NETWORK_ERROR`** (category `network`, the original
  error in `cause`). Before, `fetch` rejections reached the caller raw (`TypeError: fetch failed`, a timeout
  `DOMException`). Only a failure before the request left (refused connection, DNS, connect timeout) is `retryable`; a reset or a
  timeout is not, since the write may have run. The
  caller's own abort is still an `AbortError`.
- **`HistoryEvent` typings follow the wire:** `record-xid`, `attribute-xid`, `entity-xid`, `actor`, `request`,
  `scope`, `seq`, `track`, `via-client`, `tenant-xid`, and for relations `relation-xid`, `from-xid`, `to-xid`. The
  camelCase names were never sent.
- **Watch entity names are posted and echoed in the engine's form** (lowercase, separators as `_`): a watch on
  `'Movie'` sees `entity/touched` with `entity: 'movie'`. Two spellings of one entity no longer starve each other.
  Relation names likewise: `'Movie -> Actors'` is posted and echoed as `'movie.actors'`.
- **`watchQuery`, `watchQuery.xsql` and `watchSqlTemplate` opts declare only `signal`** (plus their own keys).
  `backpressure`, `bufferSize` and `backfill` were accepted and ignored there: a live query re-reads on every change.
- **`backpressure: 'sliding'` is removed.** `watch` accepts `'coalesce'` (default) or `'lossless'`; any other
  value throws a `TypeError`.

### Added
- **`watchQuery` takes `entityOps`** (default `['insert']`). `['insert', 'update']` also catches a row that an update
  brings into the filter; every update on the entity then re-runs the query.
- **Ops as data + keyed `exec`.** Every generated method has a sibling builder on `NS.op` (`Movie.op.list(p)`,
  `Dashboard.op.stats()`, and the schema writes `Movie.op.stack(data)` / `.sync` / `.delete`) returning a `TypedOp`
  (`typedOp(wireOp, unwrap)`); the method now runs it through `client.execOp`. `exec({ alias: op })` takes a map,
  sends ONE request in key order (the engine runs writes in list order) and returns `{ alias: result }`; a failed op
  is a `SynthigyError` value in its slot, `{ throwOnError: true }` throws the first. The array form is unchanged.
  `@batch` is now redundant.
- **`login.complete()` returns `user.sid`**, the login session's id, read from the access token.
- **An acting watch may hold no records.** `actingSession` alone is a valid interest, so `watchQuery` under a session opens over an empty result, and one that loses every record stays open, quiet until `refresh()` or a reconnect.

### Fixed
- A backfill watch that reconnects again while a replay is still running now replays that second gap too: events from the new connection wait for its `connection/resumed`, and the second replay starts at the last event before the second drop. Before, a live event arriving just ahead of the second `connection/resumed` moved the replay start past the gap.
- **`connection/resumed` comes after the subscription is posted again.** It used to come first, so a write made the
  moment the consumer saw it could be lost. Live events that arrive in between are held and follow the sentinel.
- **A backfill replay carries the provenance and the latest value.** Replayed events read `actor`, `request` and
  `scope` from the wire keys (they were always empty), and several writes to one attribute in the gap replay as the
  last one, not the first.
- **Coalescing keeps a record's lifecycle.** An insert followed by updates stays an insert, with the merged `after`;
  an insert after a delete of the same xid is no longer dropped, so a re-created record no longer looks deleted.
- **`schema/changed` fires.** `listen()` gives a frame without a `type` its SSE event name, so the engine's
  `runtime-model` notices reach the watch layer; one deploy or destroy is announced once. `watchSchema()` now opens
  the stream and subscribes to model notices (it never did).
- **Parallel first calls share one token request**, per audience, for client credentials and under a supervising
  parent.
- **A row that enters a live query's window is read once more** after the engine holds its subscription, so a write
  made right after it appeared is not missed.
- **An entity or relation the engine refuses rejects only the watch that names it.** That watch gets
  `subscription/rejected` and closes (a live query ends with it, `closed` true); the other watches keep running. Before,
  one bad name refused the whole subscription for every watch on the client. Needs an engine that names the entity in
  subscription errors.
- **The entity track sends its `operations`**; the default live query is woken by inserts only, on the wire too.
- **A deploy that was in progress when the stream dropped is announced on reconnect**, and later deploys are
  announced again (a lost `idle` notice silenced them).
- **A reconnect no longer waits behind a POST stuck on the dropped stream**, and only watches that were open before
  the reconnect hear `connection/resumed`.
- **A closed live query never reads again.** Its pending refresh after a window grew is dropped.
- **`QueryWatch` and `SqlTemplateWatch` have `closed`.**
- **Docs:** the `watchQuery` example in WATCH.md uses `watchQuery.xsql`, the WIRE-FORMAT slice example names its
  member with `args` (and warns that a member without args detaches them all), the default key format is snake_case,
  and the `query()` get example names its entity.
- **`session/ended` is no longer lost during a backfill replay.** A session end that came in while a `{ backfill: true }` replay was running was held, then discarded when the end closed the watch, so the stream finished with no `session/ended` (sid and code). It is now delivered at once and is always the last event; a `connection/resumed` from the replay no longer follows it.
- **`WatchSentinel` types `session/ended` and `records/unreadable`.** The watch has emitted both since acting went session-only; `index.d.ts` did not list them, so a `switch` over `ev.type` could not name them.
- **The default `coalesce` buffer is bounded.** A consumer that stops reading now leaves at most `bufferSize` live events queued (default 100) and the oldest goes; before, only `sliding` (removed in this release) and `lossless` were bounded, so the default grew without limit. Replayed history (`fromBackfill`) and sentinels are never dropped and do not count against the size.
- **A paused `lossless` buffer keeps sentinels and replayed history.** Past `bufferSize` it dropped every event, so `schema/changed`, `connection/resumed`, `subscription/rejected`, `session/ended` and `fromBackfill` events were lost; they now always queue and do not count against the size.
- **A `subscription/rejected` that arrives while a watch waits for `connection/resumed` is delivered.** A refusal that closed the watch, or a stream that failed for good, left it held for a resumed sentinel that never came (and the watch held every later event).
- **A watch opened between a drop and the reconnect no longer hears `connection/resumed`**; only watches open when the stream dropped do.
- **`refresh()` on a closed live query does not read.**

## 0.5.2

### Fixed
- **Live data backfill on a client clock behind the engine's.** `watch` with a backfill asked for the engine's
  history up to the client's own time, so changes the engine stamped later than that were missed. It now asks up
  to an hour ahead and drops live events the backfill already delivered, so none is lost or delivered twice.
- **Codegen in a symlinked folder** writes a working import path to the SDK.

## 0.5.1

### Added
- **Record locks (engine 0.5.6+):** `claim`, `renew` and `release`, with `op.claim` / `op.release`. `@claim` documents generate typed functions; `@release` documents are skipped with a pointer to the client method.
- **Codegen:** `@slice` documents generate a method returning a relation-name-to-boolean map (empty when the engine sends null), also as a `@batch` member; `@purge` generates a list method. `query(..., { op: 'slice' })` now returns that map (`{}` on null) instead of `[]`.

## 0.5.0

### Breaking
- **`observe()` is gone; use `watch()`.** It opened its own event stream and posted its own subscription
  set, and the engine keeps one set per client, so it overwrote the set every watch shared. For the same
  loop: `for await (const ev of client.watch({ records }).events)`. Its `backfill` lives on as a `watch`
  option.
- **`subscribe`, `unsubscribe`, `subscribeModel`, `unsubscribeModel`, `setSubscriptions` and
  `clearSubscriptions` are internal.** Each replaced the client's whole subscription set behind the watch
  multiplexer's back. Declare interest with `watch()`; `subscriptions()` still shows what the engine holds.

### Added
- **Each event stream has its own subscription set** (engine 0.5.5+). Every connection gets a fresh stream id
  (`/data/events?stream=…`) and each subscription POST names it, so two processes or tabs on one client id no
  longer overwrite each other's watches. An older engine ignores the id and keeps one set per client.
- **`watch(interest, { backfill: true })`** replays the record events missed during a reconnect from `/history`
  (asked per watched record, marked `fromBackfill`), then emits `connection/resumed`.
- **A busy engine is retried for you.** `SERVER_BUSY` (HTTP 503 from an overloaded engine) is resent up to
  3 attempts in all, waiting `Retry-After` (at most 10 s) with ±50% jitter, never past the client's `timeout`. The request never
  ran, so this is safe for writes too. When all 3 are refused you get the error: category `rate_limit`, retryable.

### Fixed
- **A subscription POST that outlives its stream no longer marks watches subscribed.** The engine drops a closed
  stream's set, so the watches wait for the next connection's POST.
- **A watch registered while the event stream reconnects waits for the new stream.** It was marked subscribed
  against the stream that had just ended, where the engine holds nothing. `listen()` now also yields
  `{ type: 'sse/close', stream }` when a connection ends, before it reconnects.
- **`connection/resumed` now fires on every reconnect.** The event stream reconnects inside `listen()`, so the
  sentinel only fired when the stream ended for good. **Live queries re-run on it**, so a dropped connection no
  longer leaves a live query stale until the next change.
- **A watch on every operation is no longer narrowed by another watch's op filter.** The shared subscription
  sent the union of every watch's ops, so one watch filtered to `insert` stopped updates and deletes for watches
  that wanted all of them. Any watch with records and no op filter now turns the filter off.
- **Any 403 on the event stream stops `listen()`/`observe()`** instead of reconnecting forever, matching the other
  SDKs. **A watch after a refused stream opens a new one**, and the subscription POST on reconnect now waits for
  the one in flight, so an older set of subscriptions can't land last.
- **45 engine error codes now carry their real category** instead of `internal`: bad shapes, `INVALID_*` and
  missing arguments are `validation`; `REF_NOT_FOUND`, `UNKNOWN_ATTRIBUTE`, `UNKNOWN_ROLE` and `DOC_NOT_FOUND` are
  `not_found`; `GUARD_VIOLATION`, `CONSTRAINT_VIOLATION`, `DEPENDENT_OBJECTS`, `HOOK_REFUSED`, `LOCKED` and
  `SCHEMA_CONFLICT` are `conflict`; `DB_UNAVAILABLE` is `internal` and retryable. `DB_ERROR` stays unclassified
  and not retryable; the engine's own `retryable` flag still wins.
- Watches keep receiving events after the event stream reconnects. The engine
  drops an identity's subscriptions when its stream closes, and the multiplexer
  did not send the unchanged set again, so every `watch`, `watchQuery` and
  `watchSqlTemplate` went quiet after the first reconnect.
- A backfilling watch holds the live events that arrive while it replays the gap and delivers them after the replayed ones and `connection/resumed` (also when the replay fails), so an older replayed event can't land after a newer live one.
- `watchSqlTemplate` re-runs its SQL on `connection/resumed`, as `watchQuery` does.
- A watch opened while the event stream is down no longer resolves `subscribed()` early when its interest is already in the last posted set; it waits for the next stream's POST.
- A `/data` call resent after `SERVER_BUSY` gets only what is left of the client `timeout`, so the whole call stays within it instead of running to about twice it.
- `listen()` docs point at `watch()` instead of the now-internal `subscribe()`.

## 0.4.0

### Added
- **Errors keep `doc`, `rule` and `attribute`** when the engine sends them, like
  `hint`: `rule` is the rule that refused and `doc` its manual section (e.g.
  `errors/relation_data`, readable at `GET /docs/errors/relation_data`). Typed on
  `SynthigyError` and on a failed `exec()` result (`OperationError`).
- **`error` on `subscription/rejected`**: the error that refused the subscribe
  or refresh, beside the unchanged `reason`, on `watch`, `watchQuery` and
  `watchSqlTemplate` events: a `SynthigyError` (`code`, `hint`, `rule`, `doc`,
  …) when the engine refused, a plain `Error` when the network failed.

### Fixed
- `destroy()` returns `true` once the engine accepts it, also when the engine
  answers `null` (it returned `null`).
- `onboard()` / `onboardComplete()` answered an engine error object (a router
  404, a 500, a 503 `MODULE_NOT_LOADED`) with `HTTP_ERROR`; they throw the
  engine's error, its code and fields included. Bare-string codes are unchanged.
- `schema()`, `lint()`, `compile()`, `history`, subscription set/status and
  generated `@batch` members kept only `message` and `code` of a server error;
  they now keep the same fields as the `/data` calls (`hint`, `path`,
  `diagnostics`, `retryable`, …).
- An engine `FORBIDDEN` (403) on the SSE connect now ends `listen()` /
  `observe()` (they throw it, as for `UNAUTHORIZED`) and `watch` (a
  `subscription/rejected` event) instead of retrying forever; other refusals
  keep retrying.
- Code generator describe failures show the engine's position, hint and manual section
  (`docs: <endpoint>/docs/<doc>`), not only the message.

## 0.3.0

Needs engine v0.5.0 or later.

### Breaking
- **No client-wide `actingAs`.** `createClient({ actingAs })` throws
  `CONFIG_ERROR`: the client runs as itself and a call acts as a user only when
  it passes `{ actingAs }`.

### Added
- **`actingAs` on every `files` call** (`put`, `download`, `zip`, `info`,
  `list`, `search`, `delete`, `move`, `folder`, `share`, `unshare`, `access`,
  `versions`, `restore`, `link`, `links`, `unlink`, `objectUrl`, `serve`): sent
  as `X-Acting-As`, so a trusted BFF works on files as the user, like `/data`.

### Fixed
- `watchQuery.xsql` (and generated `watch*` ops) ignored `searchOpts`:
  `actingAs` never reached `client.query`, so live XSQL lists ran as the
  client itself and skipped the acted-as user's RLS. `searchOpts` is now
  lifted to the top level of the query options, like the search variant.
- `watchQuery` / `watchQuery.xsql` (and generated `watch*` ops) never refreshed
  when a row in the result changed: the engine sends `record/insert|update|delete`
  for the watched rows and the live query only reacted to `entity/*` and
  `relation/*`. Same trigger set as `watchSqlTemplate` now.
- A write right after `watchQuery` / `watchSqlTemplate` opened could be missed:
  `ready()` resolved before the engine held the subscription. `ready()` now waits
  for it and refetches once, so the list includes anything written in between.
  New `watch.subscribed()`.

## 0.2.4

Needs an engine with `POST /files/zip` (after v0.4.1).

### Breaking
- **`_count` / `_agg` are gone** (engine after v0.4.1 refuses them).
  Write an operation per value: XSQL `votes: count(ratings)`,
  `rating: avg(ratings.value)`; on the wire an `{alias, op, args?}` entry
  on the relation key. The alias is the result key and can be sorted by.
- `synthigy-gen` types an operation as a plain field (counts `int`, never null;
  `avg` float; `sum`/`min`/`max` the field's type). The `_count` / `_agg`
  map fields are gone; regenerate.

### Added
- **`files.zip({ files, folders }, { as })`**: one zip of the files and of
  everything inside the folders, read as you; `as` as in `download`.
  `ZIP_TOO_LARGE` joins the error codes.
- **`files.link(file, { expires, maxDownloads, inline })`**, `files.links(file)`,
  `files.unlink(link | xid)`: download links for people without an account, where
  the folder's `canLink` allows them; `files.folder(path, { canLink })`.
  `LINKS_DISABLED`, `LINK_NOT_FOUND` and `INVALID_EXPIRES` join the error codes.

- `files` answers follow the client's `keyFormat`, as `/data` results do
  (needs an engine that reads `key_format` on `/files`).

### Fixed
- A configured `timeout` no longer cuts file bytes short: `files.put`,
  `download` and `zip` (like `serve` already) run as long as the transfer
  takes; bound them with their own `signal`.
- `FILES_MIGRATING` (uploads paused while the server moves files to a new store) is now category `internal` and retryable; it was unknown, so never retryable.

## 0.2.3

Needs engine v0.4.1 or newer for files.

### Added
- **`client.files`** (and `files()`): `put` (a path creates or replaces the
  file there; an xid or file replaces it; `{ name }` makes a file in no folder;
  `ifMatch`), `download` (`as`, `range`, `ifNoneMatch`, `version`), `info`,
  `list` (a folder's `{ files, folders }`; `null`: files in no folder; nothing:
  every file you can see; `q` (words in order, a space for anything between),
  `limit`, `offset`), `delete` (a file, or an
  empty folder), `url` (a link without a request, `inline`), `move`, `folder`
  (made with every missing folder above it, `public` and `cache` settings),
  `search` (folders and files whose paths hold the words in order, shortest
  path first), `share`, `unshare`, `access`, `versions`, `restore`, `objectUrl` (browser)
  and `serve` (server: a `Response` that passes Range and 304 through). A file
  is a path, an xid or the file; a folder a path ending in `/`, an xid or the
  folder. Files carry `uploaded_by { xid, name }` and `public`. Types
  `FilesApi`, `FileInfo`, `FolderInfo`, `FileListing`, `FileVersion`,
  `FolderSettings`, `FileSearch`, `FileSearchResult`, `FileSearchOpts`. New error codes: `FILE_NOT_FOUND`, `FOLDER_NOT_FOUND`,
  `FILES_UNAVAILABLE`, `AUDIT_UNAVAILABLE`, `VERSION_EXPIRED` → `not_found`;
  `FILE_NAME_TAKEN`, `FILE_CHANGED`, `FILE_NOT_READY`, `FOLDER_NAME_TAKEN`,
  `FOLDER_NOT_EMPTY`, `FOLDER_CYCLE` → `conflict`; `FILE_TOO_LARGE`,
  `NAME_REQUIRED`, `UNSUPPORTED_MEDIA_TYPE`, `RANGE_NOT_SATISFIABLE`,
  `INVALID_NAME`, `INVALID_ACCESS`, `INVALID_PATH`, `INVALID_SETTINGS`,
  `INVALID_QUERY`, `METHOD_NOT_ALLOWED`, `INVALID_SLICE` → `validation`;
  `NOT_FOUND` → `not_found` (they fell to `internal` before). Needs a server
  with the files module and File System 0.3.10.
  See `docs/FILES.md`.

### Changed
- Error categories for the deploy checks: `SYSTEM_DATASET_ENGINE_OWNED` and
  `SYSTEM_ENTITY_ALTERED` → `iam` (a superuser may); `ENTITY_NAME_CONFLICT`,
  `FIELD_KEY_CONFLICT` and `IMMUTABLE_VERSION_ALTERED` → `validation`. They used to
  fall back to `internal`.
- `UNKNOWN_TREE_RELATION` (the engine refuses an `on` of a tree op that is not a tree relation of
  the entity) → `validation`.
- More codes categorized: `ENGINE_OWNED` (a meta-model row or field only deploy and
  recall write) → `iam`; `SYSTEM_ENTITY_RLS`, `RLS_GUARD_BROKEN` and
  `VERSION_NAME_TAKEN` → `validation`; `MODEL_BUSY` (another deploy, recall or destroy
  is running; retry when it finishes) → `conflict`.

## 0.2.2

### Added
- **`client.whoami({ actingAs })`** (and `whoami()`, `op.whoami()`, the
  `WhoAmI` type) — who a call runs as: xid, name, active, superuser, roles
  (group-conferred included), groups, and `client` `{ id, trusted }`, where
  `trusted` means this client may act as users. Needs engine v0.2.11 or newer.

### Removed
- **`synthigy-gen pull`.** Without an output path it wrote `schema.json` into
  the SDK's own package folder, where nothing reads it. `synthigy-gen --pull`
  refreshes the `schema.json` beside the `.xsql`; `synthigy schema pull` writes
  the same `xsql/schema.json`.

### Fixed
- **`SynthigyError` typings declare what the runtime sets** — `category`,
  `retryable`, `hint`, `status`, `requestId`, the source positions and the
  rest. TypeScript code could read them only through a cast.
- An input path that doesn't exist is an error before anything is pulled. The
  old `synthigy-gen pull <endpoint>` would otherwise pull a schema into the
  working directory and then fail on a file named `pull`.

## 0.2.1

### Fixed
- **A login may take 10 minutes, not 5** — `MemoryLoginStore`'s default and
  `createBrowserLogin`'s pending login. Synthigy's login page allows 8, so a
  user who took 5–8 minutes logged in there and then failed the callback with
  `LOGIN_STATE_UNKNOWN`.
- **`login.complete()` and `login.cancel()` refuse a login older than 10
  minutes themselves.** Expiry used to live only in the store, so a custom
  store that never expired accepted a login of any age.
- **Permission denials are `iam`, not retryable `internal`.**
  `RELATION_FORBIDDEN`, `ATTRIBUTE_FORBIDDEN`, `ROW_FORBIDDEN`,
  `CREATE_FORBIDDEN`, `DELETE_FORBIDDEN` and `SLOT_OCCUPIED` were missing from
  the code table, so a denied relation read came back as a retryable server
  error.
- **A code the SDK doesn't know is no longer retryable.** It stays category
  `internal`, but `.retryable` is true only when the server marks the error
  retryable (it does for transient database failures) or the code is a known
  `network`/`rate_limit`/`internal` one.
- **A refused token mint is a `SynthigyError` that says why.** It was a plain
  `Error`. `invalid_client` → `INVALID_CLIENT` (with a `.hint` to check the
  client id and secret), `invalid_scope` → `INVALID_SCOPE`, `invalid_target` →
  `INVALID_AUDIENCE`; other refusals are `UNAUTHORIZED`. `.message` carries the
  server's `error_description`, `.details` the decoded OAuth error, `.status`
  the HTTP status.
- `USERINFO_SUB_MISMATCH` is category `auth`, no longer retryable `internal`.

## 0.2.0

### Added
- **Browser login: `createBrowserLogin`** — authorization code + PKCE as a
  public client, the flow Synthigy's own tools use: `start()` / `complete()` /
  `cancel()`, silent renew through a hidden `prompt=none` iframe (`renew()`,
  automatic before expiry), `logout()`, events, and tokens in memory only.
  The silent-redirect page calls `silentCallback()` first. `loadUserInfo: true`
  merges `/oauth/userinfo` (name, email) into `login.user`.
- **`createClient({ tokenProvider })`** — a caller-owned token source
  (`getToken(audience)`, `clear()`). `clear()` runs on a 401 before the one
  retry; `login.tokenProvider()` renews there.
- **`synthigy-gen` generates `@batch`.** Each batch is one exported function
  that sends all its members in ONE request and returns them keyed by member
  name, each typed with its own result; a failed member is a `SynthigyError`
  value in its slot rather than a throw. Params are one object shared by every
  member. It used to be skipped with a warning.
- **`op.query(xsql, params, verb)`** — an XSQL read for `exec` batches, beside
  the existing `op.*` builders.
- **`createClient()` / `connect()` / generated `configure()` take the
  endpoint from `SYNTHIGY_ENDPOINT` when `config.endpoint` is absent.** Under
  `synthigy exec` that and the identity are already set, so `connect()` with no
  arguments is the whole setup. No endpoint anywhere throws `NO_ENDPOINT`
  (category `validation`, not retryable); it used to be a `TypeError` on
  `undefined.replace`.
- **`client.login`** — the OIDC authorization-code + PKCE exchange for a
  server-side (confidential) app: `start()` builds the authorize URL and
  stashes the PKCE verifier, `complete()` exchanges the callback's code and
  returns `{ user: { xid, name, scopes }, tokens, returnTo }`, `cancel()`
  recovers `returnTo` when the visitor backs out at the login page. The user's
  xid comes straight out of the id_token — no `/data` lookup — which needs an
  engine that puts `xid` on every token it signs.

  Sessions, cookies and routing stay the app's. The one piece of protocol state
  the SDK can't hold, the in-flight login, goes in a `loginStore` you register
  via `createClient({ loginStore })`: any object with `put(state, login)` and
  `take(state)`. There is no default — without one `login.*` throws
  `NO_LOGIN_STORE` with instructions. `MemoryLoginStore` is exported for
  single-process dev servers.

  New error codes: `NO_LOGIN_STORE`, `LOGIN_REQUIRES_CONFIDENTIAL_CLIENT`,
  `LOGIN_STATE_UNKNOWN`, `LOGIN_NONCE_MISMATCH`, `LOGIN_EXCHANGE_FAILED`.
  Zero new dependencies: WebCrypto, `btoa`/`atob`, `URL`.
- **`compile(source, opts)`** — `POST /compile` returns the wire operation the
  engine would execute for an XSQL source, without executing it. The compiler
  is the authority on the wire format, so this is how you take programmatic
  control of a query instead of hand-writing the JSON: edit what comes back
  and send it through `exec([op])`. `opts.params` bind exactly as on `query`,
  so the result IS what the engine receives. Also exported module-level and
  typed in `index.d.ts`.

### Fixed
- **`op.sync` / `op.stack` accept a list of records** in `index.d.ts`, as the
  client's `sync`/`stack` already did.
- **`index.d.ts` declares the module-level `onboard` / `onboardComplete`.**
  `index.js` exported them, but TypeScript callers couldn't import them.
- **A Node process run under `synthigy exec` exits when its work is done.**
  The supervised token reader held stdin open for the life of the process, so
  a script that fetched a token never finished on its own. stdin is now
  released between token requests.
- **`synthigy-gen check` runs offline.** With no `SYNTHIGY_*` server settings
  it passes on a matching source hash, like the other SDKs' checks; it used to
  demand a live describe and fail in CI without credentials.
- **`synthigy-gen` works with TypeScript 7.** `npm install typescript` now
  installs 7, the native compiler, which has no JavaScript API; the generator
  crashed on `ts.NewLineKind`. It no longer uses that API: output is written as
  generated (formatting changes once when you regenerate) and `typescript` is
  only needed for the type-check gate, which runs on 5, 6 and 7.

### Changed
- **`synthigy-gen` no longer falls back to `http://localhost:7887`.** With no
  endpoint passed and no `SYNTHIGY_ENDPOINT`, a run that needs the server
  fails with `NO_ENDPOINT`, as the client does; offline runs from a current
  `ops.ir.json` are unaffected.
- **`synthigy-gen` searches directories recursively** for `.xsql`
  files, sorted by path; it read only a directory's top level.
- **Codegen:** each `.xsql` file is sent to `describe` separately (`sources: [{path,
  source}]`) instead of one concatenated text. Concatenation leaked the
  first file's buffer-level `@namespace` into every later file and dropped
  the others'. Needs an engine with per-file `describe`. A `(namespace,
  name)` declared twice across files now fails with `DUPLICATE_OPERATION`,
  naming both files; a `@batch` naming an op from another file fails with
  `BATCH_MEMBER_UNRESOLVED`. Both are `validation` in the error table.

## 0.1.2

### Added
- **`deploy(exportContents)` and `destroy(datasetXid)`** — client methods,
  `op.deploy` / `op.destroy` builders, the `DeployAck` type, and the
  module-level facade exports. A model export goes over the wire verbatim as
  a string and the server decodes it, so no client needs a transit codec:
  `deploy` posts the export file's bytes, and `destroy` is `delete` on the
  `dataset` meta-entity. The deploy ack carries the dataset xid that
  `destroy` takes, so a caller holding nothing but the export can still tear
  down what it deployed. Both are scope-gated server-side (`dataset:deploy` /
  `dataset:delete`, which only the Dataset Developer role carries), so the
  SDK adds no permission surface of its own.

### Changed
- **The platform audience is now the default; nobody configures it.** A
  `client_credentials` mint naming no audience resolves to the identity-only
  OIDC audience, which `/data`, `/schema`, `/history`, `/logs` and
  subscriptions all reject — so every user had to set `SYNTHIGY_AUDIENCE` to a
  constant they could not look up, since the server does not advertise it in
  discovery. The failure was a bare 401 that said nothing about audiences.
  This SDK is the client for the platform API, so that is what it now mints
  for. Minting for a different API stays a per-call argument. The environment
  variable remains as an escape hatch.

### Fixed
- **A failed `describe` crashed codegen with `ir.operations is not iterable`,
  throwing away the server's diagnostic.** `/data` answers a failed describe
  with HTTP 200 and `{ok: false, error}` in the result, so the generator read
  `.operations` off an error object and died on a TypeError — while the server
  had said, precisely, `describe: 'timestamp' is not an attribute on
  'user_rating'`. The `ok: false` result is now surfaced as that message, and a
  response carrying no operations array fails with what it did carry.
- **Codegen could not authenticate against a server that requires an audience.**
  Neither the schema pull nor the describe call read `SYNTHIGY_AUDIENCE`, so on
  such a server the token minted fine and was then refused, surfacing as a bare
  401 on `/schema` that said nothing about audiences. Both paths now pass it
  when set. A static `SYNTHIGY_TOKEN` is unaffected, since its audience is
  already baked in. The PHP generator has always read this variable; Go,
  Python and Clojure still do not.
- **`@batch` was skipped silently.** The generator's own comment says to skip
  loudly and never silently, and the batch branch did the opposite: an author
  declaring a batch got nothing back and no diagnostic. It now says what it
  skipped and what to do instead. Emitting batch functions, which the Python
  and PHP generators do, is still not implemented here.
- **Generated code imported the SDK by relative path.** `ops.ts` was emitted
  with a path computed from the codegen directory, which outside this repo
  becomes `../node_modules/@synthigy/sdk/src/index.js` — correct for exactly
  one install layout. When codegen runs from an installed copy it now emits the
  bare specifier `@synthigy/sdk`.
- **The type-check gate could not find `tsc` in a normal install.** It looked
  under `@synthigy/sdk/node_modules/.bin`, a path that only exists when the
  compiler is nested rather than hoisted, and failed with an empty message.
  `tsc` is now resolved the same way the `typescript` module already was, and
  when no compiler is present the gate is skipped with a warning instead of
  failing codegen.
- **`--ignoreConfig` was passed to every compiler version.** The flag needs
  TypeScript 6; on 5.x it is itself an error (TS5023), so every consumer on a
  5.x toolchain saw codegen fail. It is now sent only to compilers that
  accept it.

## 0.1.1

### Fixed
- `synthigy-gen` crashed on install with `ERR_MODULE_NOT_FOUND: typescript` —
  the codegen imported the compiler as if it were bundled. `typescript` is now
  an optional peer dependency, resolved from your project; the CLI says so
  plainly when it is missing. The runtime client still has zero dependencies.

## 0.1.0

First public release.

### Changed

- **Codegen source↔IR contract** — the pulled IR carries `sourceHash`
  (sha256 of the concatenated `.xsql` sources); `--check` fails fast and
  offline when sources drifted from the committed IR. Same contract now in
  the Go (`synthigy-gen -check`) and Python (`codegen check`) generators.
- **Demos/fixtures migrated to braced sql-template identifiers** —
  `FROM {movie}`, never `FROM movie`. The server now hard-errors
  (`TEMPLATE_ERROR`) on bare entity tables in sql-templates: a bare name
  silently opted the scope out of RLS. Regenerate stale clients with
  `npm run codegen:pull`.

### Server compatibility notes

- **Identifiers are strict snake_case** on XSQL, sql-template placeholders,
  and wire entity names. `{Movie}` → `INVALID_TEMPLATE_IDENTIFIER`;
  `search("MovieActor", …)` → `UNKNOWN_ENTITY` with the canonical form as
  `hint`. Spaced/kebab forms still resolve; casing is never parsed.
- **`key_format` echo is now guaranteed** — result keys (any of
  snake/kebab/camel/pascal) always resolve when sent back, digits and
  acronyms included; skins render from the model's display labels
  (`"OAuth API"` → `OAuthAPI`).
- **`op: "aggregate"` removed** (→ `UNKNOWN_OP`). Aggregates go through
  `sqlTemplate` / `_count` / `_agg` selection keys.

## Pre-release development (2026-05-31)

### Added

- **`createClient({ keepAlive: true })`** — long-lived BFFs / Node services
  can now pin the upstream SSE open for the lifetime of the client. The
  multiplexer's empty-watch teardown is suppressed; the server-side
  plug session keyed by `[sub, client_id]` stays alive across
  user-watch churn (browser tab refreshes, momentary watch drops).
  Replaces the prior workaround (a dummy `client.watch({records: ["__bff_keepalive__"]})`
  watch held forever).
- **`client.close()`** — explicit teardown. Closes every live watch,
  releases the keepAlive hold, closes the SSE. Idempotent. Use on
  shutdown so the server drops the plug session promptly instead
  of waiting for the SSE to time out.
- **`SynthigyErrorCode` union type** in `index.d.ts` — TS users get
  autocomplete on `if (e.code === '...')` discrimination across all
  stable wire codes (auth, shape, resolution, db, transport buckets).
  Includes the new typed wire-triage codes (see below).
- **New server-side typed error codes** — surfaced via `SynthigyError.code`:
  - `BAD_OP` — operation missing `:op` field
  - `MISSING_ENTITY` — entity-required op without `:entity`
  - `BAD_ARGS_SHAPE` — `_`-prefixed unknown args modifier (e.g. `_lmit`, `_wheree`);
    carries `modifier` + `supported` list
  - `UNKNOWN_ATTRIBUTE` — selection / args / where references an attribute
    not on the entity; carries `entity`, `attribute`, `path`,
    Levenshtein `hint` when applicable
  - `UNKNOWN_OPERATOR` — already-typed code now consistently surfaces
    `operator` field on `error.code` discrimination

  Replaces silent-drop and `INTERNAL_ERROR` sanitization for these shapes.
  Server-side: shape gates ride along existing engine walks — zero
  happy-path cost.

### Fixed

- **Safe watch teardown — no more `unhandledRejection` on close-before-bootstrap.**
  `QueryWatch` and `SqlTemplateWatch` no longer re-throw bootstrap
  failure into an un-awaited `_readyPromise`. Errors are captured and
  surfaced via `ready()` on demand AND pushed as a
  `subscription/rejected` sentinel through the event stream. Demo BFFs
  no longer need a process-wide `unhandledRejection` swallow.
- **`opts.signal` honored on `watchQuery` and `watchSqlTemplate`** —
  was silently ignored before; aborting via `AbortController` now
  closes the watch cleanly.
- **Demo (`examples/datastar-movies/serve.mjs`) migrated off two hacks**:
  the dummy-keepalive-watch ballast is replaced by `keepAlive: true`;
  the regex-based `classifySdkError` is replaced by typed-code
  `Set.has(e.code)` discrimination.

### Added (continued from 2026-05-29)

- **`SynthigyError.category`** — every error code maps to one of
  `auth` / `iam` / `validation` / `not_found` / `conflict` /
  `rate_limit` / `network` / `internal`. Consumers branch on category
  instead of parsing message strings.
- **`SynthigyError.retryable`** — boolean derived from category.
  `internal`, `network`, `rate_limit` are retryable; everything else
  is one-shot.
- **`SynthigyError.line` / `col` / `start` / `end` / `diagnostics`** —
  source-position fields populated for `XSQL_PARSE_ERROR` and
  `TEMPLATE_*` errors. 1-based coordinates pointing at the failing
  token so editors can highlight in-place. `TEMPLATE_UNBALANCED_PARENS`,
  `TEMPLATE_BAD_CTE`, and XSQL parse errors all carry them now.
  Server-side: `data.clj` enriches errors with `offset->line-col`
  via `enrich-position-error`.
- **`SynthigyError.hint`, `available`, `path`, `entity`, `relation`,
  `operator`** — structured fields populated from the server response.
  `UNKNOWN_ENTITY` includes a fuzzy-match suggestion;
  `UNKNOWN_RELATION` lists every relation on the entity;
  `UNKNOWN_OPERATOR` includes the supported set.
- **`SynthigyError.requestId`** — auto-generated per-call ID echoed in
  every error so consumers can correlate with server logs. Also
  available as `X-Request-Id` on the request header (caller can
  override).
- **`UNKNOWN_OPERATOR` error code** — replaces the previous
  `Nested problem` Java leak when a predicate uses an unknown operator
  (e.g., `_typo`). Structured, with `operator` field.
- **`_gte` / `_lte` / `_ne` accepted as aliases** for `_ge` / `_le` /
  `_neq` — these were silently rejected before; now they work
  identically.
- **`AUTH.md`**, **`SPA-INTEGRATION.md`**, **`ERRORS.md`**,
  **`PERFORMANCE.md`**, **`PRODUCTION-CHECKLIST.md`**,
  **`COMPATIBILITY.md`** — new reference docs.

### Fixed

- **Java internals no longer leak through error responses.** Server
  /data handler now sanitizes any exception message matching known
  Java/Clojure internal patterns (`ClassCastException`,
  `NullPointerException`, `nth not supported on...`, `Nested problem`,
  etc.) and returns a clean `INTERNAL_ERROR` with the original logged
  server-side. Examples that previously leaked:
  - `Character cannot be cast to Map$Entry` from single-key xid args
  - `Nested problem` from unknown operators
  - `nth not supported on this type: Integer` from nested `_limit`
- **`UNKNOWN_ENTITY` now suggests the closest match** via Levenshtein
  on the entity index. `Userr` → "Did you mean `user`?".
- **`UNKNOWN_RELATION` now lists every relation on the entity** so
  callers can see what's actually available.

### Breaking

- **Subscription wire format reshaped from one track to three** —
  `{type: "stats", entities: [...]}` is gone. Replaced with two explicit
  tracks: `{type: "entity", entities: [...]}` and
  `{type: "relation", relations: [...]}`. The `data` track is unchanged.
  See the stats→entity migration notes for
  before/after code.
- **Server now sends `entity/touched` instead of `stats/changed`** on the
  SSE wire, and `relation/touched` for the new relation track. Payload is
  reduced to `{type, entity|relation, ts}` — provenance fields (`actor`,
  `txid`, `scope`, `tenant`) are no longer included on coalesced pokes (RLS
  could leak across IAM boundaries; we don't compute it per envelope).
- **`watchSqlTemplate` opts** — `entities` is no longer the only valid
  shape; `relations: ['Entity.label']` is accepted alongside. At least one
  of `entities` or `relations` is required.
- **`Watch.interest.relations` semantic changed** — was relation xids (used
  locally for `relation/link` matching); now relation NAMES (sent on the
  wire as `relation` track interest). The xid form moved to
  `interest.relationXids`. Most callers don't touch this directly —
  `watchQuery` updated internally; `client.watch({relations})` callers
  that passed xids must rename to `relationXids`.
- **RBAC gate at subscribe time** — `entity` and `relation` subs are
  rejected with `ENTITY_NOT_READABLE` / `RELATION_NOT_READABLE` if the
  principal can't read them. Prevents entity-name enumeration; previously
  the wire was permissive.

### Fixed

- **`SqlTemplateWatch._drain` ignored coalesced touched-pokes**, so
  watchSqlTemplate tiles never refreshed when subscribed via
  `{entities: [...]}` (the headline path). One-line fix; covered by
  end-to-end smoke test via the datastar-movies dashboard.
- **`client.setSubscriptions` threw on `stats` items** —
  `Unsupported subscription type: stats` — which got swallowed by the
  multiplexer's catch as a silent `subscription/rejected` sentinel.
  Live subs are now wired through end-to-end and the multiplexer surfaces
  errors that would otherwise be invisible. (Now obsolete after the
  rename, but the same protection covers `entity` / `relation`.)
- **Multiplexer flush race** — `_scheduleFlush` reset `_flushScheduled`
  before the in-flight POST resolved, so concurrent `notifyInterestChanged`
  calls could fire multiple flushes whose POSTs arrived at the server in
  the wrong order. Smaller (older) unions could land last and overwrite
  larger ones, dropping entities from server state. Fixed by chaining each
  flush on `_flushInflight` so POSTs serialize.
- **Subscription matcher was case-sensitive** — user-supplied entity names
  (PascalCase `'UserRating'`) didn't match server-emitted form (snake
  `'user_rating'`). Now normalizes both sides via the existing `kebab()`
  helper. Same fix carried over to the new `relation/touched` matcher.

### Added

- **`relation` subscription track** — coalesced cache-invalidation pokes
  for `relation/link` / `relation/unlink` envelopes, narrowed by relation
  name (`"Movie.actors"` form). One poke per relation per 100ms window.
- **`dropSession(sid)` export from `examples/datastar-movies/lib/auth.mjs`** —
  lets BFF handlers kill a known-bad session (e.g., when the cached
  user xid no longer resolves server-side) without needing the request
  object.
- **Error-surfacing in datastar-movies BFF** — `/movies` and
  `/stream/movies` handlers now classify SDK errors, bounce to `/login` on
  stale-session detection, and render visible banners for non-auth errors
  instead of silently rendering empty.
- **`GET /logout`** route in the datastar-movies example so error banners
  can clear sessions with a plain anchor.

## Initial sketch (pre-release)

Initial JS SDK. Surfaces:

- `client.search` / `client.get` / `client.aggregate` / `client.count`
- `client.query` (XSQL + named params)
- `client.sqlTemplate` (raw SQL with `{entity.attr}` interpolation)
- `client.sync` / `client.stack` / `client.slice` / `client.delete` /
  `client.purge`
- `client.exec` (batch)
- `client.watch` / `client.watchQuery` / `client.watchSqlTemplate` /
  `client.watchSchema` / `client.observe`
- `client.history.getAt` / `events` / `diff` / `timeline` / `since`
- `client.subscribe` / `unsubscribe` / `setSubscriptions` /
  `clearSubscriptions` / `listen`
- `client.schema` / `client.fetchFn` / `client.token`
- OAuth client_credentials with 401-retry + token cache
- Composable predicates: `and` / `or` / `not` / `eq` / `gt` / etc.
- Codegen CLI: `synthigy-gen pull` / `generate` / `lint`
- TypeScript definitions

169 unit tests + integration suite gated on env vars.
