import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus, persistToStore } from "../src/bus/index.ts";
import { openStore, tables } from "../src/store/index.ts";
import { ulid } from "../src/id/index.ts";
import { createExtensionHost, type ExtensionHost } from "../src/extensions/index.ts";
import { startExtensionRecovery } from "../src/daemon/extension-recovery.ts";

function rig() {
  const store = openStore({ path: ":memory:" });
  const hostId = ulid();
  store.insert(tables.hosts).values({ id: hostId, hostname: "t", createdAt: Date.now() }).run();
  const bus = createBus({ hostId, persist: persistToStore(store) });
  const seen: Array<{ type: string; payload: Record<string, unknown> }> = [];
  bus.subscribe("*", (ev) => {
    seen.push({ type: ev.type, payload: (ev.payload ?? {}) as Record<string, unknown> });
  });
  const of = (type: string) => seen.filter((e) => e.type === type);
  return { store, bus, hostId, seen, of };
}

/** Seed the extensions row the way a prior clean boot would have left it —
 *  `active` is the "was running, converge back" marker the supervisor reads. */
function seedRow(store: ReturnType<typeof openStore>, name: string, status: string): void {
  store
    .insert(tables.extensions)
    .values({ id: ulid(), name, path: `/tmp/${name}`, status, createdAt: Date.now() })
    .run();
}

/** A smoke that fails like an unreachable network until `sentinel` exists.
 *  The sentinel lives outside the extension dir on purpose: the executor
 *  stages a copy of the dir, so anything inside it would travel with the copy. */
function flakyExt(root: string, name: string, sentinel: string, extra = ""): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ name, version: "0.1.0", description: "flaky" }),
  );
  writeFileSync(join(dir, "index.ts"), `export function register() {}`);
  writeFileSync(
    join(dir, "smoke.ts"),
    `import { existsSync } from "node:fs";
     export async function smokeTest() {
       ${extra}
       if (!existsSync(${JSON.stringify(sentinel)})) {
         throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
       }
     }`,
  );
}

function fixedExt(root: string, name: string, smokeBody: string): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ name, version: "0.1.0", description: "fixed" }),
  );
  writeFileSync(join(dir, "index.ts"), `export function register() {}`);
  writeFileSync(join(dir, "smoke.ts"), `export async function smokeTest() { ${smokeBody} }`);
}

/** Emulates the daemon's boot loop for one extension. */
async function bootLoad(
  host: ExtensionHost,
  recovery: { noteBootFailure(name: string, err: unknown): void },
  name: string,
): Promise<void> {
  try {
    await host.load(name);
  } catch (err) {
    recovery.noteBootFailure(name, err);
  }
}

async function waitFor(pred: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error("timed out waiting for condition");
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

let tmp: string;
let sentinelDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "olle-recov-"));
  sentinelDir = mkdtempSync(join(tmpdir(), "olle-recov-sentinel-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(sentinelDir, { recursive: true, force: true });
});

