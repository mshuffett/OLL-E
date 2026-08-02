import { describe, expect, it } from "bun:test";
import {
  coerceToolInput,
  formatInputError,
  validateToolInput,
} from "../src/agent/validate-tool-input.ts";

const readExtFileSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
  },
  required: ["name", "path"],
  additionalProperties: false,
};

const scheduleSchema = {
  type: "object",
  properties: {
    cron: { type: "string" },
    deliver: { type: "object" },
    tags: { type: "array" },
    note: { type: "string" },
    payload: { type: ["object", "string"] },
    freeform: {},
  },
  required: ["cron"],
};

describe("validateToolInput", () => {
  it("accepts a correct call", () => {
    expect(
      validateToolInput(readExtFileSchema, { name: "claude-code", path: "index.ts" }),
    ).toEqual([]);
  });

  it("catches the blind-call param-name miss (file vs path)", () => {
    // The exact failure from the log: model guessed `file` instead of `path`.
    const problems = validateToolInput(readExtFileSchema, {
      name: "claude-code",
      file: "index.ts",
    });
    expect(problems).toContain("missing required property: path");
    expect(problems).toContain("unexpected property: file");
  });

  it("flags a type mismatch on a declared property", () => {
    expect(
      validateToolInput(readExtFileSchema, { name: 7, path: "index.ts" }),
    ).toContain('property "name" must be string, got number');
  });

  it("passes no-arg tools called with undefined or null input", () => {
    const noArg = { type: "object", properties: {}, additionalProperties: false };
    expect(validateToolInput(noArg, undefined)).toEqual([]);
    expect(validateToolInput(noArg, null)).toEqual([]);
    expect(validateToolInput(noArg, {})).toEqual([]);
  });

  it("passes optional-arg tools (no required) with extra-free input", () => {
    const optional = {
      type: "object",
      properties: { commands: { type: "array" } },
      additionalProperties: false,
    };
    expect(validateToolInput(optional, {})).toEqual([]);
    expect(validateToolInput(optional, { commands: ["claude"] })).toEqual([]);
  });

  it("allows extra props when additionalProperties is not false", () => {
    const loose = { type: "object", properties: { a: { type: "string" } } };
    expect(validateToolInput(loose, { a: "x", b: "y" })).toEqual([]);
  });

  it("is permissive on non-object or absent schemas", () => {
    expect(validateToolInput(undefined, { anything: true })).toEqual([]);
    expect(validateToolInput({ type: "string" }, "hello")).toEqual([]);
  });

  it("reports a non-object input for an object schema", () => {
    expect(validateToolInput(readExtFileSchema, "claude-code")).toContain(
      "expected an object input, got string",
    );
  });

  it("validates a coerced call that would have failed raw", () => {
    // The 2026-07-30 schedule_task incident: `deliver` emitted as a string.
    const raw = { cron: "0 8 * * *", deliver: '{"kind":"telegram","chatId":"137666123"}' };
    expect(validateToolInput(scheduleSchema, raw)).toContain(
      'property "deliver" must be object, got string',
    );
    expect(
      validateToolInput(scheduleSchema, coerceToolInput(scheduleSchema, raw)),
    ).toEqual([]);
  });

  it("formats an error carrying the schema for self-correction", () => {
    const msg = formatInputError(
      "read_extension_file",
      ["missing required property: path"],
      readExtFileSchema,
    );
    expect(msg).toContain("input validation failed for read_extension_file");
    expect(msg).toContain("missing required property: path");
    expect(msg).toContain('"path"'); // schema is embedded so the model sees the shape
  });
});

