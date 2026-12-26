import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { isInboxClientThread } from "./state/inboxAgent.logic";

/** Snapshots the thread after `threadRef` in the list; the returned function navigates there. */
type PlanAdvanceToNextThread = (threadRef: ScopedThreadRef) => () => void;

let registeredPlanner: PlanAdvanceToNextThread | null = null;

export function registerAdvanceToNextThread(planner: PlanAdvanceToNextThread): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

export function planAdvanceToNextThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "source">,
  openNewThread: () => void,
): (() => void) | null {
  // The project Inbox has its own row outside the list, so it can never be the last thread.
  if (isInboxClientThread(thread)) return null;
  return registeredPlanner?.(scopeThreadRef(thread.environmentId, thread.id)) ?? openNewThread;
}
