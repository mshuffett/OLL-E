// The escalator turns extension failure events into an inbox item + a
// root-agent wake. Real bus, real store, real inbox; the extension host is a
// stub because the only thing the escalator asks it for is provenance.

import { describe, expect, it } from "bun:test";
import { createBus, persistToStore } from "../src/bus/index.ts";
import { openStore, tables } from "../src/store/index.ts";
import { createInbox } from "../src/inbox/index.ts";
import { ulid } from "../src/id/index.ts";
import { mailboxThreadId } from "../src/agent/chat.ts";
import { startExtensionEscalator } from "../src/daemon/extension-escalation.ts";
import type { ExtensionHost } from "../src/extensions/index.ts";

function rig() {
  const store = openStore({ path: ":memory:" });
  const hostId = ulid();
  store.insert(tables.hosts).values({ id: hostId, hostname: "t", createdAt: Date.now() }).run();
  const ownerAgentId = ulid();
  store
    .insert(tables.agents)
    .values({
      id: ownerAgentId,
      name: "p",
      hostId,
      scope: { allowTiers: ["operational", "strategic", "vision"] },
      channels: [],
      ownsMoney: true,
      createdAt: Date.now(),
    })
    .run();
  const agentId = "root";
  store
    .insert(tables.agents)
    .values({
      id: agentId,
      name: "root",
      hostId,
      parentAgentId: ownerAgentId,
      createdAt: Date.now(),
    })
    .run();
  const bus = createBus({ hostId, persist: persistToStore(store) });
  const inbox = createInbox({ bus, store, hostId });
  const extensions = {
    inventory: async () => [
      {
        name: "telegram",
        status: "unregistered" as const,
        path: "/tmp/telegram",
        lastCommit: { sha: "abc1234", author: "root", date: 1, subject: "edit telegram" },
      },
    ],
  } as unknown as ExtensionHost;
  const escalator = startExtensionEscalator({
    bus,
    inbox,
    extensions,
    hostId,
    ownerAgentId,
    agentId,
    quiet: true,
  });
  return { store, bus, hostId, ownerAgentId, agentId, inbox, escalator };
}

type Rig = ReturnType<typeof rig>;

function publish(r: Rig, type: string, payload: Record<string, unknown>): void {
  r.bus.publish({ type, hostId: r.hostId, actorId: r.hostId, durable: true, payload });
}

/** Escalation reads provenance before proposing, so let the microtasks run. */
async function settle(): Promise<void> {
  await new Promise((res) => setTimeout(res, 5));
}

function wakes(r: Rig): Array<Record<string, unknown>> {
  return r.store.raw
    .query<{ payload: string }, [string, string]>(
      "SELECT payload FROM events WHERE type = ? AND thread_id = ? ORDER BY created_at",
    )
    .all("chat.input", mailboxThreadId(r.agentId))
    .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
}

