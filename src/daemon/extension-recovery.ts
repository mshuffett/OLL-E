// Extension recovery supervisor — boot scope.
//
// The daemon can start seconds after the kernel does, long before DHCP or
// WiFi settle. Every extension's smoke gate runs at boot; a network-touching
// smoke throws "Unable to connect", load() fails, and before this module the
// extension stayed unregistered until a human noticed. That is a world
// failure being recorded as a code failure.
//
// So: classify the failure, and when it is transient *and* the store says
// this extension was running before, retry it on a backoff until the world
// comes back. The substrate converges toward the last known-good state; the
// LLM is never inside the retry loop. Persistent failures escalate once (a
// durable event the escalator turns into an inbox item + agent wake) and
// then keep retrying at the plateau — stopping would reproduce exactly the
// silent capability loss this exists to kill.
//
// Boot scope only. An agent-initiated `register_extension` failure
// propagates into that turn instead — the mind is already in the loop, and a
// background timer racing its next attempt would split-brain.

import { eq } from "drizzle-orm";
import type { EventBus } from "../bus/index.ts";
import type { Store } from "../store/db.ts";
import { tables } from "../store/index.ts";
import { classifyFailure } from "../extensions/failure.ts";
import type { ExtensionHost } from "../extensions/index.ts";
import type { ExtensionRecoveryState } from "../extensions/types.ts";

// First three steps blanket the boot-connectivity window (DHCP/WLAN come up
// 5–80s in); the last repeats forever, bounding steady-state cost (each
// attempt is a stage-copy plus a live smoke) while still converging within
// 15 minutes of the environment recovering.
const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 15_000, 60_000, 300_000, 900_000];
const DEFAULT_ESCALATE_AFTER_ATTEMPTS = 4;

export interface ExtensionRecoveryOptions {
  bus: EventBus;
  store: Store;
  hostId: string;
  host: ExtensionHost;
  /** Delay before retry N. The last entry repeats forever. */
  backoffMs?: readonly number[];
  /** Failed attempts (1 = boot) after which the outage is escalated once. */
  escalateAfterAttempts?: number;
  quiet?: boolean;
}

export interface ExtensionRecovery {
  /** Single entry point — called directly from the daemon's boot loop. */
  noteBootFailure(name: string, err: unknown): void;
  snapshot(): ExtensionRecoveryState[];
  stop(): void;
}

interface Tracked {
  name: string;
  /** Failed attempts so far; 1 is the boot attempt. */
  attempts: number;
  firstFailedAt: number;
  error: string;
  classification: "transient" | "permanent";
  classificationReason: string;
  timer?: ReturnType<typeof setTimeout>;
  nextRetryAt?: number;
  escalated: boolean;
}

