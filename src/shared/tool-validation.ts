interface ParameterSchema {
  type?: string
  enum?: unknown[]
  properties?: Record<string, unknown>
  required?: string[]
  items?: ParameterSchema
}

/** Validate the same parameter contract advertised to the model before approval. */
export function validateToolArguments(value: unknown, schema: ParameterSchema, path = 'arguments', depth = 0): void {
  if (depth > 10) throw new Error('Tool arguments are too deeply nested')
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} must be an object`)
    const object = value as Record<string, unknown>
    for (const key of schema.required || []) if (object[key] === undefined) throw new Error(`${path}.${key} is required`)
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (object[key] !== undefined) {
        if (!child || typeof child !== 'object') throw new Error('Invalid tool parameter schema')
        validateToolArguments(object[key], child as ParameterSchema, `${path}.${key}`, depth + 1)
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > 1000) throw new Error(`${path} must be an array of at most 1000 items`)
    for (const child of value) validateToolArguments(child, schema.items || {}, `${path}[]`, depth + 1)
  } else if (schema.type && typeof value !== schema.type) {
    throw new Error(`${path} must be ${schema.type}`)
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${path} must be finite`)
  if (typeof value === 'string' && value.length > 1_000_000) throw new Error(`${path} exceeds the size limit`)
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${path} has an unsupported value`)
}
