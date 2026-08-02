// Extension escalation — turns durable failure events into an inbox item
// and a root-agent wake.
//
// The substrate retries what the world broke (see extension-recovery.ts).
// This module handles the other half: telling someone. Before it existed a
// capability could disappear at boot and stay gone — ARCHITECTURE.md
// promised an inbox item on load failure and on the crash breaker, and the
// `decisions` table had never held a single row.
//
// Two publishes per outage, at the same moment:
//   (a) an inbox item — the deterministic floor. A synchronous store write,
//       so it lands even when the chat loop is down.
//   (b) a durable synthetic chat.input on the root agent's mailbox thread,
//       instructing it to reach the principal on whatever channel is up.
//       Channel push is agent-mediated on purpose: the substrate has no
//       stored human→channel routes, and the agent knows which channels
//       are alive — including the fact that this very failure may have
//       taken one of them down.
//
// Tell-once per outage, keyed by extension name; cleared when the extension
// comes back (either the supervisor's retry or an agent re-registering it),
// which also posts a "recovered" reply on the original decision.

import type { EventBus } from "../bus/index.ts";
import type { Inbox } from "../inbox/index.ts";
import type { ExtensionHost } from "../extensions/index.ts";
import { mailboxThreadId } from "../agent/chat.ts";

export interface ExtensionEscalatorOptions {
  bus: EventBus;
  inbox: Inbox;
  extensions: ExtensionHost;
  hostId: string;
  /** Owner of the decision inbox — the human agent. */
  ownerAgentId: string;
  /** Root agent: proposer of record (`decisions.proposing_agent_id` is FK'd
   *  to `agents`, so the hostId this module runs under can never go here)
   *  and the wake target. */
  agentId: string;
  quiet?: boolean;
}

export interface ExtensionEscalator {
  stop(): void;
}

interface Escalation {
  name: string;
  phase: "load" | "runtime";
  error: string;
  /** Failed attempts so far. 1 for a crash breaker trip we have no count for. */
  attempts: number;
  /** The supervisor is still retrying in the background. */
  retrying: boolean;
  classification?: string;
  wasActiveBefore?: boolean;
}

interface Told {
  decisionId?: string;
}

const RECOVERY_RUNBOOK = [
  "- `run_smoke_test(\"<name>\")` to reproduce the failure and read the exact error.",
  "- Transient (network, DNS, upstream 5xx, timeout): check connectivity and the upstream service — the host retries on its own, no edit needed.",
  "- Auth-shaped (401/403, invalid token): the credential expired or was rotated. Re-set it with `olle secret set <NAME>`, then `register_extension`.",
  "- If a recent edit broke it: `extension_history(\"<name>\")`, then `revert_extension` to the last working commit.",
  "- Once fixed, `register_extension(\"<name>\")` brings it back live.",
].join("\n");

