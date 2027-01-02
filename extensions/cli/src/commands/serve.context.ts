import type { ModelConfig } from "@nextcli/config-yaml";

import { nextRequestPrefix } from "../context/snapshot.js";
import { contextUsage, type ContextUsage } from "../context/usage.js";
import { services } from "../services/index.js";
import { logger } from "../util/logger.js";

/** Polling must neither rebuild the prompt on every read nor delay a permission prompt. */
export function serveContext() {
  let previous: readonly unknown[] = [];
  let usage: ContextUsage | null = null;
  return (model: ModelConfig): ContextUsage | null => {
    const history = services.chatHistory.getState();
    const { currentMode, permissions } = services.toolPermissions.getState();
    const key = [
      history,
      model,
      currentMode,
      permissions,
      services.quiz.canAskQuestions(),
      services.mcp.getState().tools,
    ];
    if (key.every((value, i) => value === previous[i])) {
      return usage;
    }

    previous = key;
    usage = null;
    // Serve skips onboarding but uses the attended tool list, just like its turn.
    void nextRequestPrefix(model, services.toolPermissions.isHeadless())
      .then((prefix) => {
        if (previous === key) {
          usage = contextUsage(model, history.history, prefix);
        }
      })
      .catch((error) => {
        logger.debug("Could not estimate serve context", error);
      });
    return usage;
  };
}
