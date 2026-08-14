// Codex SDK adapter. Uses `@openai/codex-sdk` to drive the Codex engine
// as an LLM backend. Shares the same interface as ./claude.ts, adapting to
// Codex's thread streaming API and config surface.
//
// OLL-E's tools reach the turn over MCP (configured through `mcp_servers` in
// the Codex SDK options).

import { Codex, type ModelReasoningEffort } from "@openai/codex-sdk";
import type { ReasoningEffort, Usage } from "../types.ts";
import { zeroUsage } from "../types.ts";
import { OLLE_MCP_SERVER_NAME } from "../../mcp/contract.ts";
import type {
  CliBrain,
  CliErrorCode,
  CliProbeResult,
  CliTurnRequest,
  CliTurnResult,
} from "./types.ts";
import type { OneShotBrain, OneShotRequest, OneShotResult } from "./one-shot.ts";
import {
  SpawnError,
  QUOTA_PATTERNS,
  TRANSIENT_PATTERNS,
  classifySpawnError,
  matchesAny,
  num,
  resolveBinary,
} from "./spawn.ts";

const PROVIDER = "codex-cli";
const PROBE_TIMEOUT_MS = 30_000;

const AUTH_PATTERNS = [
  /not logged in/i,
  /please run\s+codex login/i,
  /run:?\s*codex login/i,
  /unauthorized/i,
  /authentication (?:failed|required|error)/i,
  /no api key|missing api key|invalid api key/i,
  /sign in/i,
];

function mapUsage(u: unknown): Usage {
  const o = (u ?? {}) as Record<string, unknown>;
  const totalInput = num(o.input_tokens);
  const cacheRead = num(o.cached_input_tokens);
  const uncachedInput = Math.max(0, totalInput - cacheRead);
  const output = num(o.output_tokens);
  return {
    inputTokens: uncachedInput,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: 0,
    totalTokens: uncachedInput + output + cacheRead,
  };
}

function mapEffort(effort: ReasoningEffort | undefined): ModelReasoningEffort | undefined {
  if (!effort) return undefined;
  if (effort === "low") return "low";
  if (effort === "medium") return "medium";
  if (effort === "high") return "high";
  if (effort === "xhigh" || effort === "max") return "xhigh";
  return undefined;
}

function classifyError(haystack: string): CliErrorCode {
  if (matchesAny(haystack, AUTH_PATTERNS)) return "auth_required";
  if (matchesAny(haystack, QUOTA_PATTERNS)) return "quota";
  if (matchesAny(haystack, TRANSIENT_PATTERNS)) return "transient";
  return "unknown";
}

export interface CodexCliBrainOptions {
  command?: string;
  model?: string;
}

