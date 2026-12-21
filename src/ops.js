import { errorFromServer } from './errors.js'
import { normalizeSelection, xsqlDocument } from './selection.js'

/** Wire operations as values, for `exec` batches. */
export const op = {
  search:      (entity, args, selection) => ({ op: 'search',      entity, args, selections: normalizeSelection(selection) }),
  get:         (entity, args, selection) => ({ op: 'get',         entity, args, selections: normalizeSelection(selection) }),
  sync:        (entity, data, returning) => ({ op: 'sync',        entity, data, returning: returning === true }),
  stack:       (entity, data, returning) => ({ op: 'stack',       entity, data, returning: returning === true }),
  slice:       (entity, args, selection) => ({ op: 'slice',       entity, args, selections: normalizeSelection(selection) }),
  delete:      (entity, data)            => ({ op: 'delete',      entity, data }),
  purge:       (entity, args, selection) => ({ op: 'purge',       entity, args, selections: normalizeSelection(selection) }),
  claim:       (entity, args, selection) => ({ op: 'claim',       entity, args, selections: normalizeSelection(selection) }),
  release:     (entity, data)            => ({ op: 'release',     entity, data }),
  searchTree:  (entity, on, args, sel)   => ({ op: 'search-tree', entity, on, args, selections: normalizeSelection(sel) }),
  getTree:     (entity, root, on, sel)   => ({ op: 'get-tree',    entity, root, on, selections: normalizeSelection(sel) }),
  sqlTemplate: (template, params)        => ({ op: 'sql-template', template, params: params || [] }),
  query:       (xsql, params, verb = 'search') => ({ op: 'xsql', xsql: xsqlDocument(xsql, verb), ...(params !== undefined && { params }) }),
  deployedModel: () => ({ op: 'deployed-model' }),
  runtimeModel: () => ({ op: 'runtime-model' }),
  whoami:       ()                       => ({ op: 'whoami' }),
  deploy:       (exportContents)         => ({ op: 'deploy', data: exportContents }),
  destroy:      (datasetXid)             => ({ op: 'delete', entity: 'dataset', data: { xid: datasetXid } }),
}

/** A generated op as a value: the wire operation plus how its result slot decodes. */
export function typedOp(operation, unwrap = 'raw') {
  return { operation, unwrap }
}

/** One /data result slot: a failed op is a SynthigyError value, `get` a record or null, `slice` a map, `raw` as-is, else rows. */
export function decodeOperationResult(r, unwrap = 'raw') {
  if (!r?.ok) {
    const e = r?.error ?? {}
    return errorFromServer({ ...e, message: e.message || 'operation failed', code: e.code || 'OPERATION_FAILED' }, undefined, r?._requestId)
  }
  if (unwrap === 'get') return r.data ?? null
  if (unwrap === 'slice') return r.data ?? {}
  if (unwrap === 'raw') return r.data
  return r.data ?? []
}
