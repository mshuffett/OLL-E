// Thinking-model preference — the agent switches the model it thinks with,
// the choice persists as a memory, and the daemon resolves it at loop start.

import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { createBus, persistToStore } from "../src/bus/index.ts";
import { openStore, tables } from "../src/store/index.ts";
import { ulid } from "../src/id/index.ts";
import {
  resolveThinkingModel,
  resolveBootModel,
  startMemoryProjector,
  THINKING_MODEL_ROLE,
  MODEL_UNPRICED_SELECTED,
} from "../src/memory/index.ts";
import { buildModelTools } from "../src/tools/model.ts";

function rig() {
  const store = openStore({ path: ":memory:" });
  const hostId = ulid();
  store.insert(tables.hosts).values({ id: hostId, hostname: "t", createdAt: Date.now() }).run();
  const bus = createBus({ hostId, persist: persistToStore(store) });
  startMemoryProjector({ bus, store, hostId });
  return { store, bus, hostId };
}

function ctx(actorId: string, hostId: string) {
  return {
    hostId,
    extensionId: actorId,
    actorId,
    abort: new AbortController().signal,
    secrets: {},
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setTool(tools: ReturnType<typeof buildModelTools>): { execute: (a: any, c: any) => any } {
  const t = tools.find((x) => x.name === "set_thinking_model");
  if (!t) throw new Error("set_thinking_model missing");
  return t as never;
}

describe("set_thinking_model", () => {
  it("persists the choice as a private thinking-model memory, resolvable at loop start", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));

    expect(resolveThinkingModel(r.store, "agent-1")).toBeUndefined();

    await tool.execute(
      { model: "claude-opus-4-8", reason: "principal asked for the newer model" },
      ctx("agent-1", r.hostId),
    );

    expect(resolveThinkingModel(r.store, "agent-1")).toBe("claude-opus-4-8");

    const rows = r.store.select().from(tables.memories).all();
    const row = rows.find((m) => m.role === THINKING_MODEL_ROLE);
    expect(row?.scope).toBe("private");
    expect(row?.actorId).toBe("agent-1");
    expect(row?.bodyMd.split("\n")[0]).toBe("claude-opus-4-8");
    expect(row?.bodyMd).toContain("principal asked");
  });

  it("reuses one canonical row across switches; newest wins", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));

    await tool.execute({ model: "claude-opus-4-8", reason: "first" }, ctx("a", r.hostId));
    await tool.execute({ model: "claude-sonnet-4-6", reason: "cheaper for now" }, ctx("a", r.hostId));

    const rows = r.store
      .select()
      .from(tables.memories)
      .all()
      .filter((m) => m.role === THINKING_MODEL_ROLE && m.actorId === "a");
    expect(rows.length).toBe(1);
    expect(resolveThinkingModel(r.store, "a")).toBe("claude-sonnet-4-6");
  });

  it("fails closed on an unpriced model when no probe is wired — nothing can vouch for it", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await expect(
      tool.execute({ model: "gpt-9-imaginary", reason: "why not" }, ctx("a", r.hostId)),
    ).rejects.toThrow(/no posted rate on this host and no provider probe/);
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("requires a justification — the switch is justified, not gated", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await expect(
      tool.execute({ model: "claude-opus-4-8", reason: "  " }, ctx("a", r.hostId)),
    ).rejects.toThrow(/reason is required/);
  });

  it("resolver ignores a memory whose model lost its posted price", async () => {
    const r = rig();
    // Hand-write a thinking-model memory pointing at an unpriced model
    // (simulates a model retired from pricing.ts after the agent chose it).
    const { MEMORY_WROTE } = await import("../src/memory/index.ts");
    r.bus.publish({
      type: MEMORY_WROTE,
      hostId: r.hostId,
      actorId: "a",
      durable: true,
      payload: {
        id: ulid(),
        actorId: "a",
        scope: "private",
        scopeRef: "a",
        role: THINKING_MODEL_ROLE,
        title: "thinking-model",
        bodyMd: "claude-opus-4-3-retired\n\nold choice",
        tags: [],
        depth: 1,
        authoredBy: null,
        seededFrom: null,
      },
    });
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });
});

