import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { withInboxAgentExchangeRows, type InboxAgentExchangeRow } from "./inboxAgentTurns.logic";

const THREAD_INBOX = ThreadId.make("inbox-1");
const THREAD_SENDER = ThreadId.make("thread-sender");
const THREAD_TARGET = ThreadId.make("thread-target");
const THREAD_KEY = "env-1:inbox-1";

let seq = 0;
const utc = (iso: string) => DateTime.makeUnsafe(iso);

function projected(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: THREAD_INBOX,
    sourceItemId: item.id,
    item,
  };
}

function makeMessage(overrides: Partial<ChatMessage>): ChatMessage {
  seq += 1;
  const createdAt = `2026-11-18T10:00:0${seq % 9}.000Z`;
  return {
    id: MessageId.make(`msg-${seq}`),
    role: "user",
    text: "Agent update",
    createdAt,
    updatedAt: createdAt,
    runId: null,
    streaming: false,
    ...overrides,
  };
}

function messageEntry(
  message: ChatMessage,
  item?: OrchestrationV2TurnItem,
): Extract<TimelineEntry, { kind: "message" }> {
  return {
    id: message.id,
    kind: "message",
    createdAt: message.createdAt,
    message,
    ...(item ? { projectedItem: projected(item) } : {}),
  };
}

function messageRow(
  message: ChatMessage,
  item?: OrchestrationV2TurnItem,
): Extract<MessagesTimelineRow, { kind: "message" }> {
  return {
    kind: "message",
    id: message.id,
    createdAt: message.createdAt,
    message,
    ...(item ? { projectedItem: projected(item) } : {}),
    showAssistantMeta: message.role === "assistant",
    showAssistantCopyButton: message.role === "assistant",
    assistantCopyStreaming: false,
  };
}

function sendToolEntry(
  runId: RunId,
  targetThreadId: ThreadId,
): Extract<TimelineEntry, { kind: "work" }> {
  seq += 1;
  const at = utc(`2026-11-18T10:00:3${seq % 9}.000Z`);
  const item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
    id: TurnItemId.make(`item-send-${seq}`),
    threadId: THREAD_INBOX,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: seq,
    type: "dynamic_tool",
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    toolName: "t3_thread_send",
    title: "Send message",
    input: { threadId: targetThreadId, message: "Syncing update." },
    output: { threadId: targetThreadId },
  };
  const work: WorkLogEntry = {
    id: item.id,
    createdAt: DateTime.formatIso(at),
    label: "Sent to a T3 thread",
    tone: "tool",
    runId,
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    structuredPayload: item,
    projectedItem: projected(item),
  };
  return {
    id: work.id,
    kind: "work",
    createdAt: work.createdAt,
    entry: work,
  };
}

