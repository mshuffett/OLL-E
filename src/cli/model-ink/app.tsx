import React, { useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import type { IpcClient } from "../../ipc/client.ts";

export interface ModelOption {
  id: string;
  name: string;
  provider: string;
  reasoning: string;
  description?: string;
}

export const MODEL_OPTIONS: ModelOption[] = [
  {
    id: "gpt-5.6-sol",
    name: "gpt-5.6-sol",
    provider: "OpenAI / Codex",
    reasoning: "High Thinking",
    description: "Default for Codex & OpenAI with Sol high-effort reasoning",
  },
  {
    id: "gpt-5.6",
    name: "gpt-5.6",
    provider: "OpenAI / Codex",
    reasoning: "High Thinking",
    description: "Standard gpt-5.6 model with high-effort reasoning",
  },
  {
    id: "claude-opus-5",
    name: "claude-opus-5",
    provider: "Anthropic / Claude",
    reasoning: "High Thinking",
    description: "Flagship Claude 5 Opus model with high reasoning depth",
  },
  {
    id: "gpt-5.5",
    name: "gpt-5.5",
    provider: "OpenAI",
    reasoning: "Medium Thinking",
    description: "Balanced OpenAI model",
  },
  {
    id: "claude-opus-4-8",
    name: "claude-opus-4-8",
    provider: "Anthropic",
    reasoning: "High Thinking",
    description: "Opus 4.8 frontier reasoning model",
  },
  {
    id: "claude-sonnet-4-6",
    name: "claude-sonnet-4-6",
    provider: "Anthropic",
    reasoning: "Medium Thinking",
    description: "Fast, highly capable Sonnet model",
  },
  {
    id: "gpt-4o",
    name: "gpt-4o",
    provider: "OpenAI",
    reasoning: "Standard",
    description: "OpenAI baseline multimodal model",
  },
];

interface ModelMenuAppProps {
  client: IpcClient;
  currentModel: string;
  hasOpenAiKey?: boolean;
  hasAnthropicKey?: boolean;
  onSelect?: (model: string) => void;
  onClose?: () => void;
}

export function ModelMenuApp({
  client,
  currentModel,
  hasOpenAiKey = false,
  hasAnthropicKey = false,
  onSelect,
  onClose,
}: ModelMenuAppProps) {
  const { exit } = useApp();
  
  // Find initial index matching currentModel or default to 0
  const initialIdx = Math.max(
    0,
    MODEL_OPTIONS.findIndex((m) => m.id === currentModel),
  );

  const [selectedIndex, setSelectedIndex] = useState(initialIdx);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useInput((input, key) => {
    if (isSaving) return;

    if (key.upArrow || input === "k") {
      setSelectedIndex((prev) => (prev > 0 ? prev - 1 : MODEL_OPTIONS.length - 1));
    } else if (key.downArrow || input === "j") {
      setSelectedIndex((prev) => (prev < MODEL_OPTIONS.length - 1 ? prev + 1 : 0));
    } else if (key.return) {
      const selected = MODEL_OPTIONS[selectedIndex];
      if (!selected) return;

      if (onSelect) {
        onSelect(selected.id);
        onClose?.();
        return;
      }

      setIsSaving(true);
      setStatusMessage(`Setting default model to ${selected.id}...`);

      client
        .call<{ model: string }>("model.set", { model: selected.id })
        .then((r) => {
          setStatusMessage(`✓ Default model updated to ${r.model}`);
          setTimeout(() => {
            exit();
          }, 300);
        })
        .catch((err) => {
          setIsSaving(false);
          setStatusMessage(`✗ Error: ${(err as Error).message}`);
        });
    } else if (input === "q" || key.escape) {
      if (onClose) {
        onClose();
      } else {
        exit();
      }
    }
  });

  const selectedModel = MODEL_OPTIONS[selectedIndex];

  return (
    <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
      <Box marginBottom={1} flexDirection="column">
        <Text bold color="cyan">
          OLL-E Model Selection Menu
        </Text>
        <Text color="gray">
          Current Active Model: <Text color="green" bold>{currentModel || "none"}</Text>
        </Text>
        <Text color="gray">
          Backends: OpenAI Key: {hasOpenAiKey ? <Text color="green">✓ Present</Text> : <Text color="yellow">Missing</Text>} | Anthropic Key: {hasAnthropicKey ? <Text color="green">✓ Present</Text> : <Text color="yellow">Missing</Text>}
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Text bold color="white">
          Available Models:
        </Text>
        {MODEL_OPTIONS.map((opt, idx) => {
          const isSelected = idx === selectedIndex;
          const isCurrent = opt.id === currentModel;
          const prefix = isSelected ? "  ▶ " : "    ";

          return (
            <Box key={opt.id}>
              <Text color={isSelected ? "cyan" : "white"} bold={isSelected}>
                {prefix}
                {opt.id.padEnd(20)}
              </Text>
              <Text color="gray">
                [{opt.provider}]
              </Text>
              <Text color="magenta"> [{opt.reasoning}]</Text>
              {isCurrent && <Text color="green"> (active)</Text>}
            </Box>
          );
        })}
      </Box>

      {selectedModel?.description && (
        <Box marginBottom={1} paddingLeft={2}>
          <Text italic color="yellow">
            ℹ {selectedModel.description}
          </Text>
        </Box>
      )}

      {statusMessage ? (
        <Box marginTop={1}>
          <Text bold color={statusMessage.startsWith("✓") ? "green" : statusMessage.startsWith("✗") ? "red" : "yellow"}>
            {statusMessage}
          </Text>
        </Box>
      ) : (
        <Box marginTop={1} borderColor="gray" borderStyle="single">
          <Text color="gray">
            Controls: <Text bold color="white">↑/↓</Text> navigate | <Text bold color="white">Enter</Text> set default model | <Text bold color="white">q/Esc</Text> exit
          </Text>
        </Box>
      )}
    </Box>
  );
}
