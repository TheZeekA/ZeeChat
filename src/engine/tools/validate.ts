// Lightweight JSON-schema check for tool-call arguments: enough of the spec to catch what models get
// wrong (missing required fields, wrong types, values outside an enum, unexpected keys). Keywords it
// does not know ($ref, anyOf, formats…) are ignored, so a valid call is never rejected because of them.

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** JSON type name of a value ("integer" is reported as "number"). */
function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function matchesType(v: unknown, type: string): boolean {
  switch (type) {
    case "string":
    case "boolean":
      return typeof v === type;
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "object":
      return isObject(v);
    case "array":
      return Array.isArray(v);
    case "null":
      return v === null;
    default:
      return true; // unknown type keyword: don't judge
  }
}

const show = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

function check(schema: unknown, value: unknown, path: string, errors: string[]): void {
  if (!isObject(schema)) return;
  const s = schema as Schema;

  const types = typeof s.type === "string" ? [s.type] : Array.isArray(s.type) ? s.type.filter((t): t is string => typeof t === "string") : [];
  if (types.length && !types.some((t) => matchesType(value, t))) {
    errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(value)} ${show(value)}`);
    return;
  }

  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${s.enum.map(show).join(", ")} (got ${show(value)})`);
  }

  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    if (Array.isArray(s.required)) {
      for (const k of s.required) {
        if (typeof k === "string" && !(k in value)) errors.push(`${path}: missing required property "${k}"`);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (k in props) check(props[k], v, `${path}.${k}`, errors);
      else if (s.additionalProperties === false) {
        const known = Object.keys(props);
        errors.push(`${path}: unexpected property "${k}"${known.length ? ` (allowed: ${known.join(", ")})` : ""}`);
      } else if (isObject(s.additionalProperties)) check(s.additionalProperties, v, `${path}.${k}`, errors);
    }
  }

  if (Array.isArray(value) && isObject(s.items)) {
    value.forEach((item, i) => check(s.items, item, `${path}[${i}]`, errors));
  }
}

/** Validates tool-call arguments against the tool's parameter schema. Empty array = valid. */
export function validateArgs(schema: unknown, args: unknown): string[] {
  const errors: string[] = [];
  check(schema, args, "arguments", errors);
  return errors;
}
