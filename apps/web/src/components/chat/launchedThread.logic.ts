import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  ModelSelection,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

export interface LaunchedThreadCall {
  readonly itemId: TurnItemId;
  readonly targetThreadId: ThreadId | null;
  readonly title: string;
  readonly modelSelection?: ModelSelection | undefined;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
}

export interface LaunchedThreadLiveState {
  readonly status: OrchestrationV2TurnItem["status"];
  readonly isActive: boolean;
  readonly deleted: boolean;
  readonly title: string;
  readonly detail: string | null;
  readonly result: string | null;
  readonly progress: string | null;
  readonly timing: {
    readonly status: OrchestrationV2TurnItem["status"];
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  };
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly modelSelection?: ModelSelection | undefined;
}

function unwrapToolInput(rawInput: unknown): Record<PropertyKey, unknown> | undefined {
  if (!Predicate.isObject(rawInput)) return undefined;
  const args = rawInput.arguments;
  if (
    Predicate.isObject(args) &&
    (typeof rawInput.tool === "string" || typeof rawInput.tool_id === "string")
  ) {
    return args;
  }
  return rawInput;
}

/** Extracts a non-failed `t3_thread_launch` tool call for inline card and details-pane display. */
export function launchedThreadCallOf(item: OrchestrationV2TurnItem): LaunchedThreadCall | null {
  if (item.type !== "dynamic_tool") return null;
  if (resolveT3McpToolId(item.toolName) !== "t3_thread_launch") return null;
  if (item.status === "failed" || item.status === "cancelled" || item.status === "interrupted") {
    return null;
  }
  const output = compactDynamicToolOutput(item.output, item.toolName);
  if (output?.isError === true) return null;
  const targetThreadId = output?.threadId !== undefined ? ThreadId.make(output.threadId) : null;
  if (item.status === "completed" && targetThreadId === null) return null;

  const args = unwrapToolInput(item.input);
  const rawTitle = typeof args?.title === "string" ? args.title.trim() : "";
  const modelSelection =
    args?.modelSelection === undefined
      ? undefined
      : Option.getOrUndefined(decodeModelSelection(args.modelSelection));

  return {
    itemId: item.id,
    targetThreadId,
    title: rawTitle.length > 0 ? rawTitle : "New thread",
    ...(modelSelection === undefined ? {} : { modelSelection }),
    status: item.status,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
  };
}

export function isLaunchedThreadItem(item: OrchestrationV2TurnItem): boolean {
  return launchedThreadCallOf(item) !== null;
}

