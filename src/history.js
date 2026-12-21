import { SynthigyError, errorOr } from './errors.js'

const pick = (opts, keys) => {
  const out = {}
  for (const [from, to] of keys) if (opts?.[from] !== undefined) out[to] = opts[from]
  return out
}

/** The `client.history` namespace: temporal queries over the audit store (POST /history). */
export function createHistoryApi(client) {
  const post = async (op, opts) => {
    const resp = await client._fetchAuth(`${client._endpoint}/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, opts }),
    })
    if (resp.status === 404) {
      throw new SynthigyError('History endpoint unavailable — no audit provider configured on the server', 'HISTORY_UNAVAILABLE')
    }
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw errorOr(data.error, resp.status, `History op '${op}' failed (${resp.status})`)
    }
    return (await resp.json()).result
  }
  const untilNow = (opts) => opts?.between ?? [null, new Date().toISOString()]

  return {
    /** A record's attributes as they were at `at`. */
    getAt(recordXid, at, opts) {
      return post('get-at', { 'record-xid': recordXid, at, ...pick(opts, [['tenant', 'tenant'], ['includeDeleted', 'include-deleted?']]) })
    },

    /** Events for one record, or any, in `between` (default: up to now). */
    events(opts) {
      return post('events', {
        ...pick(opts, [['recordXid', 'record-xid']]),
        between: untilNow(opts),
        ...pick(opts, [['tenant', 'tenant'], ['limit', 'limit'], ['track', 'track']]),
      })
    },

    /** What changed on a record between two timestamps. */
    diff(recordXid, fromTs, toTs, opts) {
      return post('diff', { 'record-xid': recordXid, 'from-ts': fromTs, 'to-ts': toTs, ...pick(opts, [['tenant', 'tenant']]) })
    },

    /** Events grouped by request, actor or scope, in `between` (default: up to now). */
    timeline(opts) {
      return post('timeline', {
        between: untilNow(opts),
        ...pick(opts, [['groupBy', 'group-by'], ['tenant', 'tenant'], ['limit', 'limit']]),
      })
    },

    /** Events after a cursor timestamp or a seq, oldest first; page by passing the last row's seq. */
    since(opts) {
      return post('since', pick(opts, [['cursor', 'cursor'], ['seq', 'seq'], ['tenant', 'tenant'], ['limit', 'limit'], ['track', 'track']]))
    },
  }
}
