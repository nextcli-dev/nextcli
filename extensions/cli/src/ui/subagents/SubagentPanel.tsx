import { Box, Text } from "ink";
import React from "react";

import {
  BackgroundSubagentState,
  type BackgroundSubagentView,
} from "../../subagent/background.js";
import { formatFirstToolArgument } from "../../tools/formatters.js";
import type { ActivePermissionRequest } from "../hooks/useChat.types.js";
import { Timer } from "../Timer.js";

import { useBackgroundSubagents } from "./useBackgroundSubagents.js";

/** The bottom section can't shrink, so only so many rows */
const MAX_ROWS = 4;

interface SubagentPanelProps {
  /** The calls waiting for approval: a subagent's shows on its row */
  permissionRequests: ActivePermissionRequest[];
}

interface Row {
  subagent: BackgroundSubagentView;
  request?: ActivePermissionRequest;
}

/** The newest line of what a subagent shows: its text or its tool call */
export function latestActivity({ progress }: BackgroundSubagentView): string {
  const line = progress.trimEnd().split("\n").at(-1) ?? "";
  return line.replace(/^● /, "") || "Working";
}

function SubagentRow({ subagent, request }: Row) {
  const running = subagent.state === BackgroundSubagentState.Running;
  let mark = <Text color="blue">◐</Text>;
  let activity = latestActivity(subagent);
  if (request) {
    mark = <Text color="yellow">!</Text>;
    const argument = formatFirstToolArgument(request.toolArgs);
    activity = `asks: ${request.toolName}${argument && `(${argument})`}`;
  } else if (!running) {
    const stopped = subagent.state === BackgroundSubagentState.Stopped;
    mark = stopped ? <Text color="red">■</Text> : <Text color="green">✓</Text>;
    activity = stopped ? "Stopped" : "Reported: the main agent reads it next";
  }
  return (
    <Box gap={1}>
      <Box flexShrink={0}>{mark}</Box>
      <Box flexGrow={1} flexShrink={1} minWidth={0}>
        <Text wrap="truncate-end">
          {subagent.name} ({subagent.task})<Text color="dim"> {activity}</Text>
        </Text>
      </Box>
      <Box flexShrink={0} gap={1}>
        {running && <Timer startTime={subagent.startedAt} />}
        <Text color="dim">${subagent.cost.toFixed(4)}</Text>
      </Box>
    </Box>
  );
}

interface SubagentPanelViewProps extends SubagentPanelProps {
  subagents: readonly BackgroundSubagentView[];
}

/**
 * The background subagents above the input, while any runs or its report
 * waits. The ones that need an approval come first.
 */
export function SubagentPanelView({
  subagents,
  permissionRequests,
}: SubagentPanelViewProps) {
  if (subagents.length === 0) {
    return null;
  }
  const rows = subagents
    .map(
      (subagent): Row => ({
        subagent,
        request: permissionRequests.find(
          (request) => request.subagent?.toolCallId === subagent.toolCallId,
        ),
      }),
    )
    .sort((a, b) => Number(!!b.request) - Number(!!a.request));
  const running = subagents.filter(
    ({ state }) => state === BackgroundSubagentState.Running,
  ).length;
  const asking = rows.filter(({ request }) => request).length;
  const ended = subagents.length - running;
  const counts = [
    running > 0 && `${running} running`,
    asking > 0 && `${asking} ${asking === 1 ? "needs" : "need"} approval`,
    ended > 0 && `${ended} ended`,
  ];
  const hidden = rows.length - MAX_ROWS;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between">
        <Text color="dim">Subagents: {counts.filter(Boolean).join(", ")}</Text>
        <Text color="dim">/jobs to see or stop them</Text>
      </Box>
      {rows.slice(0, MAX_ROWS).map((row) => (
        <SubagentRow key={row.subagent.id} {...row} />
      ))}
      {hidden > 0 && <Text color="dim"> +{hidden} more in /jobs</Text>}
    </Box>
  );
}

export function SubagentPanel({ permissionRequests }: SubagentPanelProps) {
  const subagents = useBackgroundSubagents();
  return (
    <SubagentPanelView
      subagents={subagents}
      permissionRequests={permissionRequests}
    />
  );
}
