import path from "path";

import { Box, Text } from "ink";
import React, { useEffect, useState } from "react";

import type { ContextUsage } from "../../context/usage.js";
import { setExitMessageCallback, shouldShowExitMessage } from "../../index.js";
import type { PermissionMode } from "../../permissions/types.js";
import { ContextPercentageDisplay } from "../components/ContextPercentageDisplay.js";
import { ModeBadge } from "../components/ModeIndicator.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";

export interface AttachStatusBarProps {
  mode: PermissionMode;
  workspaceDirectory?: string;
  serveUrl: string;
  modelTitle?: string;
  contextUsage?: ContextUsage;
  totalCost?: number;
  subagentCost?: number;
  isVerboseMode?: boolean;
  disconnected?: boolean;
}

export function formatWorkspaceLabel(
  workspaceDirectory: string | undefined,
  maxWidth: number,
): string {
  if (!workspaceDirectory || maxWidth <= 0) {
    return "";
  }
  if (workspaceDirectory.length <= maxWidth) {
    return workspaceDirectory;
  }
  const base = path.basename(workspaceDirectory);
  if (base && base.length <= maxWidth) {
    return base;
  }
  return base.slice(0, maxWidth);
}

export function formatServeTarget(serveUrl: string): string {
  try {
    const parsed = new URL(serveUrl);
    const suffix = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${suffix}`;
  } catch {
    return serveUrl;
  }
}

export const AttachStatusBar: React.FC<AttachStatusBarProps> = ({
  mode,
  workspaceDirectory,
  serveUrl,
  modelTitle,
  contextUsage,
  totalCost,
  subagentCost,
  isVerboseMode = false,
  disconnected = false,
}) => {
  const { columns } = useTerminalSize();
  const [, setRefreshTrigger] = useState(0);

  useEffect(() => {
    setExitMessageCallback(() => {
      setRefreshTrigger((prev) => prev + 1);
    });
    return () => {
      setExitMessageCallback(() => {});
    };
  }, []);

  const showingExitMessage = shouldShowExitMessage();
  const workspaceLabel = formatWorkspaceLabel(
    workspaceDirectory,
    Math.floor(columns / 2),
  );
  const serveTarget = formatServeTarget(serveUrl);
  const hasLeadingLabel =
    mode !== "normal" || showingExitMessage || Boolean(workspaceLabel);
  const hasBeforeModel = hasLeadingLabel || Boolean(contextUsage);
  const hasBeforeCost = hasBeforeModel || Boolean(modelTitle);

  return (
    <Box flexDirection="row" justifyContent="space-between" alignItems="center">
      <Box marginLeft={2} flexDirection="row" alignItems="center">
        {mode === "normal" ? (
          <React.Fragment>
            {showingExitMessage ? (
              <Text color="dim" wrap="truncate-start">
                ctrl+c to exit
              </Text>
            ) : workspaceLabel ? (
              <Text color="dim" wrap="truncate-start">
                {workspaceLabel}
              </Text>
            ) : null}
          </React.Fragment>
        ) : (
          <ModeBadge mode={mode} />
        )}
        {contextUsage && (
          <React.Fragment>
            {hasLeadingLabel && <Text color="dim"> • </Text>}
            <ContextPercentageDisplay usage={contextUsage} />
          </React.Fragment>
        )}
        {modelTitle && (
          <React.Fragment>
            {hasBeforeModel && <Text color="dim"> • </Text>}
            <Text color="dim" wrap="truncate-end">
              {modelTitle}
            </Text>
          </React.Fragment>
        )}
        {isVerboseMode && totalCost !== undefined && totalCost > 0 && (
          <React.Fragment>
            {hasBeforeCost && <Text color="dim"> • </Text>}
            <Box flexShrink={0}>
              <Text color="dim" wrap="truncate-end">
                Cost: ${totalCost.toFixed(4)}
                {subagentCost ? ` (subagents $${subagentCost.toFixed(4)})` : ""}
              </Text>
            </Box>
          </React.Fragment>
        )}
      </Box>
      <Box marginRight={2} marginLeft={2}>
        <Text color={disconnected ? "yellow" : "cyan"}>
          {disconnected
            ? `◉ Disconnected (${serveTarget})`
            : `◉ ${serveTarget}`}
        </Text>
      </Box>
    </Box>
  );
};
