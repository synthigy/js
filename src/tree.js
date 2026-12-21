function parentId(record, on) {
  if (!record) return null
  for (const k of [on, on.replace(/-/g, '_'), on.replace(/_/g, '-')]) {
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
  if (visited.has(id)) return null
  visited.add(id)
  const result = {
    ...byId.get(id),
    [childrenKey]: (kids.get(id) ?? [])
      .map((cid) => buildSubtree(byId, kids, childrenKey, cid, visited))
      .filter((x) => x !== null),
  }
  visited.delete(id)
  return result
}

/** Nest a flat tree result under `rootId` (first record when omitted); null when the root is absent. */
export function composeTree(records, { on, rootId, childrenKey = '_children' } = {}) {
  if (!Array.isArray(records) || records.length === 0) return null
  if (!on) throw new Error('composeTree: `on` (relation name) is required')
  const { byId, kids } = buildIndexes(records, on)
  const root = rootId ?? recordId(records[0])
  return byId.has(root) ? buildSubtree(byId, kids, childrenKey, root, new Set()) : null
}

/** Nest a flat result into one tree per record whose parent is not in the set. */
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
  return rootIds.map((id) => buildSubtree(byId, kids, childrenKey, id, new Set()))
}