export function startExtensionEscalator(opts: ExtensionEscalatorOptions): ExtensionEscalator {
  // One entry per extension currently escalated. Presence is the tell-once
  // flag; the decision id lets recovery reply on the same thread.
  const told = new Map<string, Told>();
  let stopped = false;

  const warn = (msg: string): void => {
    if (!opts.quiet) console.error(`olle: extension escalation ${msg}`);
  };

  const lastCommitFor = async (
    name: string,
  ): Promise<{ sha: string; author: string; date: number; subject: string } | undefined> => {
    try {
      const inv = await opts.extensions.inventory();
      return inv.find((e) => e.name === name)?.lastCommit;
    } catch {
      return undefined; // best-effort provenance; never blocks the telling
    }
  };

  async function escalate(input: Escalation): Promise<void> {
    if (stopped || told.has(input.name)) return;
    // Claim the slot before the first await — two failure events in the same
    // tick must not both produce an inbox item.
    const entry: Told = {};
    told.set(input.name, entry);

    const lastCommit = await lastCommitFor(input.name);
    // The extension may have come back while we were reading provenance —
    // don't page about an outage that already ended.
    if (stopped || told.get(input.name) !== entry) return;

    const summary =
      input.phase === "runtime"
        ? `extension "${input.name}" crashed and was disabled`
        : input.retrying
          ? `extension "${input.name}" failed to load — auto-retry in progress`
          : `extension "${input.name}" failed to load`;

    let decisionId: string | undefined;
    try {
      const res = opts.inbox.propose({
        ownerAgentId: opts.ownerAgentId,
        proposingAgentId: opts.agentId,
        // A capability is down — same tier as registering one in the first
        // place. `vision` stays reserved for "the system cannot speak".
        tier: "strategic",
        summary,
        payload: {
          action: "system_diagnostic",
          kind: "extension-failure",
          name: input.name,
          phase: input.phase,
          classification: input.classification,
          error: input.error,
          attempts: input.attempts,
          retrying: input.retrying,
          wasActiveBefore: input.wasActiveBefore,
          lastCommit,
          recovery: RECOVERY_RUNBOOK.replaceAll("<name>", input.name),
        },
        rollbackPlan: `olle extension revert ${input.name}`,
      });
      decisionId = res.id;
      entry.decisionId = res.id;
    } catch (err) {
      warn(`could not post an inbox item for "${input.name}": ${String(err)}`);
    }

    try {
      opts.bus.publish({
        type: "chat.input",
        hostId: opts.hostId,
        actorId: opts.hostId,
        durable: true,
        toAgentId: opts.agentId,
        threadId: mailboxThreadId(opts.agentId),
        payload: {
          text: wakeText(input, decisionId),
          systemAlert: true,
          kind: "extension-failure",
          name: input.name,
          decisionId,
        },
      });
    } catch (err) {
      warn(`could not wake the root agent about "${input.name}": ${String(err)}`);
    }
  }

  function wakeText(input: Escalation, decisionId: string | undefined): string {
    const lines: string[] = [];
    lines.push(
      input.phase === "runtime"
        ? `**Extension \`${input.name}\` crashed and has been disabled.**`
        : `**Extension \`${input.name}\` failed to load.**`,
    );
    lines.push("");
    lines.push(`Error: \`${input.error}\``);
    if (input.classification) {
      lines.push(
        `Classification: **${input.classification}** — ${
          input.classification === "transient"
            ? "the world broke, not the code (network, DNS, upstream)."
            : "the code or its credentials are broken; retrying alone will not fix it."
        }`,
      );
    }
    lines.push(`Failed attempts so far: ${input.attempts}.`);
    lines.push(
      input.retrying
        ? "The host is still retrying this on a backoff and will recover it automatically if the environment comes back."
        : "The host is **not** retrying this — nothing will bring it back until someone acts.",
    );
    if (decisionId) {
      lines.push("");
      lines.push(`A decision is waiting in the principal's inbox: \`${decisionId}\`.`);
    }
    lines.push("");
    lines.push("Investigate:");
    lines.push(RECOVERY_RUNBOOK.replaceAll("<name>", input.name));
    lines.push("");
    lines.push(
      "Then notify your principal about this outage ASAP on the channels you know reach them — note this failure may itself have taken a channel down, so pick one that is up.",
    );
    return lines.join("\n");
  }

  function clear(name: string, note: string): void {
    const entry = told.get(name);
    if (!entry) return;
    told.delete(name);
    if (!entry.decisionId) return;
    try {
      opts.inbox.reply({
        decisionId: entry.decisionId,
        actorId: opts.agentId,
        text: note,
      });
    } catch (err) {
      warn(`could not post a recovery reply for "${name}": ${String(err)}`);
    }
  }

  const str = (v: unknown): string => (typeof v === "string" ? v : "(unknown)");
  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;

  const unFailed = opts.bus.subscribe("extension.load-failed", (ev) => {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const classification = typeof p.classification === "string" ? p.classification : undefined;
    // Escalate on positive evidence that nobody is coming: a permanent
    // failure, an explicit willRetry:false (first-ever extension, crashed
    // row, post-upgrade window), or a bare event from some other publisher
    // that carries no classification at all. Transient-and-retrying stays
    // silent — the supervisor owns it and escalates itself at threshold.
    const shouldEscalate =
      classification === "permanent" || classification === undefined || p.willRetry === false;
    if (!shouldEscalate) return;
    void escalate({
      name: str(p.name),
      phase: "load",
      error: str(p.error),
      attempts: num(p.attempt, 1),
      retrying: p.willRetry === true,
      classification,
      wasActiveBefore: typeof p.wasActiveBefore === "boolean" ? p.wasActiveBefore : undefined,
    }).catch(() => {});
  });

  const unEscalated = opts.bus.subscribe("extension.recovery-escalated", (ev) => {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    void escalate({
      name: str(p.name),
      phase: "load",
      error: str(p.error),
      attempts: num(p.attempts, 1),
      retrying: true,
      classification: typeof p.classification === "string" ? p.classification : undefined,
      wasActiveBefore: typeof p.wasActiveBefore === "boolean" ? p.wasActiveBefore : undefined,
    }).catch(() => {});
  });

  const unCrashed = opts.bus.subscribe("extension.crashed", (ev) => {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const failures = num(p.failures, 1);
    void escalate({
      name: str(p.name),
      phase: "runtime",
      error: `crashed ${failures}× — circuit breaker tripped, extension disabled`,
      attempts: failures,
      // The breaker is deliberately never auto-retried.
      retrying: false,
    }).catch(() => {});
  });

  const unRecovered = opts.bus.subscribe("extension.recovered", (ev) => {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const name = str(p.name);
    const attempts = num(p.attempts, 0);
    const via = str(p.via);
    clear(
      name,
      `Extension "${name}" recovered after ${attempts} failed attempt${attempts === 1 ? "" : "s"} (${via}). No action needed.`,
    );
  });

  const unLoaded = opts.bus.subscribe("extension.loaded", (ev) => {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const name = str(p.name);
    clear(name, `Extension "${name}" is loaded again. No action needed.`);
  });

  return {
    stop: () => {
      stopped = true;
      unFailed();
      unEscalated();
      unCrashed();
      unRecovered();
      unLoaded();
    },
  };
}
