import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { isLatestRunSettled } from "../../session-logic";

export function attentionReason(thread: EnvironmentThreadShell) {
  const status = resolveThreadListStatus(thread);
  if (status === "approval" || status === "input" || status === "request" || status === "limited") {
    return status;
  }
  // Reading a card clears its notification, but only resolving it closes the question.
  if (thread.openQuestionsAt) return "input";
  if (hasUnseenRunFailure(thread)) return "failed";
  if (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    isLatestRunSettled(thread.latestRun, thread.runtime)
  )
    return "plan";
  return null;
}

export function threadNeedsYou(thread: EnvironmentThreadShell) {
  return attentionReason(thread) !== null;
}
