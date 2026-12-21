import { SynthigyClient } from './client.js'
import { SynthigyError } from './errors.js'

export { SynthigyError } from './errors.js'
export { PLATFORM_AUDIENCE } from './tokens.js'
export { eq, neq, gt, gte, lt, lte, in_, nin, like, ilike, isNull, isNotNull, and, or, not } from './filters.js'
export { rel } from './selection.js'
export { composeTree, composeForest } from './tree.js'
export { newXid } from './ids.js'
export { op, typedOp, decodeOperationResult } from './ops.js'
export { MemoryLoginStore } from './login.js'
export { createBrowserLogin, silentCallback } from './browser-login.js'
export { Watch, SchemaWatch, WatchError } from './watch.js'
export { QueryWatch, SqlTemplateWatch } from './watch-query.js'

/** A client of one Synthigy endpoint. */
export function createClient(config = {}) {
  return new SynthigyClient(config)
}

let defaultClient = null

/** Install a client as the module-wide default for the bare verbs below, closing any previous one. */
export function connect(config = {}) {
  const prev = defaultClient
  defaultClient = new SynthigyClient(config)
  if (prev) prev.close()
  return defaultClient
}

/** Close and uninstall the default client; a no-op when not connected. */
export function disconnect() {
  const prev = defaultClient
  defaultClient = null
  if (prev) prev.close()
}

/** The default client, or null when not connected. */
export function getClient() {
  return defaultClient
}

function dflt() {
  if (!defaultClient) throw new SynthigyError('not connected — call connect() first', 'NOT_CONNECTED')
  return defaultClient
}

export const search           = (...a) => dflt().search(...a)
export const get              = (...a) => dflt().get(...a)
export const sync             = (...a) => dflt().sync(...a)
export const stack            = (...a) => dflt().stack(...a)
export const slice            = (...a) => dflt().slice(...a)
export const purge            = (...a) => dflt().purge(...a)
export const claim            = (...a) => dflt().claim(...a)
export const renew            = (...a) => dflt().renew(...a)
export const release          = (...a) => dflt().release(...a)
export const sqlTemplate      = (...a) => dflt().sqlTemplate(...a)
export const query            = (...a) => dflt().query(...a)
export const searchTree       = (...a) => dflt().searchTree(...a)
export const getTree          = (...a) => dflt().getTree(...a)
export const exec             = (...a) => dflt().exec(...a)
const remove                  = (...a) => dflt().delete(...a)
export { remove as delete }

export const schema           = (...a) => dflt().schema(...a)
export const lint             = (...a) => dflt().lint(...a)
export const compile          = (...a) => dflt().compile(...a)
export const onboard          = (...a) => dflt().onboard(...a)
export const onboardComplete  = (...a) => dflt().onboardComplete(...a)
export const deploy           = (...a) => dflt().deploy(...a)
export const destroy          = (...a) => dflt().destroy(...a)
export const deployedModel    = (...a) => dflt().deployedModel(...a)
export const runtimeModel     = (...a) => dflt().runtimeModel(...a)
export const whoami           = (...a) => dflt().whoami(...a)
export const token            = (...a) => dflt().token(...a)
export const history          = () => dflt().history
export const files            = () => dflt().files
export const login            = () => dflt().login

export const listen           = (...a) => dflt().listen(...a)
export const watch            = (...a) => dflt().watch(...a)
export const watchSchema      = (...a) => dflt().watchSchema(...a)
export const watchQuery       = (...a) => dflt().watchQuery(...a)
export const watchSqlTemplate = (...a) => dflt().watchSqlTemplate(...a)
export const subscriptions    = (...a) => dflt().subscriptions(...a)
