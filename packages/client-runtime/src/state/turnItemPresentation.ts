import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/**
 * Antigravity can report one failure as both a chat warning and a native error.
 * Keep the HTTP status on the card and leave the stored transcript intact.
 */
export function antigravityFailureForReply(
  reply: OrchestrationV2ProjectedTurnItem,
  next: OrchestrationV2ProjectedTurnItem | undefined,
): OrchestrationV2ProjectedTurnItem | undefined {
  if (next?.item.type !== "error" || next.item.status !== "failed") return;
  const { item } = reply;
  const { failure } = next.item;
  if (
    item.type !== "assistant_message" ||
    item.nativeItemRef?.driver !== "antigravity" ||
    item.status !== "completed" ||
    item.streaming ||
    item.delivery === "async" ||
    item.textOmitted ||
    item.attachments?.length ||
    item.providerTurnId === null ||
    item.providerThreadId !== next.item.providerThreadId ||
    item.providerTurnId !== next.item.providerTurnId ||
    item.runId == null ||
    item.runId !== next.item.runId ||
    item.parentItemId !== next.item.parentItemId ||
    reply.sourceThreadId !== next.sourceThreadId ||
    failure.class !== "provider_error"
  ) {
    return;
  }

  const warning = /^⚠\uFE0F? (([A-Z_]+) \(code [45]\d{2}\): (.+))$/su.exec(item.text.trim());
  if (!warning) return;
  const [, diagnostic, code, message] = warning;
  if (!diagnostic || code !== failure.code || message !== failure.message) return;
  return {
    ...next,
    item: { ...next.item, failure: { ...failure, message: diagnostic } },
  };
}

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
