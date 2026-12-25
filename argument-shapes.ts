// Pi converts by these keywords too, and walk does not follow them. It also converts by enum, but only to a member that
// the type's own conversion gives.
type Unfollowed = { [keyword in 'anyOf' | 'oneOf' | 'allOf' | 'const' | '$ref' | 'patternProperties' | 'prefixItems']?: never };
/** The JSON Schema the tools' parameters may use. Another type, or a keyword above, is a compile error where they are declared. */
export type ArgumentSchema = { [keyword: string]: unknown } & Unfollowed & (
  { type: 'string' | 'number' | 'integer' } | { type: 'array'; items: ArgumentSchema } |
  { type: 'object'; properties?: Record<string, ArgumentSchema>; required?: string[]; additionalProperties: false | ArgumentSchema });

const EXPECTED = { string: 'a string', number: 'a number', integer: 'an integer', object: 'an object', array: 'an array' };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function walk(value: unknown, schema: ArgumentSchema, path: string, required: boolean): void {
  const refuse = (note = ''): never => { throw new Error(`Invalid ${path}: expected ${EXPECTED[schema.type]}${note}`); };
  const at = (key: string | number) => path ? `${path}.${key}` : String(key);
  if (value === null) { if (required) refuse(', not null'); return; }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value === 'boolean') refuse();
    const number = typeof value === 'string' ? value.trim() ? Number(value) : NaN : value;
    if (typeof number === 'number' && !(schema.type === 'integer' ? Number.isInteger(number) : Number.isFinite(number))) refuse();
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return refuse();
    value.forEach((item, index) => walk(item, schema.items, at(index), true));
  } else if (schema.type === 'object' && record(value)) {
    const properties = schema.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) walk(item, properties[key]!, at(key), schema.required?.includes(key) ?? false);
      else if (schema.additionalProperties) walk(item, schema.additionalProperties, at(key), true);
    }
  }
}

/**
 * Pi converts arguments to the schema's types before it checks them. This refuses, on the arguments as the model sent
 * them, the conversions that can change what was meant (1.5 to 1, true to 1, "" to 0, "a" to ["a"], null to "null"). The
 * plain ones ("5" to 5, 42 to "42", an optional null to nothing) pass, and every other check stays with pi.
 */
export function checkArgumentShapes(input: unknown, parameters: ArgumentSchema): unknown {
  if (record(input)) walk(input, parameters, '', true);
  return input;
}
