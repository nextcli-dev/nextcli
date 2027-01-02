import { Box, Text } from "ink";
import React, { useEffect, useState } from "react";

import {
  getAllSlashCommands,
  type SlashCommand,
} from "../commands/commands.js";
import type { AssistantConfig } from "../services/types.js";

import { useTerminalSize } from "./hooks/useTerminalSize.js";

const MAX_DESCRIPTION_LENGTH = 80;

const truncateDescription = (description: string): string => {
  if (description.length <= MAX_DESCRIPTION_LENGTH) {
    return description;
  }
  return (
    Array.from(description).slice(0, MAX_DESCRIPTION_LENGTH).join("").trim() +
    "…"
  );
};

interface SlashCommandUIProps {
  assistant?: AssistantConfig;
  commands?: SlashCommand[];
  filter: string;
  selectedIndex: number;
}

const SlashCommandUI: React.FC<SlashCommandUIProps> = ({
  assistant,
  commands,
  filter,
  selectedIndex,
}) => {
  const [loadedCommands, setLoadedCommands] = useState<SlashCommand[]>(
    // Fallback - basic commands without assistant
    [
      { name: "help", description: "Show help message", category: "system" },
      {
        name: "clear",
        description: "Clear the chat history",
        category: "system",
      },
      { name: "exit", description: "Exit the chat", category: "system" },
    ],
  );

  useEffect(() => {
    if (commands) return;
    let stale = false;

    const loadCommands = async () => {
      if (assistant) {
        const fetched = await getAllSlashCommands(assistant);
        if (!stale) {
          setLoadedCommands(fetched);
        }
      }
    };

    void loadCommands();

    return () => {
      stale = true;
    };
  }, [commands, assistant?.prompts, assistant?.rules]);

  const allCommands = commands ?? loadedCommands;
  const { rows } = useTerminalSize();

  // Filter commands based on the current filter
  const filteredCommands = allCommands
    .filter((cmd) => cmd.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => {
      const aStartsWith = a.name.toLowerCase().startsWith(filter.toLowerCase());
      const bStartsWith = b.name.toLowerCase().startsWith(filter.toLowerCase());

      if (aStartsWith && !bStartsWith) return -1;
      if (!aStartsWith && bStartsWith) return 1;

      return a.name.localeCompare(b.name);
    });

  if (filteredCommands.length === 0) {
    return (
      <Box paddingX={1} marginX={1} marginBottom={1}>
        <Text color="gray">No matching commands found</Text>
      </Box>
    );
  }

  const count = commands ? Math.max(1, rows - 10) : filteredCommands.length;
  const start = Math.max(0, selectedIndex - count + 1);
  return (
    <Box paddingX={1} marginX={1} marginBottom={1} flexDirection="column">
      {filteredCommands.slice(start, start + count).map((command, index) => {
        const isSelected = start + index === selectedIndex;

        // Find the longest command name to vertically align command descriptions
        const maxCommandLength = Math.max(
          ...filteredCommands.map((cmd) => cmd.name.length),
        );
        const paddedCommandName = `/${command.name}`.padEnd(
          maxCommandLength + 1,
        );

        return (
          <Box key={command.name}>
            <Text color={isSelected ? "blue" : "white"} bold={isSelected}>
              {"  "}
              {paddedCommandName}
              <Text color={isSelected ? "blue" : "gray"}>
                {"    "}
                {truncateDescription(command.description)}
              </Text>
            </Text>
          </Box>
        );
      })}

      <Box marginTop={1}>
        <Text color="gray" dimColor>
          ↑/↓ to navigate, Enter to select, Tab to complete
        </Text>
      </Box>
    </Box>
  );
};

export { SlashCommandUI };
