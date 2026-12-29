import { EventEmitter } from "events";

import { ToolCallRequest } from "./types.js";

export interface PermissionRequestResult {
  approved: boolean;
  remember?: boolean; // For future implementation - remember this decision
  /** The turn was interrupted while the request waited, so nobody answered it */
  interrupted?: boolean;
}

export class ToolPermissionManager extends EventEmitter {
  private pendingRequests = new Map<
    string,
    {
      toolCall: ToolCallRequest;
      resolve: (result: PermissionRequestResult) => void;
      isAllowed?: () => Promise<boolean>;
    }
  >();

  private requestCounter = 0;

  /**
   * Request permission for a tool call. Returns a promise that resolves
   * when the user approves or rejects the request, or when `signal` aborts:
   * an interrupted turn takes its request back, so nothing waits on an
   * answer nobody will give. `isAllowed` checks the call against the rules
   * again, for approveAllowed.
   */
  async requestPermission(
    toolCall: ToolCallRequest,
    signal?: AbortSignal,
    isAllowed?: () => Promise<boolean>,
  ): Promise<PermissionRequestResult> {
    if (signal?.aborted) {
      return { approved: false, interrupted: true };
    }
    const requestId = `tool-request-${++this.requestCounter}`;

    return new Promise<PermissionRequestResult>((resolve) => {
      const onAbort = () => {
        if (this.pendingRequests.delete(requestId)) {
          resolve({ approved: false, interrupted: true });
          this.emit("permissionResponse", { requestId, approved: false });
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingRequests.set(requestId, {
        toolCall,
        resolve: (result) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
        isAllowed,
      });

      // Emit event for UI to handle
      this.emit("permissionRequested", {
        requestId,
        toolCall,
      });
    });
  }

  /**
   * Approve a pending permission request
   */
  approveRequest(requestId: string, remember = false): boolean {
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      // Also try to emit for the new event-based system
      this.emit("permissionResponse", { requestId, approved: true });
      return false;
    }

    this.pendingRequests.delete(requestId);
    request.resolve({ approved: true, remember });

    // Also emit for the new event-based system
    this.emit("permissionResponse", { requestId, approved: true });
    return true;
  }

  /**
   * Reject a pending permission request
   */
  rejectRequest(requestId: string): boolean {
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      // Also try to emit for the new event-based system
      this.emit("permissionResponse", { requestId, approved: false });
      return false;
    }

    this.pendingRequests.delete(requestId);
    request.resolve({ approved: false });

    // Also emit for the new event-based system
    this.emit("permissionResponse", { requestId, approved: false });
    return true;
  }

  /**
   * Approves the pending requests that no longer need a person, after a rule
   * was added. All at once, so a prompt showing the first of them doesn't
   * show the next in between.
   */
  async approveAllowed(): Promise<void> {
    const pending = [...this.pendingRequests];
    const allowed = await Promise.all(
      pending.map(([, request]) => request.isAllowed?.()),
    );
    pending.forEach(([requestId], index) => {
      // It may have been answered or taken back during the check
      if (allowed[index] && this.pendingRequests.has(requestId)) {
        this.approveRequest(requestId);
      }
    });
  }

  /**
   * Get details of a pending request
   */
  getPendingRequest(requestId: string) {
    return this.pendingRequests.get(requestId);
  }

  /**
   * Get all pending request IDs
   */
  getPendingRequestIds(): string[] {
    return Array.from(this.pendingRequests.keys());
  }
}

// Global instance
export const toolPermissionManager = new ToolPermissionManager();
