// Claude Code Agent SDK adapter. Uses `@anthropic-ai/claude-agent-sdk` to drive
// the Claude Code engine as an LLM backend. Shares the same interface as ./codex.ts,
// adapting to Claude Agent SDK's query stream API and options.
//
// OLL-E's tools reach the turn over MCP (configured through `mcpServers` in
// options).

import { query } from "@anthropic-ai/claude-agent-sdk";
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

const PROVIDER = "claude-cli";
const PROBE_TIMEOUT_MS = 30_000;

const AUTH_PATTERNS = [
  /not logged in/i,
  /please run\s+(?:\/|claude\s+)?login/i,
  /invalid api key/i,
  /unauthorized/i,
  /authentication (?:failed|required|error)/i,
  /\/login\b/i,
  /run:?\s*claude login/i,
];

function mapUsage(u: unknown): Usage {
  const o = (u ?? {}) as Record<string, unknown>;
  const inputTokens = num(o.input_tokens);
  const outputTokens = num(o.output_tokens);
  const cacheRead = num(o.cache_read_input_tokens);
  const cacheCreation = num(o.cache_creation_input_tokens);
  const totalTokens = num(o.total_tokens) || inputTokens + outputTokens + cacheRead + cacheCreation;
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreation,
    totalTokens,
  };
}

function mapEffort(effort: ReasoningEffort | undefined): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  if (!effort) return undefined;
  if (effort === "low") return "low";
  if (effort === "medium") return "medium";
  if (effort === "high") return "high";
  if (effort === "xhigh") return "xhigh";
  if (effort === "max") return "max";
  return undefined;
}

function classifyError(haystack: string): CliErrorCode {
  if (matchesAny(haystack, AUTH_PATTERNS)) return "auth_required";
  if (matchesAny(haystack, QUOTA_PATTERNS)) return "quota";
  if (matchesAny(haystack, TRANSIENT_PATTERNS)) return "transient";
  return "unknown";
}

export interface ClaudeCliBrainOptions {
  command?: string;
  model?: string;
}

export function createClaudeCliBrain(
  opts: ClaudeCliBrainOptions = {},
): CliBrain & OneShotBrain {
  const defaultModel = opts.model ?? "claude-opus-5";

  const resolve = () =>
    resolveBinary({
      command: opts.command,
      envVar: "CLAUDE_CODE_BIN",
      fallback: "claude",
    });

  async function probe(signal?: AbortSignal): Promise<CliProbeResult> {
    const bin = resolve();
    if (!bin) {
      return {
        status: "not-installed",
        detail: "claude CLI/SDK binary not found (checked options.command, CLAUDE_CODE_BIN, PATH)",
      };
    }

    try {
      const q = query({
        prompt: "Respond with the single word: hello.",
        options: {
          model: defaultModel,
        },
      });

      let text = "";
      let errorText: string | undefined;

      for await (const msg of q) {
        const m = msg as Record<string, unknown>;
        if (m.type === "result" && typeof m.result === "string") {
          text += m.result;
        } else if (m.type === "assistant" && typeof m.text === "string") {
          text += m.text;
        } else if (m.type === "error" && typeof m.message === "string") {
          errorText = m.message;
        }
      }

      if (!errorText && /hello/i.test(text)) {
        return { status: "ready" };
      }

      const haystack = errorText ?? text;
      if (matchesAny(haystack, AUTH_PATTERNS)) {
        return {
          status: "needs-login",
          loginHint: "run: claude login",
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
          loginHint: "run: claude login",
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
        error: { code: "not_installed", message: "claude SDK binary not found" },
      };
    }

    try {
      let promptInput: string;
      if (req.resumeSessionId) {
        promptInput = req.prompt;
      } else {
        const parts = [req.system, req.priorTranscript, req.prompt].filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        );
        promptInput = parts.join("\n\n");
      }

      const options: Record<string, unknown> = {
        model: req.model || defaultModel,
        effort: mapEffort(req.effort),
        mcpServers: {
          [OLLE_MCP_SERVER_NAME]: {
            command: req.bridge.command,
            args: req.bridge.args,
          },
        },
      };

      if (req.resumeSessionId) {
        options.resume = req.resumeSessionId;
      }

      const q = query({
        prompt: promptInput,
        options,
      });

      let text = "";
      let usage = zeroUsage();
      let sessionId: string | undefined = req.resumeSessionId;
      let turnFailed = false;
      let errorText: string | undefined;

      for await (const msg of q) {
        const m = msg as Record<string, unknown>;
        if (m.session_id && typeof m.session_id === "string") {
          sessionId = m.session_id;
        }

        if (m.type === "result" && typeof m.result === "string") {
          text += m.result;
          if (m.usage) usage = mapUsage(m.usage);
        } else if (m.type === "assistant" && typeof m.text === "string") {
          text += m.text;
          req.onTextDelta?.(m.text);
        } else if (m.type === "stream_event") {
          const event = m.event as Record<string, unknown> | undefined;
          if (event?.type === "content_block_delta") {
            const delta = event.delta as Record<string, unknown> | undefined;
            if (delta?.type === "text_delta" && typeof delta.text === "string") {
              text += delta.text;
              req.onTextDelta?.(delta.text);
            }
          }
        } else if (m.type === "error") {
          turnFailed = true;
          errorText = typeof m.message === "string" ? m.message : "claude turn failed";
        }
      }

      if (turnFailed) {
        const haystack = errorText ?? text;
        const code = classifyError(haystack);
        const loginHint = code === "auth_required" ? "run: claude login" : undefined;
        return {
          text,
          usage,
          sessionId,
          stopReason: "error",
          error: {
            code,
            message: errorText || "claude turn failed",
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
    if (!bin) throw new Error("claude SDK binary not found");

    const parts = [req.system, req.prompt].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );

    const q = query({
      prompt: parts.join("\n\n"),
      options: {
        model: req.model || defaultModel,
      },
    });

    let text = "";
    let usage = zeroUsage();
    let turnFailed = false;
    let errorText: string | undefined;

    for await (const msg of q) {
      const m = msg as Record<string, unknown>;
      if (m.type === "result" && typeof m.result === "string") {
        text += m.result;
        if (m.usage) usage = mapUsage(m.usage);
      } else if (m.type === "assistant" && typeof m.text === "string") {
        text += m.text;
      } else if (m.type === "error") {
        turnFailed = true;
        errorText = typeof m.message === "string" ? m.message : "claude one-shot failed";
      }
    }

    if (turnFailed) {
      throw new Error(errorText || "claude one-shot failed");
    }

    return { text, usage };
  }

  return { provider: PROVIDER, defaultModel, probe, runTurn, oneShot };
}
