import { useEffect, useState } from "react";

import {
  backgroundSubagents,
  type BackgroundSubagentView,
  onSubagentsChanged,
} from "../../subagent/background.js";

/** The background subagents, as they start, work and end */
export function useBackgroundSubagents(): BackgroundSubagentView[] {
  const [subagents, setSubagents] = useState(backgroundSubagents);
  useEffect(() => {
    const update = () => setSubagents(backgroundSubagents());
    // One may have changed since the first render
    update();
    return onSubagentsChanged(update);
  }, []);
  return subagents;
}
