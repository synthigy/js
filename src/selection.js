/** A relation selection with args, an alias, or several occurrences of one relation. */
export function rel(selections, args, alias) {
  const config = { selections: normalizeSelection(selections) }
  if (args) config.args = args
  if (alias) config.alias = alias
  return config
}

/** An XSQL document: a source starting with `@` keeps its verb, a bare body gets `@<op> _q`. */
export function xsqlDocument(source, op) {
  return source.trimStart().startsWith('@') ? source : `@${op} _q\n${source}`
}

const relConfigs = (configs) => configs.map((config) => ({
  ...config,
  ...(config.selections ? { selections: normalizeSelection(config.selections) } : {}),
}))

/** A selection in its wire form: shorthand objects and string lists become relation configs. */
export function normalizeSelection(selection) {
  if (selection === null || selection === undefined) return selection
  if (selection === true) return null
  if (Array.isArray(selection)) {
    if (selection.length > 0 && typeof selection[0] === 'string') return Object.fromEntries(selection.map((f) => [f, null]))
    return relConfigs(selection)
  }
  if (typeof selection !== 'object') return selection

  const normalized = {}
  for (const [key, value] of Object.entries(selection)) {
    if (value === null || value === undefined || value === true) normalized[key] = null
    else if (Array.isArray(value)) {
      normalized[key] = value.length > 0 && typeof value[0] === 'string'
        ? [{ selections: normalizeSelection(value) }]
        : relConfigs(value)
    } else if (typeof value === 'object') {
      normalized[key] = 'selections' in value
        ? [{ ...value, selections: normalizeSelection(value.selections) }]
        : [{ selections: normalizeSelection(value) }]
    } else normalized[key] = value
  }
  return normalized
}
