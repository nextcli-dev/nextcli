import { Text } from "ink";
import React from "react";

import { useServices } from "src/hooks/useService.js";
import { ToolPermissionServiceState } from "src/services/ToolPermissionService.js";
import { SERVICE_NAMES } from "src/services/types.js";

import type { PermissionMode } from "../../permissions/types.js";

interface ModeIndicatorProps {
  mode?: PermissionMode;
}

const getModeDisplay = (mode: PermissionMode) => {
  switch (mode) {
    case "plan":
      return { text: "⏸ plan", color: "blue" };
    case "auto":
      return { text: "⏵⏵ auto", color: "green" };
    default:
      return { text: mode, color: "dim" };
  }
};

export const ModeBadge: React.FC<{ mode: PermissionMode }> = ({ mode }) => {
  // Don't show indicator for normal mode to keep it clean
  if (mode === "normal") {
    return null;
  }

  const { text, color } = getModeDisplay(mode);

  return (
    <Text color={color} dimColor={false}>
      [{text}]
    </Text>
  );
};

const ModeIndicator: React.FC<ModeIndicatorProps> = ({ mode }) => {
  const { services } = useServices<{
    toolPermissions: ToolPermissionServiceState;
  }>([SERVICE_NAMES.TOOL_PERMISSIONS]);
  const currentMode = mode ?? services.toolPermissions?.currentMode ?? "normal";

  return <ModeBadge mode={currentMode} />;
};

export { ModeIndicator };
