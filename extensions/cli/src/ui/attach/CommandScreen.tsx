import { Box, Text, useInput } from "ink";
import React, { useState } from "react";

import type { CommandMenu } from "../../attach/commands.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { Selector } from "../Selector.js";

export type CommandScreenState =
  | { report: string }
  | { command: string; menu: CommandMenu };

export function CommandScreen({
  screen,
  onClose,
  onSelect,
}: {
  screen: CommandScreenState;
  onClose: () => void;
  onSelect: (command: string, value: string) => void;
}) {
  const { rows } = useTerminalSize();
  // The line a report starts at, or the highlighted choice of a menu
  const [index, setIndex] = useState(() =>
    "menu" in screen
      ? Math.max(
          0,
          screen.menu.choices.findIndex((choice) => choice.selected),
        )
      : 0,
  );
  const lines = "report" in screen ? screen.report.split("\n") : [];
  const page = Math.max(1, rows - 8);
  useInput(
    (input, key) => {
      if (key.escape || (key.ctrl && input === "c") || key.return) onClose();
      if (key.upArrow || key.pageUp)
        setIndex((i) => Math.max(0, i - (key.pageUp ? page : 1)));
      if (key.downArrow || key.pageDown)
        setIndex((i) =>
          Math.min(lines.length - 1, i + (key.pageDown ? page : 1)),
        );
    },
    { isActive: "report" in screen },
  );

  if ("report" in screen) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Box maxHeight={page} overflow="hidden">
          <Text>{lines.slice(index, index + page).join("\n")}</Text>
        </Box>
        <Text dimColor>↑/↓ to scroll · Esc to close</Text>
      </Box>
    );
  }

  const { menu, command } = screen;
  return (
    <Selector
      title={menu.title}
      options={menu.choices.map(({ label, description, value }) => ({
        id: value,
        name: label,
        displaySuffix: description ? ` — ${description}` : "",
      }))}
      currentId={menu.choices.find((choice) => choice.selected)?.value}
      selectedIndex={index}
      maxVisible={Math.max(1, Math.floor(page / 2))}
      loading={false}
      error={menu.choices.length ? null : "No choices available"}
      onCancel={onClose}
      onNavigate={setIndex}
      onSelect={({ id }) => onSelect(command, id)}
    />
  );
}
