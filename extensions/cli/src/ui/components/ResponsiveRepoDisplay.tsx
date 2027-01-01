import { Text } from "ink";
import React, { useMemo } from "react";

import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { getResponsiveRepoText } from "../hooks/useTUIChatHooks.js";

export const ResponsiveRepoDisplay: React.FC = () => {
  const { columns } = useTerminalSize();

  const repoText = useMemo(() => {
    // Calculate available width for repo display
    // Reserve space for margins, mode indicator, context percentage, and other UI elements
    const availableWidth = Math.floor(columns / 2);

    return getResponsiveRepoText(availableWidth);
  }, [columns]);

  // Don't render if no text to show
  if (!repoText) {
    return null;
  }

  return (
    <Text color="dim" wrap="truncate-start">
      {repoText}
    </Text>
  );
};
