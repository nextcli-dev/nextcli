/**
 * The cn tools a subagent never gets, whatever its policies say.
 * - Subagent, StopSubagent and AskQuestion: it works on a delegated task, the
 *   other subagents are the main session's, and a question from it would
 *   interrupt the main session's turn.
 * - SearchHistory and ReadHistory: a delegated task has no conversation of
 *   its own to recall.
 * - Exit, ReportFailure and UploadArtifact: Exit ends the whole process, and
 *   the other two act for the main session's agent. A subagent that fails
 *   reports to the main session.
 */
export const SUBAGENT_CHILD_EXCLUDED_TOOLS: readonly string[] = [
  "Subagent",
  "StopSubagent",
  "AskQuestion",
  "SearchHistory",
  "ReadHistory",
  "Exit",
  "ReportFailure",
  "UploadArtifact",
];
