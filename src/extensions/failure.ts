// Extension failure taxonomy.
//
// Until this module existed the lifecycle could not tell "your code is
// broken" from "the world was briefly unreachable": a smoke that hit the
// network 4s after boot threw, and the extension stayed unregistered
// forever. One classification decides whether the recovery supervisor
// converges back to the last known-good state or leaves the failure for a
// human.
//
// Pure — zero imports, by design. The pattern-table style is copied from
// src/llm/cli-brain/spawn.ts rather than imported from it: the extension
// layer must not take a dependency on the LLM subsystem.

export type FailureClass = "transient" | "permanent";

export interface ClassifiedFailure {
  classification: FailureClass;
  /** Machine-readable signal that decided it — "code:ECONNREFUSED",
   *  "name:AbortError", "message:auth", "default:unknown". Rides the
   *  durable event so a later reader can audit the call. */
  reason: string;
  /** The top-level error message, for display. */
  message: string;
}

/** How far down the `cause` chain to look. Deep enough for
 *  wrapper → fetch → socket; shallow enough to never walk a cycle far. */
const MAX_CAUSE_DEPTH = 5;

/** Error names that are always the extension's own code being wrong. */
const PERMANENT_NAMES = new Set(["SyntaxError", "ReferenceError"]);

/** Node/undici error codes that mean the world was unreachable, not that
 *  the code is wrong. */
const TRANSIENT_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
];

const TRANSIENT_NAMES = new Set(["AbortError", "TimeoutError"]);

const PERMANENT_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\b(401|403)\b/, reason: "message:http-auth" },
  { re: /unauthorized|forbidden/i, reason: "message:auth" },
  { re: /invalid[ _-]?(token|key|api[ _-]?key|credential)/i, reason: "message:credential" },
  { re: /manifest name .* != dir/, reason: "message:manifest-name" },
  { re: /has no register\(\)/, reason: "message:no-register" },
  { re: /manifest\[[^\]]*\]:/, reason: "message:manifest-invalid" },
];

// Wild agent-authored smokes catch and rethrow with a flattened string
// ("… — Unable to connect"), losing the cause chain. So every code also
// gets matched as bare text in the message, and the prose patterns below
// carry the cases where only prose survives.
const FLATTENED_CODE_RE = new RegExp(`\\b(${TRANSIENT_CODES.join("|")})\\b`);

const TRANSIENT_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /unable to connect/i, reason: "message:unable-to-connect" },
  { re: /fetch failed/i, reason: "message:fetch-failed" },
  { re: FLATTENED_CODE_RE, reason: "message:code" },
  { re: /timed?[ -]?out/i, reason: "message:timeout" },
  { re: /\b(429|500|502|503|504|529)\b/, reason: "message:http-status" },
  {
    re: /rate limit|overloaded|temporarily|try again|service unavailable/i,
    reason: "message:upstream-busy",
  },
];

interface Frame {
  code?: string;
  name?: string;
  message: string;
}

/** Flatten the cause chain into frames. Non-object links (a thrown string)
 *  contribute a message-only frame and end the walk. */
function frames(err: unknown): Frame[] {
  const out: Frame[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur != null; depth++) {
    if (typeof cur !== "object") {
      out.push({ message: String(cur) });
      break;
    }
    const o = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    out.push({
      code: typeof o.code === "string" ? o.code : undefined,
      name: typeof o.name === "string" ? o.name : undefined,
      message: typeof o.message === "string" ? o.message : "",
    });
    cur = o.cause;
  }
  return out;
}

function match(
  text: string,
  patterns: Array<{ re: RegExp; reason: string }>,
): string | undefined {
  for (const p of patterns) {
    if (p.re.test(text)) return p.reason;
  }
  return undefined;
}

/**
 * Decide whether a failure is worth retrying. Precedence:
 *   1. permanent by positive evidence (broken code, rejected credentials,
 *      an invalid manifest) — never retried;
 *   2. transient by error code, error name, or message prose;
 *   3. default transient. A false "permanent" is the expensive error: it
 *      silently drops a capability forever. A false "transient" costs a
 *      few bounded retries and then escalates anyway.
 */
export function classifyFailure(err: unknown): ClassifiedFailure {
  const chain = frames(err);
  const message = chain[0]?.message || String(err);

  for (const f of chain) {
    if (f.name && PERMANENT_NAMES.has(f.name)) {
      return { classification: "permanent", reason: `name:${f.name}`, message };
    }
    const hit = match(f.message, PERMANENT_PATTERNS);
    if (hit) return { classification: "permanent", reason: hit, message };
  }

  for (const f of chain) {
    if (f.code && TRANSIENT_CODES.includes(f.code)) {
      return { classification: "transient", reason: `code:${f.code}`, message };
    }
    if (f.name && TRANSIENT_NAMES.has(f.name)) {
      return { classification: "transient", reason: `name:${f.name}`, message };
    }
    const hit = match(f.message, TRANSIENT_PATTERNS);
    if (hit) return { classification: "transient", reason: hit, message };
  }

  return { classification: "transient", reason: "default:unknown", message };
}