describe("daemon/extension-escalation", () => {
  it("escalates a permanent load failure with an inbox item and a mailbox wake", async () => {
    const r = rig();
    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "401 unauthorized",
      classification: "permanent",
      classificationReason: "message:auth",
      attempt: 1,
      wasActiveBefore: true,
      willRetry: false,
    });
    await settle();

    const open = r.inbox.listOpen(r.ownerAgentId);
    expect(open).toHaveLength(1);
    expect(open[0]!.tier).toBe("strategic");
    expect(open[0]!.proposingAgentId).toBe(r.agentId);
    const payload = open[0]!.payload as Record<string, unknown>;
    expect(payload.kind).toBe("extension-failure");
    expect(payload.name).toBe("telegram");
    expect(payload.phase).toBe("load");
    expect(payload.classification).toBe("permanent");
    expect(payload.retrying).toBe(false);
    expect((payload.lastCommit as { sha: string }).sha).toBe("abc1234");

    const w = wakes(r);
    expect(w).toHaveLength(1);
    expect(w[0]!.systemAlert).toBe(true);
    expect(w[0]!.kind).toBe("extension-failure");
    expect(w[0]!.decisionId).toBe(open[0]!.id);
    expect(String(w[0]!.text)).toContain("telegram");
    expect(String(w[0]!.text)).toContain("notify your principal about this outage ASAP");
    r.escalator.stop();
  });

  it("escalates when the event carries no classification at all", async () => {
    const r = rig();
    publish(r, "extension.load-failed", { name: "freshrss", error: "boom" });
    await settle();
    expect(r.inbox.listOpen(r.ownerAgentId)).toHaveLength(1);
    r.escalator.stop();
  });

  it("escalates a transient failure that will not be retried", async () => {
    const r = rig();
    publish(r, "extension.load-failed", {
      name: "freshrss",
      error: "Unable to connect",
      classification: "transient",
      attempt: 1,
      wasActiveBefore: false,
      willRetry: false,
    });
    await settle();
    const open = r.inbox.listOpen(r.ownerAgentId);
    expect(open).toHaveLength(1);
    expect((open[0]!.payload as Record<string, unknown>).retrying).toBe(false);
    r.escalator.stop();
  });

  it("stays silent while the supervisor is still retrying", async () => {
    const r = rig();
    for (const attempt of [1, 2, 3]) {
      publish(r, "extension.load-failed", {
        name: "telegram",
        error: "Unable to connect",
        classification: "transient",
        attempt,
        wasActiveBefore: true,
        willRetry: true,
        nextRetryMs: 5_000,
      });
    }
    await settle();
    expect(r.inbox.listOpen(r.ownerAgentId)).toHaveLength(0);
    expect(wakes(r)).toHaveLength(0);
    r.escalator.stop();
  });

  it("escalates once at the supervisor's threshold and not again", async () => {
    const r = rig();
    publish(r, "extension.recovery-escalated", {
      name: "telegram",
      error: "Unable to connect",
      classification: "transient",
      attempts: 4,
      firstFailedAt: Date.now() - 80_000,
      elapsedMs: 80_000,
      nextRetryMs: 900_000,
      wasActiveBefore: true,
    });
    await settle();
    const open = r.inbox.listOpen(r.ownerAgentId);
    expect(open).toHaveLength(1);
    expect((open[0]!.payload as Record<string, unknown>).retrying).toBe(true);

    // Retries keep failing and the supervisor re-escalates — one outage, one page.
    publish(r, "extension.recovery-escalated", {
      name: "telegram",
      error: "Unable to connect",
      classification: "transient",
      attempts: 5,
      wasActiveBefore: true,
    });
    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "Unable to connect",
      classification: "permanent",
      attempt: 6,
      willRetry: false,
    });
    await settle();
    expect(r.inbox.listOpen(r.ownerAgentId)).toHaveLength(1);
    expect(wakes(r)).toHaveLength(1);
    r.escalator.stop();
  });

  it("replies on recovery and re-arms for the next outage", async () => {
    const r = rig();
    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "401 unauthorized",
      classification: "permanent",
      attempt: 1,
      willRetry: false,
    });
    await settle();
    const first = r.inbox.listOpen(r.ownerAgentId)[0]!;

    publish(r, "extension.recovered", { name: "telegram", attempts: 3, downtimeMs: 60_000, via: "retry" });
    await settle();
    const messages = r.inbox.listMessages(first.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toContain("recovered after 3");

    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "401 unauthorized again",
      classification: "permanent",
      attempt: 1,
      willRetry: false,
    });
    await settle();
    expect(r.inbox.listOpen(r.ownerAgentId)).toHaveLength(2);
    expect(wakes(r)).toHaveLength(2);
    r.escalator.stop();
  });

  it("clears the tell-once flag when an agent re-registers the extension", async () => {
    const r = rig();
    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "401 unauthorized",
      classification: "permanent",
      attempt: 1,
      willRetry: false,
    });
    await settle();
    const first = r.inbox.listOpen(r.ownerAgentId)[0]!;
    publish(r, "extension.loaded", { name: "telegram", version: "0.1.0" });
    await settle();
    expect(r.inbox.listMessages(first.id)).toHaveLength(1);
    r.escalator.stop();
  });

  it("escalates a runtime crash with phase=runtime", async () => {
    const r = rig();
    publish(r, "extension.crashed", { name: "telegram", failures: 2 });
    await settle();
    const open = r.inbox.listOpen(r.ownerAgentId);
    expect(open).toHaveLength(1);
    const payload = open[0]!.payload as Record<string, unknown>;
    expect(payload.phase).toBe("runtime");
    expect(payload.retrying).toBe(false);
    expect(open[0]!.summary).toContain("crashed");
    r.escalator.stop();
  });

  it("stops telling after stop()", async () => {
    const r = rig();
    r.escalator.stop();
    publish(r, "extension.load-failed", {
      name: "telegram",
      error: "401 unauthorized",
      classification: "permanent",
      willRetry: false,
    });
    await settle();
    expect(r.inbox.listOpen(r.ownerAgentId)).toHaveLength(0);
  });
});