describe("coerceToolInput", () => {
  it("parses a stringified object into an object-typed property", () => {
    const out = coerceToolInput(scheduleSchema, {
      cron: "0 8 * * *",
      deliver: '{"kind":"telegram","chatId":"137666123"}',
    }) as Record<string, unknown>;
    expect(out.deliver).toEqual({ kind: "telegram", chatId: "137666123" });
    expect(out.cron).toBe("0 8 * * *");
  });

  it("parses a stringified array into an array-typed property", () => {
    const out = coerceToolInput(scheduleSchema, {
      cron: "@daily",
      tags: '["digest","morning"]',
    }) as Record<string, unknown>;
    expect(out.tags).toEqual(["digest", "morning"]);
  });

  it("does not mutate the caller's input", () => {
    const input = { cron: "@daily", deliver: '{"kind":"cli"}' };
    coerceToolInput(scheduleSchema, input);
    expect(input.deliver).toBe('{"kind":"cli"}');
  });

  it("leaves malformed JSON alone so validation reports the real problem", () => {
    const input = { cron: "@daily", deliver: '{"kind":"telegram"' };
    const out = coerceToolInput(scheduleSchema, input) as Record<string, unknown>;
    expect(out.deliver).toBe('{"kind":"telegram"');
    expect(validateToolInput(scheduleSchema, out)).toContain(
      'property "deliver" must be object, got string',
    );
  });

  it("leaves a string that parses to the wrong type alone", () => {
    const out = coerceToolInput(scheduleSchema, {
      cron: "@daily",
      deliver: "42",
      tags: '{"a":1}',
    }) as Record<string, unknown>;
    expect(out.deliver).toBe("42");
    expect(out.tags).toBe('{"a":1}');
    const problems = validateToolInput(scheduleSchema, out);
    expect(problems).toContain('property "deliver" must be object, got string');
    expect(problems).toContain('property "tags" must be array, got string');
  });

  it("leaves a string that parses to null or an array alone for object props", () => {
    const out = coerceToolInput(scheduleSchema, {
      cron: "@daily",
      deliver: "[1,2]",
    }) as Record<string, unknown>;
    expect(out.deliver).toBe("[1,2]");
  });

  it("never touches a string-typed property whose value looks like JSON", () => {
    const note = '{"kind":"telegram"}';
    const out = coerceToolInput(scheduleSchema, { cron: "@daily", note }) as Record<
      string,
      unknown
    >;
    expect(out.note).toBe(note); // byte-identical, still a string
  });

  it("parses a wholly stringified input when the schema is an object", () => {
    const out = coerceToolInput(
      scheduleSchema,
      '{"cron":"@daily","deliver":"{\\"kind\\":\\"cli\\"}"}',
    ) as Record<string, unknown>;
    expect(out.cron).toBe("@daily");
    expect(out.deliver).toEqual({ kind: "cli" }); // properties repaired too
    expect(validateToolInput(scheduleSchema, out)).toEqual([]);
  });

  it("leaves a whole-input string that is not JSON alone", () => {
    expect(coerceToolInput(scheduleSchema, "just a string")).toBe("just a string");
    expect(coerceToolInput(scheduleSchema, "[1,2]")).toBe("[1,2]");
  });

  it("passes real objects and arrays through unchanged", () => {
    const input = { cron: "@daily", deliver: { kind: "cli" }, tags: ["a"] };
    expect(coerceToolInput(scheduleSchema, input)).toBe(input);
  });

  it("skips union and untyped property declarations", () => {
    const out = coerceToolInput(scheduleSchema, {
      cron: "@daily",
      payload: '{"a":1}',
      freeform: '{"b":2}',
    }) as Record<string, unknown>;
    expect(out.payload).toBe('{"a":1}');
    expect(out.freeform).toBe('{"b":2}');
  });

  it("is inert on absent, non-object, or property-free schemas", () => {
    expect(coerceToolInput(undefined, { a: '{"b":1}' })).toEqual({ a: '{"b":1}' });
    expect(coerceToolInput({ type: "string" }, '{"a":1}')).toBe('{"a":1}');
    expect(coerceToolInput({ type: "object" }, { a: '{"b":1}' })).toEqual({
      a: '{"b":1}',
    });
    expect(coerceToolInput(scheduleSchema, undefined)).toBe(undefined);
    expect(coerceToolInput(scheduleSchema, null)).toBe(null);
  });
});
