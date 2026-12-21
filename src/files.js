import { SynthigyError, errorFromServer } from './errors.js'

/** The `client.files` namespace: bytes behind /files, their rows behind /data. */
export function createFilesApi(client) {
  const filesFetch = async (path, fetchOpts = {}, { bytes = false, actingSession } = {}) => {
    if (actingSession) fetchOpts = { ...fetchOpts, headers: { ...fetchOpts.headers, 'X-Acting-Session': actingSession } }
    const kf = client._defaultKeyFormat
    const cased = kf && kf !== 'snake' ? `${path.includes('?') ? '&' : '?'}key_format=${kf}` : ''
    const resp = await client._fetchAuth(`${client._endpoint}/files${path}${cased}`, fetchOpts, { applyTimeout: !bytes })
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
    if (data?.error) throw errorFromServer(data.error, resp.status, requestId)
    throw new SynthigyError(`Files request failed (${resp.status})`, 'HTTP_ERROR', text,
      { requestId, status: resp.status })
  }
  const body = async (data, contentType) => {
    const type = contentType
      ?? (typeof Blob !== 'undefined' && data instanceof Blob && data.type ? data.type : undefined)
      ?? (typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream')
    if (/^application\/x-www-form-urlencoded/i.test(type)) {
      throw new SynthigyError('a form-encoded body is parsed as a form, not stored — send the bytes with their own type',
        'UNSUPPORTED_MEDIA_TYPE')
    }
    const streaming = (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream)
      || (data && typeof data[Symbol.asyncIterator] === 'function' && !(typeof Blob !== 'undefined' && data instanceof Blob))
    // browsers can't stream a request body (Firefox/Safari never, Chrome only over HTTP/2), so they get it buffered
    const streams = Boolean(globalThis.process?.versions?.node || globalThis.Deno)
    if (streaming && !streams) data = await buffered(data)
    return {
      headers: { 'Content-Type': type },
      body: data,
      ...(streaming && streams && { duplex: 'half' }),
    }
  }
  const buffered = async (data) => {
    if (data instanceof ReadableStream) return new Response(data).blob()
    const parts = []
    for await (const part of data) parts.push(part)
    return new Blob(parts)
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
    const resp = await filesFetch(path, {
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
    const file = await api.info(ref, { actingSession: opts.actingSession })
    if (!file) throw new SynthigyError(`No such file: ${ref}`, 'FILE_NOT_FOUND', undefined, { status: 404 })
    return file.xid
  }
  const grantees = (who = {}) => ({ users: (who.users ?? []).map(xidOf), groups: (who.groups ?? []).map(xidOf) })
  const api = {
    /** Store bytes: a path creates or replaces the file, an xid or file replaces it, `{ name }` makes one in no folder. */
    async put(target, data, opts = {}) {
      const { headers, ...rest } = await body(data, opts.contentType)
      const expected = typeof opts.ifMatch === 'string' ? opts.ifMatch : opts.ifMatch?.hash
      let method = 'PUT'
      let path
      if (isPath(target)) path = query({ path: target })
      else if (xidOf(target)) path = `/${encodeURIComponent(xidOf(target))}`
      else if (target?.name) { method = 'POST'; path = query({ name: target.name }) }
      else throw new SynthigyError('put takes a path, an xid or file, or { name } for a file in no folder', 'INVALID_PATH')
      const resp = await filesFetch(path, {
        method, signal: opts.signal, ...rest,
        headers: { ...headers, ...(expected && { 'If-Match': `"${expected}"` }) },
      }, { bytes: true, actingSession: opts.actingSession })
      return resp.json()
    },

    /** A file's bytes as `as` (default blob); `range` reads part, `version` a kept one. */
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
      const resp = await filesFetch(path, { method: 'GET', headers, signal: opts.signal }, { bytes: true, actingSession: opts.actingSession })
      if (resp.status === 304) return null
      return read(resp, opts.as)
    },

    /** One zip of `files` and everything inside `folders`, streamed by the server; what you cannot read is in `_skipped.txt`. */
    async zip({ files = [], folders = [] } = {}, opts = {}) {
      const fileRef = (x) => (typeof x === 'string' ? x : (x?.xid ?? x?.path))
      const resp = await filesFetch('/zip', {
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
        return await (await filesFetch(fileAt(ref, '/info'), { method: 'GET' }, { actingSession: opts.actingSession })).json()
      } catch (err) {
        if (err instanceof SynthigyError && (err.code === 'FILE_NOT_FOUND' || err.code === 'FOLDER_NOT_FOUND')) return null
        throw err
      }
    },

    /** A folder's files and subfolders; `null` for files in no folder, nothing for every file you can see. */
    async list(folder, opts = {}) {
      const page = { q: opts.q, limit: opts.limit, offset: opts.offset }
      const as = { actingSession: opts.actingSession }
      const files = async (params) => (await (await filesFetch(query(params), { method: 'GET' }, as)).json()).files
      if (folder === undefined) return { files: await files(page), folders: [] }
      if (folder === null) return { files: await files({ ...page, folderless: 'true' }), folders: [] }
      const ref = folderRef(folder)
      const [found, folders] = await Promise.all([
        files({ ...page, folder: ref }),
        filesFetch(`/folders${query({ parent: ref })}`, { method: 'GET' }, as).then((r) => r.json()).then((b) => b.folders),
      ])
      const words = (opts.q ?? '').trim().split(/\s+/).filter(Boolean)
      const holds = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*'), 'i')
      return { files: found, folders: words.length ? folders.filter((f) => holds.test(f.name)) : folders }
    },

    /** Folders and files whose paths hold the words of `q` in order, shortest first. */
    async search(q, opts = {}) {
      const params = { q, folder: opts.folder === undefined ? undefined : folderRef(opts.folder), limit: opts.limit, offset: opts.offset }
      return (await filesFetch(`/search${query(params)}`, { method: 'GET', signal: opts.signal }, { actingSession: opts.actingSession })).json()
    },

    /** Delete a file, or an empty folder (a path ending in / or the folder itself). */
    async delete(ref, opts = {}) {
      await filesFetch(isFolder(ref) ? folderAt(ref) : fileAt(ref), { method: 'DELETE' }, { actingSession: opts.actingSession })
    },

    /** Where a file loads from, without a request; `inline` opens it in the browser. */
    url(ref, opts = {}) {
      let u
      if (isPath(ref)) {
        if (ref.endsWith('/')) throw new SynthigyError('url takes a file, not a folder', 'INVALID_PATH')
        u = `${client._endpoint}/files/path${encodePath(ref)}`
      } else {
        u = `${client._endpoint}/files/${encodeURIComponent(xidOf(ref))}`
      }
      return opts.inline ? `${u}?disposition=inline` : u
    },

    /** Rename or move: a file goes to `to`, or into it when `to` ends in /; a folder's `to` is its new path. */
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
      return (await filesFetch(folderAt(folder, '/access'), { method: 'GET' }, { actingSession: opts.actingSession })).json()
    },

    /** The kept versions (the last ten), newest first. */
    async versions(ref, opts = {}) {
      return (await (await filesFetch(`/${encodeURIComponent(await xidAt(ref, opts))}/versions`, { method: 'GET' }, { actingSession: opts.actingSession })).json()).versions
    },

    /** Make a kept version current again; the bytes are not copied. */
    async restore(ref, version, opts = {}) {
      const id = version?.id ?? version
      return (await filesFetch(`/${encodeURIComponent(await xidAt(ref, opts))}/versions/${encodeURIComponent(id)}/restore`,
        { method: 'POST' }, { actingSession: opts.actingSession })).json()
    },

    /** A link that downloads without signing in (`expires`, `maxDownloads`, `inline`); its `url` is shown only now. */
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
      const blob = await api.download(ref, { as: 'blob', signal: opts.signal, actingSession: opts.actingSession })
      const url = URL.createObjectURL(blob)
      return { url, revoke: () => URL.revokeObjectURL(url) }
    },

    /** Server: answer a browser's request with the file, passing Range and conditional headers through. */
    async serve(ref, request, opts = {}) {
      const headers = {}
      for (const k of ['range', 'if-none-match', 'if-range']) {
        const v = typeof request?.headers?.get === 'function' ? request.headers.get(k) : request?.headers?.[k]
        if (v) headers[k] = v
      }
      if (opts.actingSession) headers['X-Acting-Session'] = opts.actingSession
      const path = fileAt(ref)
      const url = `${client._endpoint}/files${path}${opts.inline ? `${path.includes('?') ? '&' : '?'}disposition=inline` : ''}`
      const resp = await client._fetchAuth(url, { method: request?.method === 'HEAD' ? 'HEAD' : 'GET', headers },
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
  return api
}
