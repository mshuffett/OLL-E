import React from "react";
import { render } from "ink";
import { resolvePaths } from "../../paths.ts";
import { connectOrExit } from "../ipc-helper.ts";
import { ModelMenuApp } from "./app.tsx";

export async function runInkModelMenu(): Promise<void> {
  const paths = resolvePaths();
  const client = await connectOrExit(paths.socketFile);

  const [currentModel, secrets] = await Promise.all([
    client
      .call<{ model: string }>("model.get")
      .then((r) => r.model)
      .catch(() => "gpt-5.6-sol"),
    client
      .call<Array<{ name: string }>>("secrets.list")
      .catch(() => []),
  ]);

  const hasOpenAiKey = secrets.some((s) => s.name === "OPENAI_API_KEY");
  const hasAnthropicKey = secrets.some((s) => s.name === "ANTHROPIC_API_KEY");

  const app = render(
    <ModelMenuApp
      client={client}
      currentModel={currentModel}
      hasOpenAiKey={hasOpenAiKey}
      hasAnthropicKey={hasAnthropicKey}
    />,
  );

  await app.waitUntilExit();
  client.close();
}