function isoOrNull(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function mapShellStatus(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): OrchestrationV2TurnItem["status"] {
  const raw = shell.activityRunStatus ?? shell.status;
  switch (raw) {
    case "preparing":
    case "starting":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "rolled_back":
      return "interrupted";
    case "idle":
    default:
      return "idle";
  }
}

function isActiveLaunchedThreadStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export type LaunchedThreadShellSnapshot = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "providerInstanceId"
  | "modelSelection"
  | "branch"
  | "worktreePath"
  | "status"
  | "activityRunStatus"
  | "activityRunStartedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "activeRunId"
  | "lastError"
  | "pendingRuntimeRequest"
  | "latestVisibleMessage"
  | "createdAt"
  | "deletedAt"
>;

/** Combines a `t3_thread_launch` tool call with the launched thread's live shell state. */
export function resolveLaunchedThreadLiveState(
  call: LaunchedThreadCall,
  shell: LaunchedThreadShellSnapshot | null | undefined,
  options?: {
    readonly deleted?: boolean | undefined;
    readonly fallbackTitle?: string | undefined;
  },
): LaunchedThreadLiveState {
  const deleted = Boolean(options?.deleted || shell?.deletedAt != null);
  const status: OrchestrationV2TurnItem["status"] = deleted
    ? "interrupted"
    : shell != null
      ? mapShellStatus(shell)
      : call.targetThreadId === null
        ? call.status
        : "idle";
  const isActive = !deleted && isActiveLaunchedThreadStatus(status);
  const title = shell?.title.trim() || options?.fallbackTitle?.trim() || call.title;

  const progress =
    !deleted && isActive && shell?.pendingRuntimeRequest != null ? "Waiting for input" : null;
  const result = deleted
    ? null
    : status === "failed"
      ? shell?.lastError?.trim() || null
      : shell?.latestVisibleMessage?.role === "assistant"
        ? shell.latestVisibleMessage.text.trim() || null
        : null;
  const detail = deleted
    ? "Thread deleted"
    : status === "failed"
      ? subagentCardDetail(result)
      : isActive
        ? progress
        : status === "completed"
          ? subagentCardDetail(result)
          : null;

  const timing = deleted
    ? { status, startedAt: null, completedAt: null }
    : shell != null
      ? shell.activityRunStatus != null
        ? {
            status,
            startedAt: isoOrNull(
              shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? call.startedAt,
            ),
            completedAt: null,
          }
        : shell.latestRunStartedAt != null
          ? {
              status,
              startedAt: isoOrNull(shell.latestRunStartedAt),
              completedAt: isoOrNull(shell.latestRunCompletedAt),
            }
          : { status, startedAt: null, completedAt: null }
      : call.targetThreadId === null
        ? {
            status,
            startedAt: isoOrNull(call.startedAt),
            completedAt: isoOrNull(call.completedAt),
          }
        : { status, startedAt: null, completedAt: null };

  const modelSelection = shell?.modelSelection ?? call.modelSelection;
  return {
    status,
    isActive,
    deleted,
    title,
    detail,
    result,
    progress,
    timing,
    providerInstanceId:
      shell?.modelSelection.instanceId ??
      shell?.providerInstanceId ??
      call.modelSelection?.instanceId ??
      null,
    model: shell?.modelSelection.model ?? call.modelSelection?.model ?? null,
    ...(modelSelection === undefined ? {} : { modelSelection }),
  };
}

export interface CompletedLaunchedThreadCall extends LaunchedThreadCall {
  readonly targetThreadId: ThreadId;
}

/**
 * Distinct completed `t3_thread_launch` calls in a thread's loaded timeline, newest first.
 * Replays or duplicate calls for the same thread keep the latest call.
 */
export function collectLaunchedThreadCalls(
  visibleTurnItems: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>,
): ReadonlyArray<CompletedLaunchedThreadCall> {
  const byThreadId = new Map<
    ThreadId,
    { readonly call: CompletedLaunchedThreadCall; readonly order: number }
  >();
  let order = 0;
  for (const row of visibleTurnItems) {
    const call = launchedThreadCallOf(row.item);
    if (call === null || call.targetThreadId === null) continue;
    byThreadId.set(call.targetThreadId, {
      call: { ...call, targetThreadId: call.targetThreadId },
      order,
    });
    order += 1;
  }
  return [...byThreadId.values()]
    .sort((left, right) => {
      const leftMs = DateTime.toEpochMillis(left.call.startedAt ?? left.call.updatedAt);
      const rightMs = DateTime.toEpochMillis(right.call.startedAt ?? right.call.updatedAt);
      return rightMs - leftMs || right.order - left.order;
    })
    .map((entry) => entry.call);
}

/** Splits resolved launched threads into active rows (shown first) and finished rows (collapsed). */
export function partitionLaunchedThreads<
  Entry extends { readonly live: Pick<LaunchedThreadLiveState, "isActive" | "status"> },
>(
  entries: ReadonlyArray<Entry>,
): {
  readonly active: ReadonlyArray<Entry>;
  readonly previous: ReadonlyArray<Entry>;
  readonly runningCount: number;
  readonly failedPreviousCount: number;
} {
  const active: Entry[] = [];
  const previous: Entry[] = [];
  let runningCount = 0;
  let failedPreviousCount = 0;
  for (const entry of entries) {
    if (entry.live.isActive) {
      active.push(entry);
      if (entry.live.status === "running") runningCount += 1;
    } else {
      previous.push(entry);
      if (entry.live.status === "failed") failedPreviousCount += 1;
    }
  }
  return { active, previous, runningCount, failedPreviousCount };
}
