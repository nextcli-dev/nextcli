import type { Request, Response } from "express";

import { toolPermissionManager } from "../permissions/permissionManager.js";
import { rememberToolApproval } from "../permissions/policyWriter.js";
import { services } from "../services/index.js";
import { logger } from "../util/logger.js";

import type { PendingPermission, ServerState } from "./serve.helpers.js";

async function remember(call: PendingPermission): Promise<boolean> {
  try {
    const rules = await rememberToolApproval(
      call.toolName,
      call.toolArgs,
      services.toolPermissions.getPermissions(),
    );
    if (!rules) return false;
    await services.toolPermissions.reloadPermissions();
    await toolPermissionManager.approveAllowed();
    return true;
  } catch (error) {
    logger.debug("Approved once but could not save or reload the rule", error);
    return false;
  }
}

export function permissionHandler(state: ServerState, pause: () => void) {
  // The policy writer reads and replaces one file. Concurrent answers must
  // not read the same starting file and lose each other's rules.
  let saving = Promise.resolve(false);
  return async (req: Request, res: Response) => {
    state.lastActivity = Date.now();
    const {
      requestId,
      approved,
      remember: save = false,
      stopStream = false,
    } = req.body ?? {};
    if (
      typeof requestId !== "string" ||
      typeof approved !== "boolean" ||
      typeof save !== "boolean" ||
      typeof stopStream !== "boolean" ||
      (save && !approved) ||
      (stopStream && approved)
    ) {
      return res.status(400).json({ error: "Invalid permission response" });
    }
    const call = state.pendingPermissions.find(
      (p) => p.requestId === requestId,
    );
    if (!call) {
      return res.status(400).json({
        error: state.pendingPermissions.length
          ? "Invalid request ID"
          : "No pending permission request",
      });
    }

    // Resolve exactly once before any asynchronous work. Never derive rules
    // from a tool name or arguments supplied by the HTTP client.
    const answered = approved
      ? toolPermissionManager.approveRequest(requestId)
      : toolPermissionManager.rejectRequest(requestId);
    if (!answered) return res.status(400).json({ error: "Invalid request ID" });
    if (stopStream && !call.subagent?.background) pause();
    if (save) {
      saving = saving.then(() => remember(call));
      return res.json({ success: true, approved, remembered: await saving });
    }
    return res.json({ success: true, approved });
  };
}