describe("set_thinking_model — provider smoke test", () => {
  it("commits the switch when the probe succeeds", async () => {
    const r = rig();
    const probed: string[] = [];
    const tool = setTool(
      buildModelTools({
        bus: r.bus,
        store: r.store,
        hostId: r.hostId,
        probe: async (m) => {
          probed.push(m);
        },
      }),
    );
    await tool.execute({ model: "claude-opus-4-8", reason: "verified" }, ctx("a", r.hostId));
    expect(probed).toEqual(["claude-opus-4-8"]);
    expect(resolveThinkingModel(r.store, "a")).toBe("claude-opus-4-8");
  });

  it("rejects the switch and writes nothing when the probe throws (priced but unserved)", async () => {
    const r = rig();
    const tool = setTool(
      buildModelTools({
        bus: r.bus,
        store: r.store,
        hostId: r.hostId,
        // claude-sonnet-4-6 is priced, but pretend the provider rejects it.
        probe: async () => {
          throw new Error("model: not_found");
        },
      }),
    );
    await expect(
      tool.execute({ model: "claude-sonnet-4-6", reason: "try" }, ctx("a", r.hostId)),
    ).rejects.toThrow(/the provider rejected .* not_found/);
    // Nothing committed — the agent can't brick its own loop.
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("does not probe the `default` sentinel", async () => {
    const r = rig();
    let probedCount = 0;
    const tool = setTool(
      buildModelTools({
        bus: r.bus,
        store: r.store,
        hostId: r.hostId,
        probe: async () => {
          probedCount++;
        },
      }),
    );
    await tool.execute({ model: "default", reason: "revert" }, ctx("a", r.hostId));
    expect(probedCount).toBe(0);
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined(); // default → no override
  });
});

describe("set_thinking_model — unpriced but served", () => {
  it("commits when the probe succeeds, discloses the fallback rate, and publishes model.unpriced-selected", async () => {
    const r = rig();
    const probed: string[] = [];
    const tool = setTool(
      buildModelTools({
        bus: r.bus,
        store: r.store,
        hostId: r.hostId,
        // A model this host has no posted rate for, which the provider serves.
        probe: async (m) => {
          probed.push(m);
        },
      }),
    );

    const res = await tool.execute(
      { model: "claude-opus-6-unreleased", reason: "principal says it shipped today" },
      ctx("a", r.hostId),
    );

    expect(probed).toEqual(["claude-opus-6-unreleased"]);
    // Committed: the memory row exists and carries the chosen model.
    const row = r.store
      .select()
      .from(tables.memories)
      .all()
      .find((m) => m.role === THINKING_MODEL_ROLE && m.actorId === "a");
    expect(row?.bodyMd.split("\n")[0]).toBe("claude-opus-6-unreleased");
    // Disclosed, not silent.
    expect(res.note).toContain("no posted rate on this host");
    expect(res.note).toContain("$5/$25 per MTok");
    // And durably visible to the principal.
    const ev = r.store
      .select()
      .from(tables.events)
      .all()
      .find((e) => e.type === "model.unpriced-selected");
    expect(ev).toBeDefined();
    expect(ev?.actorId).toBe("a");
    expect(ev?.payload).toEqual({
      model: "claude-opus-6-unreleased",
      provider: "anthropic",
      actorId: "a",
    });
  });

  it("rejects with a provider verdict when the probe throws, writing nothing", async () => {
    const r = rig();
    const tool = setTool(
      buildModelTools({
        bus: r.bus,
        store: r.store,
        hostId: r.hostId,
        probe: async () => {
          throw new Error("model: not_found");
        },
      }),
    );
    await expect(
      tool.execute({ model: "claude-opus-6-unreleased", reason: "guess" }, ctx("a", r.hostId)),
    ).rejects.toThrow(/the provider rejected "claude-opus-6-unreleased"/);
    const rows = r.store
      .select()
      .from(tables.memories)
      .all()
      .filter((m) => m.role === THINKING_MODEL_ROLE);
    expect(rows.length).toBe(0);
    const ev = r.store
      .select()
      .from(tables.events)
      .all()
      .find((e) => e.type === "model.unpriced-selected");
    expect(ev).toBeUndefined();
  });

  it("a priced model commits without the fallback note or the event", async () => {
    const r = rig();
    const tool = setTool(
      buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId, probe: async () => {} }),
    );
    const res = await tool.execute(
      { model: "claude-opus-5", reason: "priced path unchanged" },
      ctx("a", r.hostId),
    );
    expect(res.note).not.toContain("no posted rate");
    expect(
      r.store
        .select()
        .from(tables.events)
        .all()
        .find((e) => e.type === "model.unpriced-selected"),
    ).toBeUndefined();
    expect(resolveThinkingModel(r.store, "a")).toBe("claude-opus-5");
  });
});