export function startExtensionRecovery(opts: ExtensionRecoveryOptions): ExtensionRecovery {
  const backoff = opts.backoffMs?.length ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  const escalateAfter = opts.escalateAfterAttempts ?? DEFAULT_ESCALATE_AFTER_ATTEMPTS;
  // One entry per extension currently in an outage — also the single-timer
  // guard: a name already tracked never arms a second timer.
  const tracked = new Map<string, Tracked>();
  let stopped = false;

  const publish = (type: string, payload: Record<string, unknown>): void => {
    if (stopped) return;
    try {
      opts.bus.publish({
        type,
        payload,
        hostId: opts.hostId,
        actorId: opts.hostId,
        durable: true,
      });
    } catch (err) {
      if (!opts.quiet) {
        console.error(`olle: extension recovery could not publish ${type}: ${String(err)}`);
      }
    }
  };

  const storedStatus = (name: string): string | undefined => {
    try {
      const row = opts.store
        .select()
        .from(tables.extensions)
        .where(eq(tables.extensions.name, name))
        .all()[0];
      return row?.status;
    } catch {
      return undefined;
    }
  };

  /** Delay before the retry that follows `attempts` failures. */
  const delayFor = (attempts: number): number =>
    backoff[Math.min(attempts - 1, backoff.length - 1)]!;

  const arm = (t: Tracked): void => {
    if (stopped) return;
    const delay = delayFor(t.attempts);
    t.nextRetryAt = Date.now() + delay;
    const timer = setTimeout(() => {
      void attempt(t.name);
    }, delay);
    timer.unref?.();
    t.timer = timer;
  };

  const recovered = (t: Tracked, via: "retry" | "external"): void => {
    tracked.delete(t.name);
    publish("extension.recovered", {
      name: t.name,
      attempts: t.attempts,
      downtimeMs: Date.now() - t.firstFailedAt,
      via,
    });
  };

  async function attempt(name: string): Promise<void> {
    const t = tracked.get(name);
    if (!t || stopped) return;
    t.timer = undefined;
    t.nextRetryAt = undefined;
    try {
      // Something else already brought it back — an agent re-registering it
      // by hand is the exact thing that masked this bug as intermittent.
      if (opts.host.get(name)) {
        recovered(t, "external");
        return;
      }
      // The circuit breaker tripped in the meantime. Crashed is never
      // auto-retried; a human or the agent clears it.
      if (storedStatus(name) === "crashed") {
        tracked.delete(name);
        return;
      }
      await opts.host.load(name);
      recovered(t, "retry");
    } catch (err) {
      noteRetryFailure(t, err);
    }
  }

  function noteRetryFailure(t: Tracked, err: unknown): void {
    const { classification, reason, message } = classifyFailure(err);
    t.attempts += 1;
    t.error = message;
    t.classification = classification;
    t.classificationReason = reason;

    // The network coming back can reveal a real 401 behind what looked like
    // a connectivity failure. Stop retrying and let the escalator tell.
    const willRetry = classification === "transient" && !stopped;
    const nextRetryMs = willRetry ? delayFor(t.attempts) : undefined;
    publish("extension.load-failed", {
      name: t.name,
      error: t.error,
      classification,
      classificationReason: reason,
      attempt: t.attempts,
      wasActiveBefore: true,
      willRetry,
      ...(nextRetryMs !== undefined ? { nextRetryMs } : {}),
    });

    if (!willRetry) {
      tracked.delete(t.name);
      return;
    }
    if (!t.escalated && t.attempts >= escalateAfter) {
      t.escalated = true;
      publish("extension.recovery-escalated", {
        name: t.name,
        error: t.error,
        classification: "transient",
        classificationReason: reason,
        attempts: t.attempts,
        firstFailedAt: t.firstFailedAt,
        elapsedMs: Date.now() - t.firstFailedAt,
        nextRetryMs,
        wasActiveBefore: true,
      });
    }
    arm(t);
  }

  function noteBootFailure(name: string, err: unknown): void {
    if (stopped) return;
    const { classification, reason, message } = classifyFailure(err);
    // Read the row before anything writes it. On the boot path nothing has:
    // a smoke failure throws before upsertRow, and a register failure now
    // preserves a prior "active".
    const status = storedStatus(name);
    // "active" excludes "crashed" by construction — a tripped breaker never
    // auto-retries because its row no longer reads active.
    const wasActiveBefore = status === "active";
    const willRetry = classification === "transient" && wasActiveBefore && !tracked.has(name);
    const nextRetryMs = willRetry ? delayFor(1) : undefined;

    publish("extension.load-failed", {
      name,
      error: message,
      classification,
      classificationReason: reason,
      attempt: 1,
      wasActiveBefore,
      willRetry,
      ...(nextRetryMs !== undefined ? { nextRetryMs } : {}),
    });

    if (!willRetry) return;
    const t: Tracked = {
      name,
      attempts: 1,
      firstFailedAt: Date.now(),
      error: message,
      classification,
      classificationReason: reason,
      escalated: false,
    };
    tracked.set(name, t);
    arm(t);
  }

  return {
    noteBootFailure,
    snapshot: () =>
      [...tracked.values()].map((t) => ({
        name: t.name,
        error: t.error,
        classification: t.classification,
        attempts: t.attempts,
        nextRetryAt: t.nextRetryAt,
        escalated: t.escalated,
      })),
    stop: () => {
      stopped = true;
      for (const t of tracked.values()) {
        if (t.timer) clearTimeout(t.timer);
        t.timer = undefined;
      }
    },
  };
}
