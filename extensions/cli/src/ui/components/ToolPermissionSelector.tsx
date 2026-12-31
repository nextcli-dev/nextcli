import { Box, type DOMElement, Text, useBoxMetrics, useInput } from "ink";
import React, { useContext, useRef, useState } from "react";

import { ToolCallTitle } from "src/tools/ToolCallTitle.js";

import { ToolCallPreview } from "../../tools/types.js";
import { BottomSectionContext } from "../context/BottomSectionContext.js";
import { defaultBoxStyles } from "../styles.js";

import { ClipToFit, linesWord } from "./ClipToFit.js";
import { ToolPreview } from "./ToolPreview.js";

// show dangerous commmand warning only once per CLI process
let hasShownDangerousCommandWarning = false;

interface PermissionOption {
  id: string;
  name: string;
  color: string;
  approved: boolean;
  createPolicy?: boolean;
  stopStream?: boolean;
}

interface ToolPermissionSelectorProps {
  toolName: string;
  toolArgs: any;
  requestId: string;
  toolCallPreview?: ToolCallPreview[];
  hasDynamicEvaluation?: boolean;
  /** The subagent that asks, when it isn't the main session */
  subagent?: string;
  /** How many calls wait for approval, this one included */
  waiting?: number;
  onResponse: (
    requestId: string,
    approved: boolean,
    createPolicy?: boolean,
    stopStream?: boolean,
  ) => void;
}

const getPermissionOptions = (): PermissionOption[] => {
  return [
    { id: "approve", name: "Continue", color: "green", approved: true },
    {
      id: "approve_policy",
      name: "Continue + don't ask again",
      color: "cyan",
      approved: true,
      createPolicy: true,
    },
    {
      id: "deny_stop",
      name: "No, and tell NextCLI what to do differently",
      color: "yellow",
      approved: false,
      stopStream: true,
    },
  ];
};

export const ToolPermissionSelector: React.FC<ToolPermissionSelectorProps> = ({
  toolName,
  toolArgs,
  requestId,
  toolCallPreview,
  hasDynamicEvaluation = false,
  subagent,
  waiting = 1,
  onResponse,
}) => {
  const permissionOptions = getPermissionOptions();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [initialHasShownDangerousCommand] = useState(
    hasShownDangerousCommandWarning,
  );
  hasShownDangerousCommandWarning = false;
  const showDynamicWarning =
    hasDynamicEvaluation && !initialHasShownDangerousCommand;

  // The bottom section can't shrink, so the preview gets the rows its status
  // lines, this prompt's border, title, question and choices leave, counted
  // as rendered rows. None until the section has been measured.
  const bottomSection = useContext(BottomSectionContext);
  const previewRef = useRef<DOMElement>(null);
  const { height: previewHeight } = useBoxMetrics(previewRef);
  let previewRows: number | undefined;
  if (bottomSection) {
    const otherRows = bottomSection.height - previewHeight;
    previewRows =
      bottomSection.height > 0
        ? Math.max(0, bottomSection.maxRows - otherRows)
        : 0;
  }

  useInput((input, key) => {
    if (key.return) {
      const selectedOption = permissionOptions[selectedIndex];
      onResponse(
        requestId,
        selectedOption.approved,
        selectedOption.createPolicy,
        selectedOption.stopStream,
      );
      return;
    }

    // Tab to continue (approve)
    if (key.tab && !key.shift) {
      onResponse(requestId, true, false, false);
      return;
    }

    // Shift+Tab to continue with policy creation
    if (key.tab && key.shift) {
      onResponse(requestId, true, true, false);
      return;
    }

    // Escape or Ctrl+C to reject with stop stream
    if (key.escape || (key.ctrl && input === "c")) {
      onResponse(requestId, false, false, true);
      return;
    }

    if (key.upArrow) {
      setSelectedIndex(Math.max(0, selectedIndex - 1));
    } else if (key.downArrow) {
      setSelectedIndex(
        Math.min(permissionOptions.length - 1, selectedIndex + 1),
      );
    }

    // Also support y/n for quick responses
    if (input === "y" || input === "Y") {
      onResponse(requestId, true, false, false);
    } else if (input === "n" || input === "N") {
      onResponse(requestId, false, false, true);
    }
  });

  return (
    <Box {...defaultBoxStyles("magenta")}>
      {subagent && (
        <Text color="magenta">
          Subagent {subagent} asks{waiting > 1 && ` (1 of ${waiting})`}:
        </Text>
      )}
      <Text color="magenta" bold>
        <ToolCallTitle toolName={toolName} args={toolArgs} />
      </Text>

      {/* Show preview of what the tool will do, in the rows the rest of the
          screen leaves, so the question and the choices stay visible */}
      <Box ref={previewRef} flexDirection="column">
        <ClipToFit
          keep="start"
          maxRows={previewRows}
          note={(hidden) => `↓ ${linesWord(hidden)}`}
        >
          <ToolPreview
            toolName={toolName}
            toolArgs={toolArgs}
            toolCallPreview={toolCallPreview}
          />
        </ClipToFit>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color="dim">Would you like to continue?</Text>
        {showDynamicWarning && (
          <Box marginTop={1}>
            <Text color="yellow" dimColor>
              Note: Dangerous commands will be blocked regardless of your
              preference.
            </Text>
          </Box>
        )}
        {permissionOptions.map((option, index) => {
          const isSelected = index === selectedIndex;
          let shortcut = "";
          if (option.id === "approve") shortcut = "(tab)";
          else if (option.id === "approve_policy") shortcut = "(shift+tab)";
          else if (option.id === "deny_stop") shortcut = "(esc)";

          return (
            <Box key={option.id} marginTop={index === 0 ? 1 : 0}>
              <Text
                color={isSelected ? option.color : "white"}
                bold={isSelected}
              >
                {isSelected ? "> " : "  "}
                {option.name}
              </Text>
              <Text color="gray" dimColor>
                {" "}
                {shortcut}
              </Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
};