describe("resolveThinkingModel — the event log is the persisted probe verdict", () => {
  // Write a thinking-model memory directly, bypassing the tool's gate, so the
  // resolver is tested on its own terms.
  async function storeChoice(r: ReturnType<typeof rig>, agentId: string, model: string) {
    const { MEMORY_WROTE } = await import("../src/memory/index.ts");
    r.bus.publish({
      type: MEMORY_WROTE,
      hostId: r.hostId,
      actorId: agentId,
      durable: true,
      payload: {
        id: ulid(),
        actorId: agentId,
        scope: "private",
        scopeRef: agentId,
        role: THINKING_MODEL_ROLE,
        title: "thinking-model",
        bodyMd: `${model}\n\nchosen`,
        tags: [],
        depth: 1,
        authoredBy: null,
        seededFrom: null,
      },
    });
  }

  function verify(r: ReturnType<typeof rig>, agentId: string, payload: unknown) {
    r.bus.publish({
      type: MODEL_UNPRICED_SELECTED,
      hostId: r.hostId,
      actorId: agentId,
      durable: true,
      payload: payload as Record<string, unknown>,
    });
  }

  it("admits an unpriced model when a matching probe-verified event exists", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined(); // no proof yet
    verify(r, "a", { model: "claude-opus-6-unreleased", provider: "anthropic", actorId: "a" });
    expect(resolveThinkingModel(r.store, "a")).toBe("claude-opus-6-unreleased");
  });

  it("falls back to default for an unpriced model with no event", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("an event for a different model does not admit this one", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    verify(r, "a", { model: "some-other-model", provider: "anthropic", actorId: "a" });
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("another agent's verification does not admit this agent's model", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    verify(r, "b", { model: "claude-opus-6-unreleased", provider: "anthropic", actorId: "b" });
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("a malformed payload proves nothing and never throws", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    // Corrupt the payload column directly — the projector can't write this,
    // but a partial write or a future schema change could leave it.
    verify(r, "a", { model: "claude-opus-6-unreleased" });
    r.store.run(sql`UPDATE events SET payload = '{not json' WHERE type = ${MODEL_UNPRICED_SELECTED}`);
    expect(() => resolveThinkingModel(r.store, "a")).not.toThrow();
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("a non-object payload proves nothing", async () => {
    const r = rig();
    await storeChoice(r, "a", "claude-opus-6-unreleased");
    verify(r, "a", { model: "claude-opus-6-unreleased" });
    r.store.run(sql`UPDATE events SET payload = '"claude-opus-6-unreleased"' WHERE type = ${MODEL_UNPRICED_SELECTED}`);
    expect(resolveThinkingModel(r.store, "a")).toBeUndefined();
  });

  it("end-to-end: the tool's own switch survives a restart-equivalent read", async () => {
    const r = rig();
    const tool = setTool(
      buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId, probe: async () => {} }),
    );
    await tool.execute(
      { model: "claude-opus-6-unreleased", reason: "provider shipped it today" },
      ctx("a", r.hostId),
    );
    // The switch is now effective, not merely recorded.
    expect(resolveThinkingModel(r.store, "a")).toBe("claude-opus-6-unreleased");
    expect(resolveBootModel(r.store, "a", undefined)).toBe("claude-opus-6-unreleased");
  });
});

describe("resolveBootModel — OLLE_MODEL rescue hatch", () => {
  it("override (priced) wins over the memory", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await tool.execute({ model: "claude-sonnet-4-6", reason: "x" }, ctx("a", r.hostId));
    // Memory says sonnet; override forces opus-4-7.
    expect(resolveBootModel(r.store, "a", "claude-opus-4-7")).toBe("claude-opus-4-7");
  });

  it("falls back to memory when no override", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await tool.execute({ model: "claude-sonnet-4-6", reason: "x" }, ctx("a", r.hostId));
    expect(resolveBootModel(r.store, "a", undefined)).toBe("claude-sonnet-4-6");
  });

  it("`default` override forces host default, ignoring the memory", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await tool.execute({ model: "claude-sonnet-4-6", reason: "x" }, ctx("a", r.hostId));
    expect(resolveBootModel(r.store, "a", "default")).toBeUndefined();
  });

  it("an unpriced override is ignored (a typo can't brick the rescue)", async () => {
    const r = rig();
    const tool = setTool(buildModelTools({ bus: r.bus, store: r.store, hostId: r.hostId }));
    await tool.execute({ model: "claude-opus-4-8", reason: "x" }, ctx("a", r.hostId));
    // Garbage override → fall through to the memory.
    expect(resolveBootModel(r.store, "a", "claude-opus-zzz")).toBe("claude-opus-4-8");
  });
});
