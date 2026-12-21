export const ERROR_CATEGORIES = {
  // auth
  UNAUTHORIZED:               'auth',
  CLIENT_NOT_FOUND:           'auth',
  CLIENT_INACTIVE:            'auth',
  PUBLIC_CLIENT_FORBIDDEN:    'auth',
  SESSION_NOT_FOUND:          'auth',
  SESSION_INACTIVE:           'auth',
  SESSION_CLIENT_MISMATCH:    'auth',
  RECORD_NOT_READABLE:        'auth',
  USER_TOKEN_FORBIDDEN:       'auth',
  TARGET_FORBIDDEN:           'auth',
  USER_NOT_FOUND:             'auth',
  USER_INACTIVE:              'auth',
  PROVISION_FORBIDDEN:        'auth',
  CLAIM_INVALID:              'auth',
  NO_TOKEN:                   'auth', // client-side: no token source configured — retrying can't fix it
  NO_ENDPOINT:                'validation', // client-side: no endpoint configured — retrying can't fix it
  IMMUTABLE_VERSION_ALTERED:  'validation',
  ENTITY_NAME_CONFLICT:       'validation',
  FIELD_KEY_CONFLICT:         'validation',
  SYSTEM_ENTITY_RLS:          'validation',
  RLS_GUARD_BROKEN:           'validation',
  VERSION_NAME_TAKEN:         'validation',
  INSECURE_CONTEXT:           'auth', // client-side: login on a plain-HTTP page — retrying can't fix it
  NO_LOGIN_STORE:             'auth', // client-side: no login store registered — retrying can't fix it
  LOGIN_NONCE_MISMATCH:       'auth',
  LOGIN_EXCHANGE_FAILED:      'auth',
  SILENT_TIMEOUT:             'auth',
  USERINFO_SUB_MISMATCH:      'auth',
  INVALID_CLIENT:             'auth',
  INVALID_SCOPE:              'auth',
  INVALID_AUDIENCE:           'auth',
  // OAuth error codes the IdP redirects back with (RFC 6749 4.1.2.1, OIDC 3.1.2.6)
  access_denied:              'auth',
  login_required:             'auth',
  consent_required:           'auth',
  interaction_required:       'auth',
  // iam
  FORBIDDEN:                  'iam',
  LINKS_DISABLED:             'iam',
  FORBIDDEN_OP:               'iam',
  ENTITY_FORBIDDEN:           'iam',
  ENTITY_NOT_READABLE:        'iam',
  RELATION_NOT_READABLE:      'iam',
  RELATION_FORBIDDEN:         'iam',
  ATTRIBUTE_FORBIDDEN:        'iam',
  ROW_FORBIDDEN:              'iam',
  CREATE_FORBIDDEN:           'iam',
  DELETE_FORBIDDEN:           'iam',
  SLOT_OCCUPIED:              'iam',
  SYSTEM_DATASET_ENGINE_OWNED: 'iam',
  SYSTEM_ENTITY_ALTERED:      'iam',
  ENGINE_OWNED:               'iam',
  // validation
  INVALID_BODY:               'validation',
  NO_OPERATIONS:              'validation',
  UNKNOWN_OP:                 'validation',
  UNKNOWN_OPERATOR:           'validation',
  INVALID_JOIN:               'validation',
  MISSING_ON:                 'validation',
  MISSING_ROOT:               'validation',
  UNKNOWN_TREE_RELATION:      'validation',
  MISSING_RECORDS:            'validation',
  EMPTY_RECORDS:              'validation',
  TOO_MANY_RECORDS:           'validation',
  MISSING_ENTITIES:           'validation',
  EMPTY_ENTITIES:             'validation',
  MISSING_RELATIONS:          'validation',
  EMPTY_RELATIONS:            'validation',
  INVALID_RELATION_NAME:      'validation',
  INVALID_SUBSCRIPTION:       'validation',
  INVALID_OPERATIONS:         'validation',
  INVALID_INTEREST:           'validation',
  EMPTY_INTEREST:             'validation',
  UNSUPPORTED_TYPE:           'validation',
  XSQL_PARSE_ERROR:           'validation',
  TEMPLATE_BAD_CTE:           'validation',
  TEMPLATE_UNBALANCED_PARENS: 'validation',
  TEMPLATE_ERROR:             'validation',
  TEMPLATE_PARAM_ERROR:       'validation',
  QUERY_NOT_SELECT:           'validation',
  PARAM_MISSING:              'validation',
  PARAM_TYPE_MISMATCH:        'validation',
  NOT_CONNECTED:              'validation', // client-side guard — retrying without connecting can't fix it
  LOGIN_STATE_UNKNOWN:        'validation',
  LOGIN_REQUIRES_CONFIDENTIAL_CLIENT: 'validation',
  XID_REQUIRED:               'validation',
  NAMESPACE_REQUIRED:         'validation',
  DUPLICATE_OPERATION:        'validation',
  BATCH_MEMBER_UNRESOLVED:    'validation',
  CONFIG_ERROR:               'validation',
  CLAIM_METHOD_NOT_ALLOWED:   'validation',
  PASSWORD_TOO_WEAK:          'validation',
  RETURN_URL_NOT_REGISTERED:  'validation',
  NAME_REQUIRED:              'validation',
  FILE_TOO_LARGE:             'validation',
  ZIP_TOO_LARGE:              'validation',
  UNSUPPORTED_MEDIA_TYPE:     'validation',
  RANGE_NOT_SATISFIABLE:      'validation',
  // not_found
  UNKNOWN_ENTITY:             'not_found',
  UNKNOWN_RELATION:           'not_found',
  UNKNOWN_TEMPLATE_RELATION:  'not_found',
  HISTORY_UNAVAILABLE:        'not_found', // no audit provider — retrying can't fix it
  NOT_FOUND:                  'not_found',
  FILE_NOT_FOUND:             'not_found',
  LINK_NOT_FOUND:             'not_found',
  FOLDER_NOT_FOUND:           'not_found',
  FOLDER_NOT_EMPTY:           'conflict',
  FOLDER_NAME_TAKEN:          'conflict',
  FOLDER_CYCLE:               'conflict',
  INVALID_NAME:               'validation',
  INVALID_ACCESS:             'validation',
  UNKNOWN_GRANTEE:            'validation',
  INVALID_PATH:               'validation',
  INVALID_SETTINGS:           'validation',
  INVALID_QUERY:              'validation',
  METHOD_NOT_ALLOWED:         'validation',
  INVALID_SLICE:              'validation',
  INVALID_EXPIRES:            'validation',
  FILES_UNAVAILABLE:          'not_found', // the files module is not running — retrying can't fix it
  AUDIT_UNAVAILABLE:          'not_found', // file writes need audit history and none is running
  FILES_MIGRATING:            'internal',  // uploads paused while files move to a new store — retry shortly
  // conflict (e.g., DB constraint violations the server translates)
  FK_VIOLATION:               'conflict',
  MODEL_BUSY:                 'conflict',
  UNIQUE_VIOLATION:           'conflict',
  FILE_NAME_TAKEN:            'conflict',
  FILE_CHANGED:               'conflict',
  FILE_NOT_READY:             'conflict',
  VERSION_EXPIRED:            'not_found',
  CHECK_VIOLATION:            'conflict',
  NOT_NULL_VIOLATION:         'conflict',
  // validation (engine codes)
  BAD_ARGS_SHAPE:             'validation',
  BAD_DATA_SHAPE:             'validation',
  BAD_OP:                     'validation',
  BAD_ORDER_BY_SHAPE:         'validation',
  BAD_REQUEST:                'validation',
  BETWEEN_UPPER_REQUIRED:     'validation',
  CLIENT_REQUIRED:            'validation',
  CURSOR_REQUIRED:            'validation',
  DELETE_BATCH_LIMIT:         'validation',
  DIFF_TIMESTAMPS_REQUIRED:   'validation',
  ERASE_UNSUPPORTED:          'validation',
  INVALID_FILTER:             'validation',
  INVALID_LOG_CONFIG:         'validation',
  INVALID_LOG_CONFIG_ACTION:  'validation',
  INVALID_LOG_FILTER:         'validation',
  INVALID_OPERATION:          'validation',
  INVALID_ORDER:              'validation',
  INVALID_SELECTION:          'validation',
  INVALID_SELECTIONS:         'validation',
  INVALID_TEMPLATE_IDENTIFIER: 'validation',
  INVALID_TIMESTAMP:          'validation',
  INVALID_VALUE:              'validation',
  MISSING_ENTITY:             'validation',
  MISSING_REFS:               'validation',
  NON_UNIQUE_MATCH:           'validation',
  OP_REQUIRED:                'validation',
  PARAM_OPTIONAL_IN_OR:       'validation',
  RECORD_XID_REQUIRED:        'validation',
  SCHEMA_MISSING_CARDINALITY: 'validation',
  TYPE_MISMATCH:              'validation',
  UNIQUE_KEY_REQUIRED:        'validation',
  // not_found (engine codes)
  DOC_NOT_FOUND:              'not_found',
  REF_NOT_FOUND:              'not_found',
  SCHEMA_UNKNOWN_ATTRIBUTE:   'not_found',
  SCHEMA_UNKNOWN_ENTITY:      'not_found',
  SCHEMA_UNKNOWN_RELATION:    'not_found',
  UNKNOWN_ATTRIBUTE:          'not_found',
  UNKNOWN_ROLE:               'not_found',
  // conflict (engine codes)
  CONSTRAINT_VIOLATION:       'conflict',
  DEPENDENT_OBJECTS:          'conflict',
  GUARD_VIOLATION:            'conflict',
  HOOK_REFUSED:               'conflict',
  LOCKED:                     'conflict',
  SCHEMA_CONFLICT:            'conflict',
  // internal (engine codes)
  DB_UNAVAILABLE:             'internal',
  // rate / capacity
  TIMEOUT:                    'rate_limit',
  SERVER_BUSY:                'rate_limit',
  // network
  NETWORK_ERROR:              'network',
  // internal — fallback
  INTERNAL_ERROR:             'internal',
  OPERATION_ERROR:            'internal',
  HTTP_ERROR:                 'internal',
  OPERATION_FAILED:           'internal',
  USERINFO_FAILED:            'internal',
}

