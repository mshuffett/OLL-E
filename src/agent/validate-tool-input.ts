// Minimal structural validation of an LLM-emitted tool input against the
// tool's JSON Schema. The host normally hands `inputSchema` straight to the
// vendor and does not introspect it; here it introspects just enough to turn
// a wrong-shaped call into a legible, self-correcting error instead of letting
// it fall into execute() and throw an opaque runtime error (e.g. a Node
// `path.join(base, undefined)` TypeError leaked verbatim to the model).
//
// This matters most for *blind calls*: the catalog lists every tool by name,
// so the model can call a deferred tool whose schema it never loaded, guessing
// the parameter names. A guess that misses ("file" instead of "path") should
// teach the model the shape — "missing required property: path" plus the
// schema — not crash. That is the difference between a constraint that feels
// like physics and one that reads as a system glitch.
//
// Deliberately a tiny subset of JSON Schema: required properties,
// `additionalProperties: false`, and primitive type checks on declared
// properties. Deep/semantic constraints are left to the vendor and to a
// tool's own optional `validate()`.
//
// One wrong shape is common enough to repair rather than report: models emit
// a nested object/array parameter as a JSON *string* (`"deliver":
// "{\"kind\":\"telegram\"}"`), then anchor on their own rejected attempts and
// retry the same shape until the work is abandoned. `coerceToolInput` parses
// that string back into the declared type before validation runs, so the
// intent the model plainly had is carried out instead of dead-ending in a
// retry loop. It only ever repairs what parses to exactly the declared type;
// anything else falls through to the normal error.

/** Returns a list of human-legible problems; empty means the input is
 *  structurally acceptable. Permissive by design — an unrecognized or
 *  non-object schema validates to no problems rather than guessing. */
export function validateToolInput(
  schema: Record<string, unknown> | undefined,
  input: unknown,
): string[] {
  const problems: string[] = [];
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    return problems;
  }

  // No-arg tools are routinely called with undefined/null input; treat that
  // as an empty object so required-property checks (if any) still fire while
  // a legitimately argument-free call passes cleanly.
  const raw = input === undefined || input === null ? {} : input;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`expected an object input, got ${describe(raw)}`);
    return problems;
  }
  const obj = raw as Record<string, unknown>;

  const props =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};

  const required = Array.isArray(schema.required)
    ? (schema.required as string[])
    : [];
  for (const key of required) {
    if (obj[key] === undefined) problems.push(`missing required property: ${key}`);
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!(key in props)) problems.push(`unexpected property: ${key}`);
    }
  }

  for (const [key, spec] of Object.entries(props)) {
    if (obj[key] === undefined) continue;
    const t = spec?.type;
    // Only check single-type declarations; skip unions / untyped properties.
    if (typeof t === "string" && !matchesType(obj[key], t)) {
      problems.push(`property "${key}" must be ${t}, got ${describe(obj[key])}`);
    }
  }

  return problems;
}

/** Returns the input with stringified object/array properties parsed back into
 *  the type their schema declares. Non-mutating: a repaired input is a shallow
 *  copy, an untouched one is returned as-is. Top-level only, matching the
 *  validator's depth. */
export function coerceToolInput(
  schema: Record<string, unknown> | undefined,
  input: unknown,
): unknown {
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    return input;
  }

  // Whole-input case: some paths hand over the entire argument object as a
  // string. Parse it first, then repair its properties as usual.
  let raw = input;
  if (typeof raw === "string") {
    const whole = parseAs(raw, "object");
    if (whole === undefined) return input;
    raw = whole;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return input;

  const props =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};

  const obj = raw as Record<string, unknown>;
  let out = obj === input ? undefined : { ...obj };
  for (const [key, spec] of Object.entries(props)) {
    const t = spec?.type;
    // Single-type object/array declarations only. A `type: "string"` property
    // whose content happens to be JSON is a legitimate value, never a mistake.
    if (t !== "object" && t !== "array") continue;
    const value = obj[key];
    if (typeof value !== "string") continue;
    const parsed = parseAs(value, t);
    if (parsed === undefined) continue;
    out ??= { ...obj };
    out[key] = parsed;
  }

  return out ?? input;
}

/** Parses `text` as JSON, returning it only if it is exactly the declared type;
 *  undefined means "leave the original alone". */
function parseAs(text: string, type: "object" | "array"): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return matchesType(parsed, type) ? parsed : undefined;
}

/** Renders the problems plus the expected schema into one tool-result string
 *  the model can read and self-correct from in a single turn. */
export function formatInputError(
  toolName: string,
  problems: string[],
  schema: Record<string, unknown>,
): string {
  return [
    `input validation failed for ${toolName}:`,
    ...problems.map((p) => `  - ${p}`),
    ``,
    `expected input schema:`,
    JSON.stringify(schema, null, 2),
  ].join("\n");
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true; // unknown type keyword — don't reject
  }
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