export function createCodexCliBrain(
  opts: CodexCliBrainOptions = {},
): CliBrain & OneShotBrain {
  const defaultModel = opts.model ?? "gpt-5.6-sol";

  const resolve = () =>
    resolveBinary({
      command: opts.command,
      envVar: "CODEX_BIN",
      fallback: "codex",
    });

  async function probe(signal?: AbortSignal): Promise<CliProbeResult> {
    const bin = resolve();
    if (!bin) {
      return {
        status: "not-installed",
        detail: "codex CLI/SDK binary not found (checked options.command, CODEX_BIN, PATH)",
      };
    }

    try {
      const codex = new Codex({ codexPathOverride: bin });
      const thread = codex.startThread({
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        approvalPolicy: "never",
      });

      const effectiveSignal = signal ?? AbortSignal.timeout(PROBE_TIMEOUT_MS);
      const streamed = await thread.runStreamed("Respond with the single word: hello.", {
        signal: effectiveSignal,
      });

      let text = "";
      let sawTurnComplete = false;
      let errorText: string | undefined;

      for await (const ev of streamed.events) {
        if (ev.type === "item.completed" && ev.item.type === "agent_message") {
          text += ev.item.text;
        } else if (ev.type === "turn.completed") {
          sawTurnComplete = true;
        } else if (ev.type === "turn.failed") {
          errorText = ev.error?.message ?? "codex probe error";
        } else if (ev.type === "error") {
          errorText = ev.message ?? "codex probe error";
        }
      }

      if (sawTurnComplete && !errorText && /hello/i.test(text)) {
        return { status: "ready" };
      }

      const haystack = errorText ?? text;
      if (matchesAny(haystack, AUTH_PATTERNS)) {
        return {
          status: "needs-login",
          loginHint: "run: codex login",
          detail: errorText,
        };
      }

      return {
        status: "broken",
        detail: errorText || `unexpected probe output`,
      };
    } catch (err) {
      if (err instanceof SpawnError && err.kind === "aborted") throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (matchesAny(msg, AUTH_PATTERNS)) {
        return {
          status: "needs-login",
          loginHint: "run: codex login",
          detail: msg,
        };
      }
      return {
        status: "broken",
        detail: msg,
      };
    }
  }

  async function runTurn(req: CliTurnRequest): Promise<CliTurnResult> {
    const bin = resolve();
    if (!bin) {
      return {
        text: "",
        usage: zeroUsage(),
        stopReason: "error",
        error: { code: "not_installed", message: "codex SDK binary not found" },
      };
    }

    try {
      const codex = new Codex({
        codexPathOverride: bin,
        config: {
          mcp_servers: {
            [OLLE_MCP_SERVER_NAME]: {
              command: req.bridge.command,
              args: req.bridge.args,
            },
          },
        },
      });

      const threadOptions = {
        model: req.model || defaultModel,
        sandboxMode: "read-only" as const,
        approvalPolicy: "never" as const,
        skipGitRepoCheck: true,
        modelReasoningEffort: mapEffort(req.effort),
      };

      const thread = req.resumeSessionId
        ? codex.resumeThread(req.resumeSessionId, threadOptions)
        : codex.startThread(threadOptions);

      let promptInput: string;
      if (req.resumeSessionId) {
        promptInput = req.prompt;
      } else {
        const parts = [req.system, req.priorTranscript, req.prompt].filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        );
        promptInput = parts.join("\n\n");
      }

      const streamed = await thread.runStreamed(promptInput, { signal: req.signal });

      let text = "";
      let usage = zeroUsage();
      let sessionId: string | undefined = thread.id ?? req.resumeSessionId;
      let turnFailed = false;
      let errorText: string | undefined;

      for await (const ev of streamed.events) {
        if (ev.type === "thread.started") {
          sessionId = ev.thread_id;
        } else if (ev.type === "item.completed" && ev.item.type === "agent_message") {
          text += ev.item.text;
          req.onTextDelta?.(ev.item.text);
        } else if (ev.type === "turn.completed") {
          if (ev.usage) usage = mapUsage(ev.usage);
        } else if (ev.type === "turn.failed") {
          turnFailed = true;
          errorText = ev.error?.message || "codex turn failed";
        } else if (ev.type === "error") {
          turnFailed = true;
          errorText = ev.message || "codex error";
        }
      }

      if (turnFailed) {
        const haystack = errorText ?? text;
        const code = classifyError(haystack);
        const loginHint = code === "auth_required" ? "run: codex login" : undefined;
        return {
          text,
          usage,
          sessionId,
          stopReason: "error",
          error: {
            code,
            message: errorText || "codex turn failed",
            loginHint,
          },
        };
      }

      return {
        text,
        usage,
        sessionId,
        stopReason: "end_turn",
      };
    } catch (err) {
      if (err instanceof SpawnError) {
        if (err.kind === "aborted") throw err;
        return {
          text: "",
          usage: zeroUsage(),
          stopReason: "error",
          error: { code: classifySpawnError(err), message: err.message },
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      const code = classifyError(msg);
      return {
        text: "",
        usage: zeroUsage(),
        stopReason: "error",
        error: { code, message: msg },
      };
    }
  }

  async function oneShot(req: OneShotRequest): Promise<OneShotResult> {
    const bin = resolve();
    if (!bin) throw new Error("codex SDK binary not found");

    const codex = new Codex({ codexPathOverride: bin });
    const thread = codex.startThread({
      model: req.model || defaultModel,
      sandboxMode: "read-only",
      approvalPolicy: "never",
      skipGitRepoCheck: true,
    });

    const parts = [req.system, req.prompt].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );

    const streamed = await thread.runStreamed(parts.join("\n\n"), { signal: req.signal });

    let text = "";
    let usage = zeroUsage();
    let turnFailed = false;
    let errorText: string | undefined;

    for await (const ev of streamed.events) {
      if (ev.type === "item.completed" && ev.item.type === "agent_message") {
        text += ev.item.text;
      } else if (ev.type === "turn.completed") {
        if (ev.usage) usage = mapUsage(ev.usage);
      } else if (ev.type === "turn.failed") {
        turnFailed = true;
        errorText = ev.error?.message || "codex one-shot failed";
      } else if (ev.type === "error") {
        turnFailed = true;
        errorText = ev.message || "codex error";
      }
    }

    if (turnFailed) {
      throw new Error(errorText || "codex one-shot failed");
    }

    return { text, usage };
  }

  return { provider: PROVIDER, defaultModel, probe, runTurn, oneShot };
}
