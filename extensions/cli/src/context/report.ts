import type { Usage } from "@nextcli/chat-contracts";
import type { ContextSnapshot } from "@nextcli/context";
import chalk from "chalk";

import { services } from "../services/index.js";
import type { SlashCommandResult } from "../ui/hooks/useChat.types.js";
import { formatContextLength } from "../util/modelSettings.js";

import { cacheHitPercent, getLastResponseUsage } from "./lastUsage.js";
import { cliContextSnapshot, nextRequestPrefix } from "./snapshot.js";

function count(tokens: number | undefined): string {
  const value =
    typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0;
  return value.toLocaleString("en-US");
}

function rows(segments: ContextSnapshot["segments"], indent: string): string[] {
  const lines: string[] = [];
  for (const segment of segments) {
    lines.push(
      `${indent}${segment.label}  ${count(segment.tokens)}  ${segment.source}`,
    );
    if (segment.children) {
      lines.push(...rows(segment.children, `${indent}  `));
    }
  }
  return lines;
}

function thresholdLine(snapshot: ContextSnapshot): string {
  const [first, ...rest] = snapshot.threshold.steps;
  const terms = [
    count(first?.tokens ?? snapshot.window),
    ...rest.map((step) => `${count(Math.abs(step.tokens))} ${step.label}`),
  ];
  return `${terms.join(" − ")} = ${count(snapshot.threshold.tokens)}`;
}

function measuredLine(usage: Usage | undefined): string {
  // Only a provider usage object is "Measured". An estimate, an interrupt
  // that never received usage, or a missing field is not.
  if (
    !usage ||
    !Number.isFinite(usage.promptTokens) ||
    !Number.isFinite(usage.completionTokens)
  ) {
    return "Measured: no provider usage for the last response";
  }
  const cached = usage.promptTokensDetails?.cachedTokens ?? 0;
  const written = usage.promptTokensDetails?.cacheWriteTokens ?? 0;
  return [
    "Measured",
    `prompt ${count(usage.promptTokens)}`,
    `output ${count(usage.completionTokens)}`,
    `cache read ${count(cached)}`,
    `cache write ${count(written)}`,
    `cache hit ${cacheHitPercent(usage)}`,
  ].join(" · ");
}

export function renderContextReport(
  snapshot: ContextSnapshot,
  usage: Usage | undefined,
): string {
  const lines = [
    chalk.bold(
      `Context ${formatContextLength(snapshot.used)} of ${formatContextLength(snapshot.window)}`,
    ),
    ...rows(snapshot.segments, ""),
    "",
    chalk.bold("Largest tool results"),
    ...(snapshot.largestToolResults.length > 0
      ? snapshot.largestToolResults.map(
          (result) => `${result.label}  ${count(result.tokens)}  estimated`,
        )
      : ["None"]),
    "",
    chalk.bold("Threshold"),
    thresholdLine(snapshot),
    "",
    measuredLine(usage),
  ];
  return lines.join("\n");
}

export async function handleContextSlashCommand(): Promise<SlashCommandResult> {
  if (services.systemMessage.getState().headless) {
    return {
      output:
        "Context breakdown is written to the trace when NEXTCLI_TRACE=basic.",
    };
  }
  return { output: await interactiveContextReport() };
}

/** Both interactive clients have an attended tool list, even though serve skips onboarding. */
export async function interactiveContextReport(): Promise<string> {
  const model = services.model.getState().model;
  if (!model) {
    return "No model selected.";
  }
  const { systemMessage, tools } = await nextRequestPrefix(model, false);
  const snapshot = await cliContextSnapshot({
    model,
    chatHistory: services.chatHistory.getHistory(),
    systemMessage,
    tools,
  });
  return renderContextReport(snapshot, getLastResponseUsage());
}
