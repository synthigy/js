import { SynthigyError, errorOr } from './errors.js'

const sorted = (xs) => [...new Set(xs)].sort()

function dataItem(item) {
  if (!Array.isArray(item.records)) {
    throw new SynthigyError('Expected an array of xids or a {records, operations?} descriptor', 'INVALID_SUBSCRIPTION')
  }
  if (item.records.length === 0) throw new SynthigyError('records must be a non-empty array of xid strings', 'EMPTY_RECORDS')
  if (item.operations !== undefined && !Array.isArray(item.operations)) {
    throw new SynthigyError('operations must be an array of vocab strings', 'INVALID_OPERATIONS')
  }
  const out = { type: 'data', records: sorted(item.records) }
  if (item.acting_sid) out.acting_sid = String(item.acting_sid)
  if (item.operations) out.operations = sorted(item.operations)
  return out
}

/** The wire body for a full subscription set: data items deduplicated, entity and relation tracks merged. */
export function subscriptionBody(items) {
  const data = new Map()
  const entities = new Set()
  const relations = new Set()
  const models = new Set()
  let entityOps = null
  for (const item of items) {
    const t = item.type ?? 'data'
    if (t === 'data') {
      const d = dataItem(item)
      data.set(item.key ?? JSON.stringify(d), d)
    } else if (t === 'entity') {
      if (!Array.isArray(item.entities)) throw new SynthigyError('entity subscription requires entities array', 'INVALID_SUBSCRIPTION')
      for (const e of item.entities) entities.add(e)
      if (item.operations) entityOps = item.operations
    } else if (t === 'relation') {
      if (!Array.isArray(item.relations)) throw new SynthigyError('relation subscription requires relations array', 'INVALID_SUBSCRIPTION')
      for (const r of item.relations) relations.add(r)
    } else if (t === 'deployed-model' || t === 'runtime-model') {
      models.add(t)
    } else {
      throw new SynthigyError(`Unsupported subscription type: ${t}`, 'UNSUPPORTED_TYPE')
    }
  }
  const out = [...data.values()]
  if (entities.size) out.push({ type: 'entity', entities: sorted(entities), ...(entityOps && { operations: sorted(entityOps) }) })
  if (relations.size) out.push({ type: 'relation', relations: sorted(relations) })
  for (const t of models) out.push({ type: t })
  return { subscriptions: out }
}

/** Replace this client's subscription set on `stream` (POST /data/subscription/set). */
export async function setSubscriptions(client, items, opts) {
  const body = subscriptionBody(items)
  if (opts?.stream) body.stream = opts.stream
  if (typeof process !== 'undefined' && process.env?.SDK_DEBUG) {
    console.log('[sdk-sub] POST /data/subscription/set', body.subscriptions.map((s) => ({
      type: s.type, records: s.records?.length, operations: s.operations, entities: s.entities, relations: s.relations })))
  }
  const resp = await client._fetchAuth(`${client._endpoint}/data/subscription/set`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}))
    throw errorOr(data.error, resp.status, 'Subscription set failed')
  }
  return resp.json()
}
