import path from "path";

/**
 * Formats a single tool argument for display
 * @param value The argument value
 * @returns A formatted string representation of the value
 */
export function formatToolArgument(value: any): string {
  if (value === null || value === undefined) {
    return "";
  }

  // Convert absolute paths to relative paths
  if (typeof value === "string" && path.isAbsolute(value)) {
    const workspaceRoot = process.cwd();
    const relativePath = path.relative(workspaceRoot, value);
    // Normalize path separators to forward slashes for cross-platform consistency
    return (relativePath || value).replace(/\\/g, "/");
  }

  // Return other values as strings
  return String(value);
}

/**
 * A tool call's first argument as a call title shows it: a path, number or
 * boolean in full, a string's first line, and nothing for other values
 */
export function formatFirstToolArgument(args: unknown): string {
  if (!args || typeof args !== "object") {
    return "";
  }
  const first = Object.entries(args)[0];
  if (!first) {
    return "";
  }
  const [key, value] = first;
  if (
    key.toLowerCase().includes("path") ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return formatToolArgument(value);
  }
  if (typeof value !== "string") {
    return "";
  }
  const valueLines = value.split("\n");
  if (valueLines.length === 1) {
    return formatToolArgument(value);
  }
  // For multi-line strings, show first line with ellipsis
  const firstLine = valueLines[0].trim();
  return firstLine ? `${formatToolArgument(firstLine)}...` : "...";
}
