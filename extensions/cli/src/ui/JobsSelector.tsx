import { Box, Text, useInput } from "ink";
import React, { useEffect, useState } from "react";

import {
  BackgroundJob,
  backgroundJobService,
} from "../services/BackgroundJobService.js";
import {
  BackgroundSubagentState,
  type BackgroundSubagentView,
  stopSubagentsForUser,
} from "../subagent/background.js";
import { truncateOutputFromStart } from "../util/truncateOutput.js";

import { defaultBoxStyles } from "./styles.js";
import { useBackgroundSubagents } from "./subagents/useBackgroundSubagents.js";

interface JobsSelectorProps {
  onCancel: () => void;
  /** Calls wait for approval, which the chat screen asks for */
  approvalsWaiting?: number;
}

type ViewMode = "list" | "detail";

const lastLines = (output: string) =>
  truncateOutputFromStart(output, { maxLines: 10, maxChars: 2000 }).output;

function getStatusColor(status: BackgroundJob["status"]): string {
  if (status === "running" || status === "pending") return "yellow";
  if (status === "completed") return "green";
  return "red";
}

function formatDuration(job: BackgroundJob): string {
  const endTime = job.endTime ? job.endTime.getTime() : Date.now();
  return `${Math.round((endTime - job.startTime.getTime()) / 1000)}s`;
}

function getSubagentColor(state: BackgroundSubagentState): string {
  if (state === BackgroundSubagentState.Running) return "yellow";
  return state === BackgroundSubagentState.Reported ? "green" : "red";
}

function SubagentDetail({ subagent }: { subagent: BackgroundSubagentView }) {
  const fields: [string, string][] = [
    ["ID", subagent.id],
    ["Status", subagent.state],
    ["Cost", `$${subagent.cost.toFixed(4)}`],
    ["Task", subagent.task],
  ];
  return (
    <Box {...defaultBoxStyles("blue")} flexDirection="column">
      <Text color="blue" bold>
        Subagent {subagent.name}
      </Text>
      <Text color="gray">Press Esc/b to go back, x to stop it</Text>
      <Text> </Text>
      {fields.map(([label, value]) => (
        <Box key={label} flexDirection="row" gap={1}>
          <Text color="gray">{label}:</Text>
          <Text>{value}</Text>
        </Box>
      ))}
      <Text> </Text>
      <Text color="gray">Last 10 lines of its work:</Text>
      <Box borderStyle="single" borderColor="gray" paddingX={1}>
        <Text>{lastLines(subagent.progress) || "(nothing yet)"}</Text>
      </Box>
    </Box>
  );
}

export interface JobsSelectorViewProps {
  onCancel: () => void;
  /** Calls wait for approval, which the chat screen asks for */
  approvalsWaiting?: number;
  /** Listed before the jobs. One leaves the list once its report is read */
  subagents: readonly BackgroundSubagentView[];
  jobs?: readonly BackgroundJob[];
  onStopSubagent: (id: string) => void;
  onStopAllSubagents: () => void;
  /** Called for the job on screen, which may have ended already */
  onCancelJob?: (id: string) => void;
}