describe("extension recovery supervisor", () => {
  it("retries a transient failure until the world comes back", async () => {
    const r = rig();
    const sentinel = join(sentinelDir, "up");
    flakyExt(tmp, "telegram", sentinel);
    seedRow(r.store, "telegram", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [20, 20], quiet: true });

    await bootLoad(host, recovery, "telegram");
    const boot = r.of("extension.load-failed")[0]!;
    expect(boot.payload).toMatchObject({
      name: "telegram",
      classification: "transient",
      classificationReason: "code:ECONNREFUSED",
      attempt: 1,
      wasActiveBefore: true,
      willRetry: true,
      nextRetryMs: 20,
    });

    // Attempts keep climbing while the network is down.
    await waitFor(() => r.of("extension.load-failed").length >= 3);
    expect(r.of("extension.load-failed")[2]!.payload.attempt).toBe(3);
    expect(recovery.snapshot()[0]).toMatchObject({ name: "telegram", escalated: false });

    writeFileSync(sentinel, "");
    await waitFor(() => r.of("extension.recovered").length === 1);
    const rec = r.of("extension.recovered")[0]!;
    expect(rec.payload.via).toBe("retry");
    expect(rec.payload.attempts as number).toBeGreaterThanOrEqual(3);
    expect(typeof rec.payload.downtimeMs).toBe("number");
    expect(host.get("telegram")).toBeDefined();
    expect(
      r.store.raw
        .query<{ status: string }, [string]>("SELECT status FROM extensions WHERE name = ?")
        .get("telegram")?.status,
    ).toBe("active");
    expect(recovery.snapshot()).toHaveLength(0);
    recovery.stop();
  });

  it("does not retry a permanent failure", async () => {
    const r = rig();
    fixedExt(tmp, "github", `throw new Error("getMe: 401 Unauthorized");`);
    seedRow(r.store, "github", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [20], quiet: true });

    await bootLoad(host, recovery, "github");
    expect(r.of("extension.load-failed")[0]!.payload).toMatchObject({
      classification: "permanent",
      attempt: 1,
      wasActiveBefore: true,
      willRetry: false,
    });
    expect(r.of("extension.load-failed")[0]!.payload.nextRetryMs).toBeUndefined();
    expect(recovery.snapshot()).toHaveLength(0);

    await sleep(80);
    expect(r.of("extension.load-failed")).toHaveLength(1);
    recovery.stop();
  });

  it("treats a hung smoke as transient and arms a retry", async () => {
    const r = rig();
    fixedExt(tmp, "sleepy", `await new Promise((res) => setTimeout(res, 400));`);
    seedRow(r.store, "sleepy", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp, smokeTimeoutMs: 30 });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [5_000], quiet: true });

    await bootLoad(host, recovery, "sleepy");
    const boot = r.of("extension.load-failed")[0]!;
    expect(boot.payload).toMatchObject({ classification: "transient", willRetry: true });
    expect(boot.payload.error).toMatch(/timed out/);
    expect(recovery.snapshot()[0]!.nextRetryAt).toBeGreaterThan(Date.now());
    recovery.stop();
  });

  it("escalates once at the threshold and keeps retrying afterwards", async () => {
    const r = rig();
    flakyExt(tmp, "freshrss", join(sentinelDir, "never"));
    seedRow(r.store, "freshrss", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({
      ...r,
      host,
      backoffMs: [20],
      escalateAfterAttempts: 2,
      quiet: true,
    });

    await bootLoad(host, recovery, "freshrss");
    await waitFor(() => r.of("extension.recovery-escalated").length === 1);
    const esc = r.of("extension.recovery-escalated")[0]!;
    expect(esc.payload).toMatchObject({
      name: "freshrss",
      classification: "transient",
      attempts: 2,
      wasActiveBefore: true,
      nextRetryMs: 20,
    });
    expect(esc.payload.elapsedMs as number).toBeGreaterThanOrEqual(0);
    expect(recovery.snapshot()[0]).toMatchObject({ escalated: true });

    // Escalation tells once; retries continue at the plateau.
    await waitFor(() => r.of("extension.load-failed").length >= 5);
    expect(r.of("extension.recovery-escalated")).toHaveLength(1);
    recovery.stop();
  });

  it("stops cleanly — no attempts after stop(), even with a closed bus", async () => {
    const r = rig();
    flakyExt(tmp, "telegram", join(sentinelDir, "never"));
    seedRow(r.store, "telegram", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [20], quiet: true });

    await bootLoad(host, recovery, "telegram");
    const before = r.of("extension.load-failed").length;
    recovery.stop();
    r.bus.close();
    await sleep(80);
    expect(r.of("extension.load-failed")).toHaveLength(before);
  });

  it("suppresses retry for a crashed row", async () => {
    const r = rig();
    flakyExt(tmp, "flaky", join(sentinelDir, "never"));
    seedRow(r.store, "flaky", "crashed");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [20], quiet: true });

    await bootLoad(host, recovery, "flaky");
    expect(r.of("extension.load-failed")[0]!.payload).toMatchObject({
      wasActiveBefore: false,
      willRetry: false,
    });
    await sleep(60);
    expect(r.of("extension.load-failed")).toHaveLength(1);
    recovery.stop();
  });

  it("does not retry an extension that never worked", async () => {
    const r = rig();
    flakyExt(tmp, "brand-new", join(sentinelDir, "never"));
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [20], quiet: true });

    await bootLoad(host, recovery, "brand-new");
    expect(r.of("extension.load-failed")[0]!.payload).toMatchObject({
      classification: "transient",
      wasActiveBefore: false,
      willRetry: false,
    });
    await sleep(60);
    expect(r.of("extension.load-failed")).toHaveLength(1);
    recovery.stop();
  });

  it("notices an external recovery — the agent re-registered it", async () => {
    const r = rig();
    const sentinel = join(sentinelDir, "up");
    flakyExt(tmp, "telegram", sentinel);
    seedRow(r.store, "telegram", "active");
    const host = createExtensionHost({ ...r, extensionsDir: tmp });
    const recovery = startExtensionRecovery({ ...r, host, backoffMs: [200], quiet: true });

    await bootLoad(host, recovery, "telegram");
    writeFileSync(sentinel, "");
    await host.load("telegram");

    await waitFor(() => r.of("extension.recovered").length === 1);
    expect(r.of("extension.recovered")[0]!.payload).toMatchObject({
      name: "telegram",
      attempts: 1,
      via: "external",
    });
    expect(recovery.snapshot()).toHaveLength(0);
    recovery.stop();
  });
});
