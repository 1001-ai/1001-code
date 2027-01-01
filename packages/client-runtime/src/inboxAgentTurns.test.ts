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

import {
  classifyInboxTurnItem,
  collapseInboxAgentThreadFeed,
  formatInboxAgentExchangeLabel,
  isInternalAgentUserMessage,
  type InboxAgentExchangeSummary,
} from "./inboxAgentTurns.ts";
import { buildThreadFeed, type ThreadFeedEntry } from "./work-log/threadFeed.ts";

const THREAD_INBOX = ThreadId.make("inbox-1");
const THREAD_SENDER = ThreadId.make("thread-sender");
const THREAD_TARGET = ThreadId.make("thread-target");
const THREAD_OTHER = ThreadId.make("thread-other");
const ENV_REMOTE = EnvironmentId.make("env-remote");

let seq = 0;
function projected(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: THREAD_INBOX,
    sourceItemId: item.id,
    item,
  };
}

function utc(iso: string) {
  return DateTime.makeUnsafe(iso);
}

function userItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "user_message" }>> = {},
): OrchestrationV2TurnItem {
  seq += 1;
  const at = utc(`2026-11-18T10:00:0${seq % 9}.000Z`);
  return {
    id: TurnItemId.make(`item-user-${seq}`),
    threadId: THREAD_INBOX,
    runId: RunId.make(`run-${seq}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: seq,
    type: "user_message",
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    title: null,
    messageId: MessageId.make(`msg-user-${seq}`),
    text: "Please check build status.",
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: THREAD_SENDER,
    ...overrides,
  };
}

function assistantItem(
  runId: RunId,
  text: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>> = {},
): OrchestrationV2TurnItem {
  seq += 1;
  const at = utc(`2026-11-18T10:01:0${seq % 9}.000Z`);
  return {
    id: TurnItemId.make(`item-assistant-${seq}`),
    threadId: THREAD_INBOX,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: seq,
    type: "assistant_message",
    status: "completed",
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    title: null,
    messageId: MessageId.make(`msg-assistant-${seq}`),
    text,
    streaming: false,
    ...overrides,
  };
}

function toolItem(
  runId: RunId,
  toolName: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
): OrchestrationV2TurnItem {
  seq += 1;
  const at = utc(`2026-11-18T10:00:3${seq % 9}.000Z`);
  return {
    id: TurnItemId.make(`item-tool-${seq}`),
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
    toolName,
    title: toolName,
    input: {},
    output: {},
    ...overrides,
  };
}

describe("isInternalAgentUserMessage", () => {
  it("recognizes internal and linked-machine agent messages and excludes user, wake, Linear, and move messages", () => {
    const base = { id: "m1", role: "user", text: "Status?" };
    expect(
      isInternalAgentUserMessage({
        ...base,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: THREAD_SENDER,
      }),
    ).toBe(true);
    expect(
      isInternalAgentUserMessage({
        ...base,
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: { environmentId: ENV_REMOTE, threadId: THREAD_SENDER, title: "Remote" },
      }),
    ).toBe(true);
    expect(
      isInternalAgentUserMessage({
        ...base,
        createdBy: "user",
        creationSource: "web",
      }),
    ).toBe(false);
    expect(
      isInternalAgentUserMessage({
        ...base,
        createdBy: "agent",
        creationSource: "server",
      }),
    ).toBe(false);
    expect(
      isInternalAgentUserMessage({
        ...base,
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("linear"),
          threadId: ThreadId.make("comment-1"),
          title: "Teammate",
        },
      }),
    ).toBe(false);
  });
});

describe("classifyInboxTurnItem", () => {
  it("extracts completed sends and launches and escalates failures, send_to_user, memory_propose, and question cards", () => {
    const runId = RunId.make("run-classify");
    expect(
      classifyInboxTurnItem(
        toolItem(runId, "t3_thread_send", {
          input: { threadId: THREAD_TARGET, message: "Please check CI." },
          output: { threadId: THREAD_TARGET, runId: "run-child" },
        }),
      ),
    ).toEqual({
      kind: "action",
      action: { kind: "send", targetThreadId: THREAD_TARGET },
    });

    expect(
      classifyInboxTurnItem(
        toolItem(runId, "mcp__t3-code__t3_thread_launch", {
          input: { tool: "t3_thread_launch", arguments: { title: "Fix auth redirect" } },
          output: { threadId: THREAD_OTHER },
        }),
      ),
    ).toEqual({
      kind: "action",
      action: {
        kind: "launch",
        targetThreadId: THREAD_OTHER,
        fallbackTitle: "Fix auth redirect",
      },
    });

    expect(
      classifyInboxTurnItem(
        toolItem(runId, "t3_thread_send", {
          status: "failed",
          input: { threadId: THREAD_TARGET, message: "Hi" },
        }),
      ),
    ).toEqual({ kind: "escalation" });

    expect(
      classifyInboxTurnItem(
        toolItem(runId, "t3_thread_send", {
          output: { isError: true },
        }),
      ),
    ).toEqual({ kind: "escalation" });

    expect(classifyInboxTurnItem(toolItem(runId, "send_to_user"))).toEqual({
      kind: "escalation",
    });
    expect(classifyInboxTurnItem(toolItem(runId, "memory_propose"))).toEqual({
      kind: "escalation",
    });
    expect(
      classifyInboxTurnItem(
        assistantItem(runId, "> **Q1 · Retry the build?**\n>\n> - Yes\n> - No"),
      ),
    ).toEqual({ kind: "escalation" });
    expect(classifyInboxTurnItem(assistantItem(runId, "Forwarded to Target."))).toEqual({
      kind: "quiet",
    });
  });
});

describe("formatInboxAgentExchangeLabel", () => {
  const titles = new Map<string, string>([
    [THREAD_SENDER, "API server"],
    [THREAD_TARGET, "Web client"],
    [THREAD_OTHER, "Release bot"],
  ]);
  const resolveTitle = (ref: { readonly threadId: ThreadId }) => titles.get(ref.threadId) ?? null;

  const summary = (
    overrides: Partial<Pick<InboxAgentExchangeSummary, "turnCount" | "senders" | "actions">>,
  ) => ({
    turnCount: 1,
    senders: [{ threadId: THREAD_SENDER }],
    actions: [],
    ...overrides,
  });

  it("formats single sends, grouped sends, launches, and quiet incoming messages cleanly", () => {
    expect(
      formatInboxAgentExchangeLabel(
        summary({ actions: [{ kind: "send", targetThreadId: THREAD_TARGET }] }),
        resolveTitle,
      ),
    ).toEqual({ icon: "send", primary: "Sent message to Web client" });

    expect(
      formatInboxAgentExchangeLabel(
        summary({
          turnCount: 2,
          actions: [
            { kind: "send", targetThreadId: THREAD_TARGET },
            { kind: "send", targetThreadId: THREAD_TARGET },
          ],
        }),
        resolveTitle,
      ),
    ).toEqual({ icon: "send", primary: "Sent 2 messages to Web client" });

    expect(
      formatInboxAgentExchangeLabel(
        summary({
          turnCount: 2,
          actions: [
            { kind: "send", targetThreadId: THREAD_TARGET },
            { kind: "send", targetThreadId: THREAD_OTHER },
          ],
        }),
        resolveTitle,
      ),
    ).toEqual({
      icon: "send",
      primary: "Sent 2 messages",
      secondary: "Web client, Release bot",
    });

    expect(
      formatInboxAgentExchangeLabel(
        summary({
          actions: [{ kind: "launch", targetThreadId: null, fallbackTitle: "Fix migrations" }],
        }),
        resolveTitle,
      ),
    ).toEqual({ icon: "launch", primary: "Started Fix migrations" });

    expect(formatInboxAgentExchangeLabel(summary({}), resolveTitle)).toEqual({
      icon: "message",
      primary: "Message from API server",
    });

    expect(
      formatInboxAgentExchangeLabel(
        summary({
          turnCount: 2,
          senders: [{ threadId: THREAD_SENDER }, { threadId: THREAD_OTHER }],
        }),
        resolveTitle,
      ),
    ).toEqual({
      icon: "message",
      primary: "2 agent messages",
      secondary: "API server, Release bot",
    });
  });
});

describe("collapseInboxAgentThreadFeed", () => {
  it("collapses consecutive quiet agent turns on Inbox threads and keeps escalations and user turns open", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const run3 = RunId.make("run-3");
    const run4 = RunId.make("run-4");
    const run5 = RunId.make("run-5");

    const rawFeed = buildThreadFeed([
      // Turn 1: user turn (stays open)
      projected(
        userItem({
          runId: run1,
          createdBy: "user",
          creationSource: "web",
          senderThreadId: undefined,
          text: "What is happening?",
        }),
      ),
      projected(assistantItem(run1, "Everything is green.")),
      // Turn 2: quiet agent turn that sent a message (collapses)
      projected(userItem({ runId: run2, messageId: MessageId.make("msg-agent-2") })),
      projected(
        toolItem(run2, "t3_thread_send", {
          input: { threadId: THREAD_TARGET, message: "Syncing update." },
          output: { threadId: THREAD_TARGET },
        }),
      ),
      projected(assistantItem(run2, "Forwarded to Web client.")),
      // Turn 3: consecutive quiet agent turn (merges into turn 2's box)
      projected(userItem({ runId: run3, messageId: MessageId.make("msg-agent-3") })),
      projected(assistantItem(run3, "No reply needed.")),
      // Turn 4: agent turn with a question card (stays open)
      projected(userItem({ runId: run4, messageId: MessageId.make("msg-agent-4") })),
      projected(assistantItem(run4, "> **Q1 · Ship tonight?**\n>\n> - Yes\n> - No")),
      // Turn 5: agent turn with send_to_user (stays open)
      projected(userItem({ runId: run5, messageId: MessageId.make("msg-agent-5") })),
      projected(
        toolItem(run5, "send_to_user", {
          input: { message: "Blocked on review." },
          output: { sentMessage: "Blocked on review." },
        }),
      ),
      projected(assistantItem(run5, "Notified user.")),
    ]);

    // Non-Inbox thread stays completely untouched.
    expect(
      collapseInboxAgentThreadFeed(rawFeed, rawFeed, {
        isInboxThread: false,
        latestRun: null,
        expandedIds: new Set(),
      }),
    ).toBe(rawFeed);

    const collapsed = collapseInboxAgentThreadFeed(rawFeed, rawFeed, {
      isInboxThread: true,
      latestRun: null,
      expandedIds: new Set(),
    });

    const exchangeRows = collapsed.filter(
      (entry): entry is Extract<ThreadFeedEntry, { type: "inbox-agent-exchange" }> =>
        entry.type === "inbox-agent-exchange",
    );
    expect(exchangeRows).toHaveLength(1);
    expect(exchangeRows[0]!.id).toBe("inbox-agent-exchange:msg-agent-2");
    expect(exchangeRows[0]!.expanded).toBe(false);
    expect(exchangeRows[0]!.summary.turnCount).toBe(2);
    expect(exchangeRows[0]!.summary.actions).toEqual([
      { kind: "send", targetThreadId: THREAD_TARGET },
    ]);

    // User turn, question-card turn, and send_to_user turn all stay visible.
    expect(
      collapsed.some(
        (entry) => entry.type === "message" && entry.message.text === "What is happening?",
      ),
    ).toBe(true);
    expect(
      collapsed.some(
        (entry) => entry.type === "message" && entry.message.id === MessageId.make("msg-agent-4"),
      ),
    ).toBe(true);
    expect(collapsed.some((entry) => entry.type === "sent-message")).toBe(true);
    // Quiet turns' messages are hidden while collapsed.
    expect(
      collapsed.some(
        (entry) => entry.type === "message" && entry.message.id === MessageId.make("msg-agent-2"),
      ),
    ).toBe(false);

    // Expanding reveals the original rows right after the header.
    const expanded = collapseInboxAgentThreadFeed(rawFeed, rawFeed, {
      isInboxThread: true,
      latestRun: null,
      expandedIds: new Set([exchangeRows[0]!.id]),
    });
    expect(
      expanded.some((entry) => entry.type === "inbox-agent-exchange" && entry.expanded === true),
    ).toBe(true);
    expect(
      expanded.some(
        (entry) => entry.type === "message" && entry.message.id === MessageId.make("msg-agent-2"),
      ),
    ).toBe(true);
    expect(
      expanded.some(
        (entry) => entry.type === "message" && entry.message.id === MessageId.make("msg-agent-3"),
      ),
    ).toBe(true);
  });
});