export function JobsSelectorView({
  onCancel,
  approvalsWaiting = 0,
  subagents,
  jobs = [],
  onStopSubagent,
  onStopAllSubagents,
  onCancelJob,
}: JobsSelectorViewProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [selectedJobId, setSelectedJobId] = useState<string>();
  const [selectedSubagentId, setSelectedSubagentId] = useState<string>();
  const selectedSubagent = subagents.find(
    ({ id }) => id === selectedSubagentId,
  );
  const selectedJob = jobs.find(({ id }) => id === selectedJobId);
  const rowCount = subagents.length + jobs.length;
  const cursor = Math.min(selectedIndex, Math.max(0, rowCount - 1));
  const showsSubagent = viewMode === "detail" && !!selectedSubagentId;

  // Back to the list when the subagent on screen has left it
  useEffect(() => {
    if (showsSubagent && !selectedSubagent) {
      setViewMode("list");
      setSelectedSubagentId(undefined);
    }
  }, [showsSubagent, selectedSubagent]);

  useInput((input, key) => {
    // Handle key input when viewing job details
    if (viewMode === "detail") {
      // Go back to list view
      if (key.escape || input === "b") {
        setViewMode("list");
        setSelectedJobId(undefined);
        setSelectedSubagentId(undefined);
        return;
      }
      if (input === "x" && selectedSubagentId) {
        onStopSubagent(selectedSubagentId);
        return;
      }
      if (input === "x" && selectedJob && onCancelJob) {
        onCancelJob(selectedJob.id);
        return;
      }
      return;
    }

    // Handle key input when viewing job list
    if (key.escape || (key.ctrl && input === "c")) {
      onCancel();
      return;
    }

    // Navigate up and down the job list
    if (key.upArrow) {
      setSelectedIndex(cursor > 0 ? cursor - 1 : rowCount - 1);
      return;
    }
    if (key.downArrow) {
      setSelectedIndex(cursor < rowCount - 1 ? cursor + 1 : 0);
      return;
    }

    if (input === "a" && subagents.length > 0) {
      onStopAllSubagents();
      return;
    }

    // Select a subagent or a job to view its details
    if (key.return && rowCount > 0) {
      if (subagents[cursor]) {
        setSelectedSubagentId(subagents[cursor].id);
      } else {
        setSelectedJobId(jobs[cursor - subagents.length].id);
      }
      setViewMode("detail");
      return;
    }
  });

  if (selectedSubagent) {
    return <SubagentDetail subagent={selectedSubagent} />;
  }

  if (rowCount === 0) {
    return (
      <Box {...defaultBoxStyles("blue")}>
        <Text color="blue" bold>
          Background Jobs
        </Text>
        <Text> </Text>
        <Text color="gray">No background jobs</Text>
        <Text> </Text>
        <Text color="gray">Press Esc to go back</Text>
      </Box>
    );
  }

  if (viewMode === "detail" && selectedJob) {
    const freshJob = selectedJob;
    const lastOutput = lastLines(freshJob.output);

    return (
      <Box {...defaultBoxStyles("blue")} flexDirection="column">
        <Text color="blue" bold>
          Job Details
        </Text>
        <Text color="gray">Press Esc/b to go back, x to cancel job</Text>
        <Text> </Text>

        <Box flexDirection="row" gap={1}>
          <Text color="gray">ID:</Text>
          <Text color="cyan">{freshJob.id}</Text>
        </Box>

        <Box flexDirection="row" gap={1}>
          <Text color="gray">Status:</Text>
          <Text color={getStatusColor(freshJob.status)}>{freshJob.status}</Text>
        </Box>

        <Box flexDirection="row" gap={1}>
          <Text color="gray">Duration:</Text>
          <Text>{formatDuration(freshJob)}</Text>
        </Box>

        <Box flexDirection="row" gap={1}>
          <Text color="gray">Command:</Text>
          <Text>{freshJob.command}</Text>
        </Box>

        {freshJob.exitCode !== null && (
          <Box flexDirection="row" gap={1}>
            <Text color="gray">Exit Code:</Text>
            <Text color={freshJob.exitCode === 0 ? "green" : "red"}>
              {freshJob.exitCode}
            </Text>
          </Box>
        )}

        {freshJob.error && (
          <Box flexDirection="row" gap={1}>
            <Text color="gray">Error:</Text>
            <Text color="red">{freshJob.error}</Text>
          </Box>
        )}

        <Text> </Text>
        <Text color="gray">Last 10 lines of output:</Text>
        <Box borderStyle="single" borderColor="gray" paddingX={1}>
          <Text>{lastOutput || "(no output)"}</Text>
        </Box>
      </Box>
    );
  }

  // List screen
  return (
    <Box {...defaultBoxStyles("blue")}>
      <Text color="blue" bold>
        Background Jobs ({rowCount})
      </Text>
      <Text color="gray">
        ↑/↓ to navigate, Enter to view details, Esc to exit
        {subagents.length > 0 && ", a to stop all subagents"}
      </Text>
      {approvalsWaiting > 0 && (
        <Text color="yellow">
          {approvalsWaiting === 1
            ? "A tool call waits for your approval: press Esc to answer it"
            : `${approvalsWaiting} tool calls wait for your approval: press Esc to answer them`}
        </Text>
      )}
      <Text> </Text>

      {subagents.map((subagent, index) => (
        <Box key={subagent.id} flexDirection="row" gap={1}>
          <Text color={index === cursor ? "cyan" : undefined}>
            {index === cursor ? "❯ " : "  "}
          </Text>
          <Text color={getSubagentColor(subagent.state)}>
            {subagent.state.padEnd(10)}
          </Text>
          <Text color="cyan">{subagent.id}</Text>
          <Text wrap="truncate-end">
            {subagent.name} ({subagent.task})
          </Text>
        </Box>
      ))}

      {jobs.map((job, index) => {
        const isSelected = subagents.length + index === cursor;
        const prefix = isSelected ? "❯ " : "  ";

        return (
          <Box key={job.id} flexDirection="row" gap={1}>
            <Text color={isSelected ? "cyan" : undefined}>{prefix}</Text>
            <Text color={getStatusColor(job.status)}>
              {job.status.padEnd(10)}
            </Text>
            <Text color="cyan">{job.id}</Text>
            <Text color="gray">({formatDuration(job)})</Text>
            <Text>
              {job.command.substring(0, 30)}
              {job.command.length > 30 ? "..." : ""}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

export function JobsSelector({
  onCancel,
  approvalsWaiting = 0,
}: JobsSelectorProps) {
  const [jobs, setJobs] = useState(() => backgroundJobService.getAllJobs());
  const subagents = useBackgroundSubagents();

  useEffect(() => {
    const interval = setInterval(() => {
      setJobs(backgroundJobService.getAllJobs());
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <JobsSelectorView
      onCancel={onCancel}
      approvalsWaiting={approvalsWaiting}
      subagents={subagents}
      jobs={jobs}
      onStopSubagent={(id) => stopSubagentsForUser(id)}
      onStopAllSubagents={() => stopSubagentsForUser()}
      onCancelJob={(id) => {
        const job = backgroundJobService.getJob(id);
        if (job && (job.status === "running" || job.status === "pending")) {
          backgroundJobService.cancelJob(id);
          setJobs(backgroundJobService.getAllJobs());
        }
      }}
    />
  );
}