const RETRYABLE_CATEGORIES = new Set(['network', 'rate_limit', 'internal'])

/** Every error the SDK throws: a stable `code`, its `category`, and whether a retry may succeed. */
export class SynthigyError extends Error {
  constructor(message, code, details, extras) {
    super(message)
    this.name      = 'SynthigyError'
    this.code      = code
    this.category  = ERROR_CATEGORIES[code] ?? 'internal'
    this.retryable = typeof extras?.retryable === 'boolean'
      ? extras.retryable
      : Object.hasOwn(ERROR_CATEGORIES, code) && RETRYABLE_CATEGORIES.has(this.category)
    if (details !== undefined) this.details = details
    if (extras) {
      for (const k of EXTRA_FIELDS) if (extras[k] !== undefined) this[k] = extras[k]
    }
  }
}

const EXTRA_FIELDS = ['hint', 'rule', 'doc', 'available', 'path', 'entity', 'attribute', 'relation', 'operator',
  'requestId', 'status', 'line', 'col', 'start', 'end', 'diagnostics']

/** A SynthigyError from a server error object. */
export function errorFromServer(err, status, requestId) {
  const extras = { retryable: err.retryable, requestId, status }
  for (const k of EXTRA_FIELDS) if (k !== 'requestId' && k !== 'status') extras[k] = err[k]
  return new SynthigyError(err.message, err.code, err.details, extras)
}

/** errorFromServer for an error that may be missing, or lack its message or code. */
export function errorOr(err, status, message, code = 'HTTP_ERROR') {
  return errorFromServer({ ...err, message: err?.message || message, code: err?.code || code }, status)
}

// failures before the request left: a retry cannot repeat a write
const NOT_SENT = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])

/** A fetch rejection as NETWORK_ERROR; the caller's own abort and SynthigyErrors pass through. */
export function transportError(e, callerSignal) {
  const timedOut = e?.name === 'TimeoutError'
  if (e instanceof SynthigyError || (!timedOut && callerSignal?.aborted)) return e
  const cause = e?.cause?.code ?? e?.cause?.message ?? e?.message
  const err = new SynthigyError(
    timedOut ? 'The request timed out' : `The connection failed${cause ? ` (${cause})` : ''}`,
    'NETWORK_ERROR', undefined, { retryable: !timedOut && NOT_SENT.has(e?.cause?.code) })
  err.cause = e
  return err
}
