// Google GenAI uses uppercase schema type names. Ollama expects JSON Schema.
// Only schema definitions from trusted backend code are accepted.
function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') throw new Error('AI_SCHEMA_INVALID');
  const result = {};
  for (const key of ['description', 'enum', 'required', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'additionalProperties']) {
    if (schema[key] !== undefined) result[key] = schema[key];
  }
  if (schema.type) result.type = Array.isArray(schema.type)
    ? schema.type.map(t => String(t).toLowerCase()) : String(schema.type).toLowerCase();
  if (schema.nullable && typeof result.type === 'string') result.type = [result.type, 'null'];
  if (schema.properties) result.properties = Object.fromEntries(
    Object.entries(schema.properties).map(([key, val]) => [key, normalizeSchema(val)])
  );
  if (schema.items) result.items = normalizeSchema(schema.items);
  return result;
}

function conforms(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (schema.type && !types.includes(actual) && !(types.includes('integer') && Number.isInteger(value))) return false;
  if (actual === 'number' && (!Number.isFinite(value) ||
    (schema.minimum !== undefined && value < schema.minimum) ||
    (schema.maximum !== undefined && value > schema.maximum))) return false;
  if (actual === 'string' && ((schema.minLength !== undefined && value.length < schema.minLength) ||
    (schema.maxLength !== undefined && value.length > schema.maxLength))) return false;
  if (actual === 'array') {
    if ((schema.minItems !== undefined && value.length < schema.minItems) ||
      (schema.maxItems !== undefined && value.length > schema.maxItems)) return false;
    if (schema.items && !value.every(item => conforms(item, schema.items))) return false;
  }
  if (actual === 'object') {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    for (const [key, field] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        if (!conforms(field, schema.properties[key])) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  return true;
}

module.exports = { normalizeSchema, conforms };
