import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import {
  collectLaunchedThreadCalls,
  isLaunchedThreadItem,
  launchedThreadCallOf,
  partitionLaunchedThreads,
  resolveLaunchedThreadLiveState,
  type LaunchedThreadShellSnapshot,
} from "./launchedThread.logic";

const THREAD_ID = ThreadId.make("inbox-thread");
const PROJECT_ID = ProjectId.make("project-1");
const RUN_ID = RunId.make("run-1");
const NODE_ID = NodeId.make("node-1");
const PROVIDER_ID = ProviderInstanceId.make("claude-default");

function utc(iso: string): DateTime.Utc {
  return DateTime.makeUnsafe(iso);
}

function makeLaunchItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  const now = utc("2026-12-06T00:00:00.000Z");
  return {
    id: TurnItemId.make("item-launch-1"),
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_thread_launch",
    title: "Launch a project thread",
    input: {
      title: "Fix login timeout",
      message: "Investigate the timeout on OAuth callback.",
      modelSelection: { instanceId: PROVIDER_ID, model: "claude-sonnet-4-5" },
    },
    output: { threadId: "launched-thread-1" },
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeShell(
  overrides: Partial<LaunchedThreadShellSnapshot> = {},
): LaunchedThreadShellSnapshot {
  const createdAt = utc("2026-12-06T00:00:00.000Z");
  return {
    id: ThreadId.make("launched-thread-1"),
    projectId: PROJECT_ID,
    title: "Fix login timeout",
    providerInstanceId: PROVIDER_ID,
    modelSelection: { instanceId: PROVIDER_ID, model: "claude-sonnet-4-5" },
    branch: "t3/fix-login-timeout",
    worktreePath: "/work/repo/.t3/worktrees/fix-login-timeout",
    status: "running",
    activityRunStatus: "running",
    activityRunStartedAt: createdAt,
    latestRunStartedAt: createdAt,
    latestRunCompletedAt: null,
    activeRunId: RunId.make("child-run-1"),
    lastError: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    createdAt,
    deletedAt: null,
    ...overrides,
  };
}

describe("launchedThreadCallOf", () => {
  it("recognizes t3_thread_launch across provider tool naming formats", () => {
    for (const toolName of [
      "mcp__t3-code__t3_thread_launch",
      "t3-code.t3_thread_launch",
      "t3_thread_launch",
      "t3-code_t3_thread_launch",
    ]) {
      const call = launchedThreadCallOf(makeLaunchItem({ toolName }));
      expect(call).not.toBeNull();
      expect(call?.targetThreadId).toBe(ThreadId.make("launched-thread-1"));
      expect(call?.title).toBe("Fix login timeout");
      expect(call?.modelSelection?.model).toBe("claude-sonnet-4-5");
    }
  });

  it("unwraps nested arguments from ACP wrappers", () => {
    const call = launchedThreadCallOf(
      makeLaunchItem({
        toolName: "t3-code.t3_thread_launch",
        input: {
          server: "t3-code",
          tool: "t3_thread_launch",
          arguments: { title: "Audit migrations" },
        },
      }),
    );
    expect(call?.title).toBe("Audit migrations");
  });

  it("supports in-flight launches before output.threadId arrives", () => {
    const call = launchedThreadCallOf(
      makeLaunchItem({
        status: "running",
        output: undefined,
        completedAt: null,
      }),
    );
    expect(call).not.toBeNull();
    expect(call?.targetThreadId).toBeNull();
    expect(call?.status).toBe("running");
  });

  it("leaves failed, errored, cancelled, non-launch, and id-less completed calls as tool rows", () => {
    expect(launchedThreadCallOf(makeLaunchItem({ status: "failed" }))).toBeNull();
    expect(launchedThreadCallOf(makeLaunchItem({ status: "cancelled" }))).toBeNull();
    expect(launchedThreadCallOf(makeLaunchItem({ output: { isError: true } }))).toBeNull();
    expect(launchedThreadCallOf(makeLaunchItem({ output: {} }))).toBeNull();
    expect(
      launchedThreadCallOf(makeLaunchItem({ toolName: "mcp__t3-code__t3_thread_send" })),
    ).toBeNull();
  });
});

describe("resolveLaunchedThreadLiveState", () => {
  it("projects active running thread state from the live shell", () => {
    const call = launchedThreadCallOf(makeLaunchItem())!;
    const live = resolveLaunchedThreadLiveState(call, makeShell({ title: "Updated live title" }));
    expect(live.status).toBe("running");
    expect(live.isActive).toBe(true);
    expect(live.title).toBe("Updated live title");
    expect(live.detail).toBeNull();
    expect(live.timing.startedAt).toBe("2026-12-06T00:00:00.000Z");
    expect(live.timing.completedAt).toBeNull();
  });

  it("shows assistant summary when completed and error text when failed", () => {
    const call = launchedThreadCallOf(makeLaunchItem())!;
    const completed = resolveLaunchedThreadLiveState(
      call,
      makeShell({
        status: "completed",
        activityRunStatus: null,
        activeRunId: null,
        latestRunCompletedAt: utc("2026-12-06T00:02:00.000Z"),
        latestVisibleMessage: {
          id: MessageId.make("msg-1"),
          role: "assistant",
          text: "Fixed the OAuth timeout and opened PR #42.",
          updatedAt: utc("2026-12-06T00:02:00.000Z"),
        },
      }),
    );
    expect(completed.status).toBe("completed");
    expect(completed.isActive).toBe(false);
    expect(completed.detail).toBe("Fixed the OAuth timeout and opened PR #42.");
    expect(completed.timing.completedAt).toBe("2026-12-06T00:02:00.000Z");

    const failed = resolveLaunchedThreadLiveState(
      call,
      makeShell({
        status: "failed",
        activityRunStatus: null,
        activeRunId: null,
        lastError: "Provider disconnected",
      }),
    );
    expect(failed.status).toBe("failed");
    expect(failed.isActive).toBe(false);
    expect(failed.detail).toBe("Provider disconnected");
  });

  it("marks deleted threads cleanly", () => {
    const call = launchedThreadCallOf(makeLaunchItem())!;
    const deleted = resolveLaunchedThreadLiveState(
      call,
      makeShell({ deletedAt: utc("2026-12-06T00:05:00.000Z") }),
    );
    expect(deleted.deleted).toBe(true);
    expect(deleted.isActive).toBe(false);
    expect(deleted.detail).toBe("Thread deleted");
  });
});

describe("collectLaunchedThreadCalls and partitionLaunchedThreads", () => {
  it("deduplicates by targetThreadId and orders newest first", () => {
    const older = makeLaunchItem({
      id: TurnItemId.make("item-1"),
      ordinal: 1,
      output: { threadId: "t-old" },
      input: { title: "Older" },
      startedAt: utc("2026-12-06T00:00:00.000Z"),
      updatedAt: utc("2026-12-06T00:00:00.000Z"),
    });
    const newer = makeLaunchItem({
      id: TurnItemId.make("item-2"),
      ordinal: 2,
      output: { threadId: "t-new" },
      input: { title: "Newer" },
      startedAt: utc("2026-12-06T00:01:00.000Z"),
      updatedAt: utc("2026-12-06T00:01:00.000Z"),
    });
    const retryOlder = makeLaunchItem({
      id: TurnItemId.make("item-3"),
      ordinal: 3,
      output: { threadId: "t-old" },
      input: { title: "Older retried" },
      startedAt: utc("2026-12-06T00:02:00.000Z"),
      updatedAt: utc("2026-12-06T00:02:00.000Z"),
    });
    const collected = collectLaunchedThreadCalls([
      { item: older },
      { item: newer },
      { item: retryOlder },
    ]);
    expect(collected.map((entry) => [entry.targetThreadId, entry.title])).toEqual([
      [ThreadId.make("t-old"), "Older retried"],
      [ThreadId.make("t-new"), "Newer"],
    ]);

    const partitioned = partitionLaunchedThreads([
      {
        id: "active-1",
        live: { isActive: true, status: "running" as const },
      },
      {
        id: "done-1",
        live: { isActive: false, status: "completed" as const },
      },
      {
        id: "failed-1",
        live: { isActive: false, status: "failed" as const },
      },
    ]);
    expect(partitioned.active.map((entry) => entry.id)).toEqual(["active-1"]);
    expect(partitioned.previous.map((entry) => entry.id)).toEqual(["done-1", "failed-1"]);
    expect(partitioned.runningCount).toBe(1);
    expect(partitioned.failedPreviousCount).toBe(1);
  });
});

describe("timeline integration", () => {
  it("keeps launched thread cards visible outside folded turns and groups consecutive launches", () => {
    const t0 = utc("2026-12-06T00:00:00.000Z");
    const t1 = utc("2026-12-06T00:00:01.000Z");
    const t2 = utc("2026-12-06T00:00:02.000Z");
    const t3 = utc("2026-12-06T00:00:03.000Z");
    const launch1 = makeLaunchItem({
      id: TurnItemId.make("launch-1"),
      ordinal: 2,
      output: { threadId: "child-1" },
      input: { title: "Thread One" },
      startedAt: t1,
      completedAt: t1,
      updatedAt: t1,
    });
    const launch2 = makeLaunchItem({
      id: TurnItemId.make("launch-2"),
      ordinal: 3,
      output: { threadId: "child-2" },
      input: { title: "Thread Two" },
      startedAt: t2,
      completedAt: t2,
      updatedAt: t2,
    });
    const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: TurnItemId.make("user-1"),
        item: {
          id: TurnItemId.make("user-1"),
          threadId: THREAD_ID,
          runId: RUN_ID,
          nodeId: NODE_ID,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "user_message",
          title: null,
          messageId: MessageId.make("u1"),
          text: "Launch two threads",
          attachments: [],
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
          status: "completed",
          startedAt: t0,
          completedAt: t0,
          updatedAt: t0,
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: launch1.id,
        item: launch1,
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: launch2.id,
        item: launch2,
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: TurnItemId.make("assistant-1"),
        item: {
          id: TurnItemId.make("assistant-1"),
          threadId: THREAD_ID,
          runId: RUN_ID,
          nodeId: NODE_ID,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          type: "assistant_message",
          title: null,
          messageId: MessageId.make("a1"),
          text: "Started both threads.",
          streaming: false,
          status: "completed",
          startedAt: t3,
          completedAt: t3,
          updatedAt: t3,
        },
      },
    ];

    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
    });

    const launchEvents = entries.filter(
      (entry) => entry.kind === "event" && isLaunchedThreadItem(entry.projectedItem.item),
    );
    expect(launchEvents).toHaveLength(2);

    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      turnDiffSummaries: [],
      isWorking: false,
      latestRun: {
        runId: RUN_ID,
        status: "completed",
        startedAt: "2026-12-06T00:00:00.000Z",
        completedAt: "2026-12-06T00:00:03.000Z",
      },
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      supportsConversationRollback: false,
      toolCallVisibility: "hideAll",
    });

    const groupedEvent = rows.find(
      (row) => row.kind === "event" && isLaunchedThreadItem(row.projectedItem.item),
    );
    expect(groupedEvent?.kind).toBe("event");
    if (groupedEvent?.kind === "event") {
      expect(groupedEvent.subagents).toHaveLength(2);
    }
  });
});