describe("withInboxAgentExchangeRows", () => {
  it("leaves non-Inbox threads untouched", () => {
    const userMsg = makeMessage({
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
    });
    const replyMsg = makeMessage({ role: "assistant", text: "Done." });
    const rows: MessagesTimelineRow[] = [messageRow(userMsg), messageRow(replyMsg)];
    const entries: TimelineEntry[] = [messageEntry(userMsg), messageEntry(replyMsg)];

    expect(
      withInboxAgentExchangeRows(rows, {
        isInboxThread: false,
        threadKey: THREAD_KEY,
        timelineEntries: entries,
        latestRun: null,
        runningRunId: null,
        isWorking: false,
        expandedIds: new Set(),
      }),
    ).toBe(rows);
  });

  it("collapses consecutive quiet agent turns with sends into one simple box and preserves user turns and escalations", () => {
    const runUser = RunId.make("run-user");
    const runAgent1 = RunId.make("run-agent-1");
    const runAgent2 = RunId.make("run-agent-2");
    const runQuestion = RunId.make("run-question");
    const runSentToUser = RunId.make("run-send-to-user");

    const userMsg = makeMessage({
      id: MessageId.make("u-1"),
      runId: runUser,
      createdBy: "user",
      creationSource: "web",
      text: "Status?",
    });
    const userReply = makeMessage({
      id: MessageId.make("a-1"),
      role: "assistant",
      runId: runUser,
      text: "All green.",
    });

    const agent1 = makeMessage({
      id: MessageId.make("u-agent-1"),
      runId: runAgent1,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
      text: "Relay this to target.",
    });
    const agent1Send = sendToolEntry(runAgent1, THREAD_TARGET);
    const agent1Reply = makeMessage({
      id: MessageId.make("a-agent-1"),
      role: "assistant",
      runId: runAgent1,
      text: "Forwarded to Target.",
    });

    const agent2 = makeMessage({
      id: MessageId.make("u-agent-2"),
      runId: runAgent2,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
      text: "FYI no reply needed.",
    });
    const agent2Reply = makeMessage({
      id: MessageId.make("a-agent-2"),
      role: "assistant",
      runId: runAgent2,
      text: "No reply needed.",
    });

    const agentQ = makeMessage({
      id: MessageId.make("u-agent-q"),
      runId: runQuestion,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
      text: "Need a decision.",
    });
    const agentQReply = makeMessage({
      id: MessageId.make("a-agent-q"),
      role: "assistant",
      runId: runQuestion,
      text: "> **Q1 · Approve release?**\n>\n> - Yes\n> - No",
    });

    const agentEsc = makeMessage({
      id: MessageId.make("u-agent-esc"),
      runId: runSentToUser,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
      text: "Blocked on secret.",
    });
    const agentEscReply = makeMessage({
      id: MessageId.make("a-agent-esc"),
      role: "assistant",
      runId: runSentToUser,
      text: "Flagged.",
    });

    const timelineEntries: TimelineEntry[] = [
      messageEntry(userMsg),
      messageEntry(userReply),
      messageEntry(agent1),
      agent1Send,
      messageEntry(agent1Reply),
      messageEntry(agent2),
      messageEntry(agent2Reply),
      messageEntry(agentQ),
      messageEntry(agentQReply),
      messageEntry(agentEsc),
      {
        id: "sent-message:1",
        kind: "sent-message",
        createdAt: "2026-11-18T10:05:00.000Z",
        runId: runSentToUser,
        text: "Blocked on secret.",
      },
      messageEntry(agentEscReply),
    ];

    const rows: MessagesTimelineRow[] = [
      messageRow(userMsg),
      messageRow(userReply),
      messageRow(agent1),
      {
        kind: "turn-fold",
        id: `turn-fold:${runAgent1}`,
        createdAt: agent1Send.createdAt,
        runId: runAgent1,
        label: "Sent to a T3 thread",
        expanded: false,
      },
      messageRow(agent1Reply),
      messageRow(agent2),
      messageRow(agent2Reply),
      messageRow(agentQ),
      messageRow(agentQReply),
      messageRow(agentEsc),
      {
        kind: "sent-message",
        id: "sent-message:1",
        createdAt: "2026-11-18T10:05:00.000Z",
        text: "Blocked on secret.",
      },
      messageRow(agentEscReply),
    ];

    const collapsed = withInboxAgentExchangeRows(rows, {
      isInboxThread: true,
      threadKey: THREAD_KEY,
      timelineEntries,
      latestRun: null,
      runningRunId: null,
      isWorking: false,
      expandedIds: new Set(),
    });

    const exchanges = collapsed.filter(
      (row): row is InboxAgentExchangeRow => row.kind === "inbox-agent-exchange",
    );
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]!.id).toBe("inbox-agent-exchange:u-agent-1");
    expect(exchanges[0]!.expanded).toBe(false);
    expect(exchanges[0]!.summary.turnCount).toBe(2);
    expect(exchanges[0]!.summary.actions).toEqual([
      { kind: "send", targetThreadId: THREAD_TARGET },
    ]);

    // User turn, question turn, and send_to_user turn all stay visible.
    expect(collapsed.map((row) => row.id)).toEqual([
      "u-1",
      "a-1",
      "inbox-agent-exchange:u-agent-1",
      "u-agent-q",
      "a-agent-q",
      "u-agent-esc",
      "sent-message:1",
      "a-agent-esc",
    ]);

    // Expanding reveals the original rows immediately after the header.
    const expanded = withInboxAgentExchangeRows(rows, {
      isInboxThread: true,
      threadKey: THREAD_KEY,
      timelineEntries,
      latestRun: null,
      runningRunId: null,
      isWorking: false,
      expandedIds: new Set(["inbox-agent-exchange:u-agent-1"]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "u-1",
      "a-1",
      "inbox-agent-exchange:u-agent-1",
      "u-agent-1",
      `turn-fold:${runAgent1}`,
      "a-agent-1",
      "u-agent-2",
      "a-agent-2",
      "u-agent-q",
      "a-agent-q",
      "u-agent-esc",
      "sent-message:1",
      "a-agent-esc",
    ]);

    // Find match or citation auto-expands the box.
    const revealed = withInboxAgentExchangeRows(rows, {
      isInboxThread: true,
      threadKey: THREAD_KEY,
      timelineEntries,
      latestRun: null,
      runningRunId: null,
      isWorking: false,
      expandedIds: new Set(),
      activeFindEntryId: "a-agent-2",
    });
    expect(revealed.some((row) => row.id === "a-agent-2")).toBe(true);
    expect(revealed.find((row) => row.kind === "inbox-agent-exchange")).toMatchObject({
      expanded: true,
    });

    // Reference stability when nothing changed.
    const previous = new Map<string, InboxAgentExchangeRow>([[exchanges[0]!.id, exchanges[0]!]]);
    const repeated = withInboxAgentExchangeRows(rows, {
      isInboxThread: true,
      threadKey: THREAD_KEY,
      timelineEntries,
      latestRun: null,
      runningRunId: null,
      isWorking: false,
      expandedIds: new Set(),
      previous,
    });
    expect(repeated.find((row) => row.kind === "inbox-agent-exchange")).toBe(exchanges[0]);
  });

  it("keeps Linear teammate turns, app wakes, and active/working turns open", () => {
    const runLinear = RunId.make("run-linear");
    const runWake = RunId.make("run-wake");
    const runActive = RunId.make("run-active");

    const linearMsg = makeMessage({
      id: MessageId.make("u-linear"),
      runId: runLinear,
      createdBy: "agent",
      creationSource: "mcp",
      linkedSender: {
        environmentId: EnvironmentId.make("linear"),
        threadId: ThreadId.make("comment-1"),
        title: "Teammate",
      },
    });
    const linearReply = makeMessage({
      id: MessageId.make("a-linear"),
      role: "assistant",
      runId: runLinear,
      text: "Forwarded to Auth.",
    });

    const wakeMsg = makeMessage({
      id: MessageId.make("u-wake"),
      runId: runWake,
      createdBy: "agent",
      creationSource: "server",
      text: "[Inbox update] Finished...",
    });
    const wakeReply = makeMessage({
      id: MessageId.make("a-wake"),
      role: "assistant",
      runId: runWake,
      text: "Finished summary.",
    });

    const activeAgent = makeMessage({
      id: MessageId.make("u-active"),
      runId: runActive,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: THREAD_SENDER,
    });
    const activeReply = makeMessage({
      id: MessageId.make("a-active"),
      role: "assistant",
      runId: runActive,
      text: "Working on it...",
    });

    const rows: MessagesTimelineRow[] = [
      messageRow(linearMsg),
      messageRow(linearReply),
      messageRow(wakeMsg),
      messageRow(wakeReply),
      messageRow(activeAgent),
      messageRow(activeReply),
    ];
    const timelineEntries: TimelineEntry[] = [
      messageEntry(linearMsg),
      messageEntry(linearReply),
      messageEntry(wakeMsg),
      messageEntry(wakeReply),
      messageEntry(activeAgent),
      messageEntry(activeReply),
    ];

    const result = withInboxAgentExchangeRows(rows, {
      isInboxThread: true,
      threadKey: THREAD_KEY,
      timelineEntries,
      latestRun: {
        runId: runActive,
        status: "running",
        startedAt: "2026-11-18T10:00:00.000Z",
        completedAt: null,
      },
      runningRunId: runActive,
      isWorking: true,
      expandedIds: new Set(),
    });
    expect(result).toBe(rows);
  });
});
