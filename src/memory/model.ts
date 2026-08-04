// Thinking-model preference — the model an agent chooses to think with.
//
// "Switch itself to opus 4.8 and persist it" lands here. The choice is a
// memory, not host config: the model an agent reasons in is part of its
// identity, so it lives on the same persistent surface as principles and
// identity (LOG 2026-06-08). The agent writes it through `set_thinking_model`
// (a validating front door to memory_write); the daemon reads it back here at
// loop start and passes it as the loop's `model`.
//
// This is a thin instance of the scalar-preference pattern ([[scalar-pref.ts]]):
// one canonical private row, body line 1 = the model id, the rest = the
// switch's justification (which survives in the memory.wrote event log).

import { and, eq, sql } from "drizzle-orm";
import type { Store } from "../store/db.ts";
import { tables } from "../store/index.ts";
import { hasPostedPrice } from "../llm/pricing.ts";
import { resolveScalarPref, findScalarPrefId } from "./scalar-pref.ts";

/** Role tag the thinking-model preference memory carries. Dedicated so the
 *  resolver query is unambiguous and the row never collides with a casual
 *  `preference` the agent writes about something else. */
export const THINKING_MODEL_ROLE = "thinking-model";

/** Title every thinking-model memory carries — stable so an update reuses
 *  one canonical row rather than accreting a new row per switch. */
export const THINKING_MODEL_TITLE = "thinking-model";

/** Event `set_thinking_model` publishes when it commits a model the provider
 *  serves but this host has no posted rate for (LOG 2026-08-04). Written only
 *  *after* a successful provider probe, so the row is a durable record of that
 *  probe's verdict — the persistence that lets a boot-time resolver trust a
 *  model it can't price and can't re-probe. */
export const MODEL_UNPRICED_SELECTED = "model.unpriced-selected" as const;

/** True iff the durable log proves this agent probe-verified this exact model.
 *
 *  Defensive by construction: the payload is read as raw text and parsed per
 *  row, so one malformed row can't throw the query or admit a model. Anything
 *  that isn't an object with a matching `model` string is a no. */
function probeVerified(store: Store, agentId: string, model: string): boolean {
  const rows = store
    .select({ raw: sql<string>`${tables.events.payload}` })
    .from(tables.events)
    .where(
      and(
        eq(tables.events.type, MODEL_UNPRICED_SELECTED),
        eq(tables.events.actorId, agentId),
      ),
    )
    .all();
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw;
    } catch {
      continue; // malformed row — proves nothing
    }
    if (typeof payload !== "object" || payload === null) continue;
    if ((payload as { model?: unknown }).model === model) return true;
  }
  return false;
}

/** The agent's chosen model, or undefined to fall back to the adapter
 *  default. Two things admit a stored model: a posted price, or a durable
 *  `model.unpriced-selected` record proving this agent probe-verified it
 *  (LOG 2026-08-04) — the provider is the authority on what exists, and that
 *  event is its verdict, persisted where boot can read it with no network in
 *  reach. Anything else — malformed, unpriced-and-unverified, or the explicit
 *  "default" sentinel — resolves to undefined, meaning "use the default
 *  model," never a crash. (Provider is anthropic-only in v0.)
 *
 *  Honest exposure: a once-verified model the provider later retires will 400
 *  at loop start. That is the same risk a retired *priced* model already
 *  carries — the price table is no fresher than the event log — and
 *  `OLLE_MODEL` is the human rescue hatch for both. */
export function resolveThinkingModel(store: Store, agentId: string): string | undefined {
  const model = resolveScalarPref(store, agentId, THINKING_MODEL_ROLE);
  if (!model) return undefined;
  return hasPostedPrice("anthropic", model) || probeVerified(store, agentId, model)
    ? model
    : undefined;
}

/** Find the agent's existing thinking-model memory id, if any. The switch
 *  tool reuses it (update) so identity stays one canonical row. */
export function findThinkingModelMemoryId(store: Store, agentId: string): string | undefined {
  return findScalarPrefId(store, agentId, THINKING_MODEL_ROLE);
}

/** Boot-time model resolution with a human rescue hatch.
 *
 *  Precedence: `OLLE_MODEL` env override (if priced) → thinking-model memory
 *  → undefined (adapter default). The override is the escape hatch for a
 *  self-bricked agent: if a switch somehow lands a model the API rejects,
 *  the agent can't run a turn to fix itself, but a human can force a
 *  known-good model at boot without touching the store. `OLLE_MODEL=default`
 *  forces the host default, ignoring the memory. An unpriced override is
 *  ignored (falls through), so a typo can't brick the rescue.
 *
 *  The override stays price-gated even though the memory path no longer is:
 *  a memory's unpriced model was proven by a real probe, while an override is
 *  hand-typed at boot with nothing to check it against. Different evidence,
 *  different gate. */
export function resolveBootModel(
  store: Store,
  agentId: string,
  override: string | undefined = process.env.OLLE_MODEL,
): string | undefined {
  const ov = override?.trim();
  if (ov) {
    if (ov === "default") return undefined; // force host default, ignore memory
    if (hasPostedPrice("anthropic", ov)) return ov;
    // Unpriced override — ignore and fall through; the daemon logs a warning.
  }
  return resolveThinkingModel(store, agentId);
}
