import {
  EnvironmentId,
  type GuestMessageAttribution,
  isMemoryProposeToolName,
  isThreadMoveMessage,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserMessageInputIntent,
  type RunId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { questionCardsInMarkdown } from "@t3tools/shared/questionCards";
import { compactDynamicToolOutput, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

import { resolveUserMessagePresentation } from "./userMessage.ts";
import {
  feedEntryHistoryEndOrdinal,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
  threadFeedRunIsUnsettled,
} from "./work-log/threadFeed.ts";

export interface InboxAgentSentAction {
  readonly kind: "send" | "launch";
  readonly targetThreadId: ThreadId | null;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly fallbackTitle?: string | undefined;
}

export interface InboxAgentSenderRef {
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | undefined;
  readonly title?: string | undefined;
}

export interface InboxAgentExchangeSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly turnCount: number;
  readonly senders: ReadonlyArray<InboxAgentSenderRef>;
  readonly actions: ReadonlyArray<InboxAgentSentAction>;
  readonly messageIds: ReadonlyArray<string>;
  readonly entryIds: ReadonlyArray<string>;
}

export interface InboxAgentExchangeLabel {
  readonly icon: "send" | "launch" | "message";
  readonly primary: string;
  readonly secondary?: string | undefined;
}

export interface InboxTurnMessageLike {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly runId?: RunId | null | undefined;
  readonly streaming?: boolean | undefined;
  readonly createdAt: string;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
}

export type InboxTurnItemClassification =
  | { readonly kind: "quiet" }
  | { readonly kind: "active" }
  | { readonly kind: "escalation" }
  | { readonly kind: "action"; readonly action: InboxAgentSentAction };

const EXCHANGE_ROW_ID_PREFIX = "inbox-agent-exchange:";
const MAX_NAMED_TARGETS = 3;

export function isTurnStartUserMessage(
  message: Pick<InboxTurnMessageLike, "role" | "inputIntent">,
): boolean {
  return (
    message.role === "user" &&
    message.inputIntent !== "steer" &&
    message.inputIntent !== "promoted_queued_to_steer"
  );
}

/**
 * Whether a user message in an Inbox thread came from another internal agent thread rather than
 * from the user, an app `[Inbox update]` wake, a Linear teammate, an automation, or a thread move.
 */
export function isInternalAgentUserMessage(
  message: Pick<
    InboxTurnMessageLike,
    | "id"
    | "role"
    | "text"
    | "createdBy"
    | "creationSource"
    | "senderThreadId"
    | "linkedSender"
    | "scheduledTaskId"
    | "context"
  >,
): boolean {
  if (message.role !== "user") return false;
  if (isThreadMoveMessage(message)) return false;
  const presentation = resolveUserMessagePresentation({
    id: message.id,
    role: message.role,
    text: message.text,
    ...(message.createdBy !== undefined ? { createdBy: message.createdBy } : {}),
    ...(message.creationSource !== undefined ? { creationSource: message.creationSource } : {}),
    ...(message.scheduledTaskId !== undefined ? { scheduledTaskId: message.scheduledTaskId } : {}),
    ...(message.context !== undefined ? { context: message.context } : {}),
  });
  if (presentation.attribution !== "agent") return false;
  if (message.senderThreadId !== undefined) return true;
  return message.linkedSender !== undefined && message.linkedSender.environmentId !== "linear";
}

export function inboxSenderOfMessage(
  message: Pick<InboxTurnMessageLike, "senderThreadId" | "linkedSender">,
): InboxAgentSenderRef | null {
  if (message.linkedSender !== undefined && message.linkedSender.environmentId !== "linear") {
    const title = message.linkedSender.title.trim();
    return {
      threadId: message.linkedSender.threadId,
      environmentId: message.linkedSender.environmentId,
      ...(title.length > 0 ? { title } : {}),
    };
  }
  if (message.senderThreadId !== undefined) {
    return { threadId: message.senderThreadId };
  }
  return null;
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isActiveItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

const INBOX_WATCHED_TOOLS = [SEND_TO_USER_TOOL_NAME, "t3_thread_send", "t3_thread_launch"] as const;

type InboxWatchedTool = (typeof INBOX_WATCHED_TOOLS)[number];

const TOOL_SEPARATOR_CHARS = new Set(["_", ".", ":", "/", "-", " ", "\t", "·"]);

function resolveInboxWatchedTool(toolName: string | null | undefined): InboxWatchedTool | null {
  if (!toolName) return null;
  let normalized = toolName.trim().toLowerCase();
  if (normalized.endsWith(" completed")) {
    normalized = normalized.slice(0, -" completed".length).trimEnd();
  } else if (normalized.endsWith(" complete")) {
    normalized = normalized.slice(0, -" complete".length).trimEnd();
  }
  for (const name of INBOX_WATCHED_TOOLS) {
    if (normalized === name) return name;
    if (normalized.endsWith(name)) {
      const prev = normalized[normalized.length - name.length - 1];
      if (prev !== undefined && TOOL_SEPARATOR_CHARS.has(prev)) return name;
    }
  }
  return null;
}

/** Classifies a turn item as active, escalating to the user, an outbound agent action, or quiet. */
export function classifyInboxTurnItem(item: OrchestrationV2TurnItem): InboxTurnItemClassification {
  switch (item.type) {
    case "user_message":
      return isActiveItemStatus(item.status)
        ? { kind: "active" }
        : item.status === "failed" || item.status === "cancelled" || item.status === "interrupted"
          ? { kind: "escalation" }
          : { kind: "quiet" };
    case "assistant_message":
      if (item.streaming || isActiveItemStatus(item.status)) return { kind: "active" };
      if (item.status === "failed") return { kind: "escalation" };
      if (questionCardsInMarkdown(item.text).length > 0) return { kind: "escalation" };
      return { kind: "quiet" };
    case "reasoning":
      return isActiveItemStatus(item.status) ? { kind: "active" } : { kind: "quiet" };
    case "todo_list":
    case "checkpoint":
      return { kind: "quiet" };
    case "dynamic_tool": {
      const toolId = resolveInboxWatchedTool(item.toolName);
      if (toolId === SEND_TO_USER_TOOL_NAME || isMemoryProposeToolName(item.toolName)) {
        return { kind: "escalation" };
      }
      if (toolId === "t3_thread_send" || toolId === "t3_thread_launch") {
        if (isActiveItemStatus(item.status)) return { kind: "active" };
        if (
          item.status === "failed" ||
          item.status === "cancelled" ||
          item.status === "interrupted"
        ) {
          return { kind: "escalation" };
        }
        const output = compactDynamicToolOutput(item.output);
        if (output?.isError === true) return { kind: "escalation" };
        const args = unwrapToolInput(item.input);
        if (toolId === "t3_thread_send") {
          const targetId = nonEmptyString(args?.threadId) ?? output?.threadId;
          const environmentId = nonEmptyString(args?.environmentId);
          return {
            kind: "action",
            action: {
              kind: "send",
              targetThreadId: targetId ? ThreadId.make(targetId) : null,
              ...(environmentId ? { targetEnvironmentId: EnvironmentId.make(environmentId) } : {}),
            },
          };
        }
        const targetId = output?.threadId;
        const title = nonEmptyString(args?.title);
        return {
          kind: "action",
          action: {
            kind: "launch",
            targetThreadId: targetId ? ThreadId.make(targetId) : null,
            ...(title ? { fallbackTitle: title } : {}),
          },
        };
      }
      if (isActiveItemStatus(item.status)) return { kind: "active" };
      return { kind: "quiet" };
    }
    case "error":
    case "approval_request":
    case "user_input_request":
    case "secret_request":
    case "feedback_request":
    case "handoff_request":
    case "link_request":
    case "proposed_plan":
    case "compaction":
    case "handoff":
    case "fork":
    case "thread_created":
    case "system_notice":
    case "notification":
      return { kind: "escalation" };
    default:
      return isActiveItemStatus(item.status)
        ? { kind: "active" }
        : item.status === "failed"
          ? { kind: "escalation" }
          : { kind: "quiet" };
  }
}

export function assistantTextEscalatesToUser(text: string): boolean {
  return questionCardsInMarkdown(text).length > 0;
}

export interface QuietInboxTurnSpan {
  readonly startRowIndex: number;
  readonly endRowIndex: number;
  readonly id: string;
  readonly createdAt: string;
  readonly sender: InboxAgentSenderRef | null;
  readonly actions: ReadonlyArray<InboxAgentSentAction>;
  readonly messageIds: ReadonlyArray<string>;
  readonly entryIds: ReadonlyArray<string>;
}

export interface QuietInboxExchangeGroup {
  readonly startRowIndex: number;
  readonly endRowIndex: number;
  readonly summary: InboxAgentExchangeSummary;
}

/** Merges consecutive quiet agent-started turns into single collapsible exchange groups. */
export function mergeQuietInboxTurnSpans(
  spans: ReadonlyArray<QuietInboxTurnSpan>,
): ReadonlyArray<QuietInboxExchangeGroup> {
  const groups: QuietInboxExchangeGroup[] = [];
  for (const span of spans) {
    const previous = groups.at(-1);
    if (previous !== undefined && previous.endRowIndex === span.startRowIndex) {
      const senders =
        span.sender === null
          ? previous.summary.senders
          : [...previous.summary.senders, span.sender];
      groups[groups.length - 1] = {
        startRowIndex: previous.startRowIndex,
        endRowIndex: span.endRowIndex,
        summary: {
          id: previous.summary.id,
          createdAt: span.createdAt,
          turnCount: previous.summary.turnCount + 1,
          senders,
          actions: [...previous.summary.actions, ...span.actions],
          messageIds: [...previous.summary.messageIds, ...span.messageIds],
          entryIds: [...previous.summary.entryIds, ...span.entryIds],
        },
      };
      continue;
    }
    groups.push({
      startRowIndex: span.startRowIndex,
      endRowIndex: span.endRowIndex,
      summary: {
        id: `${EXCHANGE_ROW_ID_PREFIX}${span.id}`,
        createdAt: span.createdAt,
        turnCount: 1,
        senders: span.sender === null ? [] : [span.sender],
        actions: span.actions,
        messageIds: span.messageIds,
        entryIds: span.entryIds,
      },
    });
  }
  return groups;
}

export function exchangeContainsAnyId(
  summary: Pick<InboxAgentExchangeSummary, "messageIds" | "entryIds">,
  ids: { readonly messageId?: string | null; readonly entryId?: string | null },
): boolean {
  if (ids.messageId && summary.messageIds.includes(ids.messageId)) return true;
  if (ids.entryId && summary.entryIds.includes(ids.entryId)) return true;
  return false;
}

function summarizeNamedTargets(titles: ReadonlyArray<string>): string | undefined {
  if (titles.length === 0) return undefined;
  const shown = titles.slice(0, MAX_NAMED_TARGETS);
  const overflow = titles.length - shown.length;
  return overflow > 0 ? `${shown.join(", ")} +${overflow}` : shown.join(", ");
}

function dedupeTargetTitles(
  actions: ReadonlyArray<InboxAgentSentAction>,
  resolveTitle: (ref: {
    readonly threadId: ThreadId;
    readonly environmentId?: EnvironmentId | undefined;
  }) => string | null,
): { readonly uniqueKeys: ReadonlySet<string>; readonly titles: ReadonlyArray<string> } {
  const uniqueKeys = new Set<string>();
  const titles: string[] = [];
  const seenTitles = new Set<string>();
  for (const action of actions) {
    const key =
      action.targetThreadId !== null
        ? `${action.targetEnvironmentId ?? ""}:${action.targetThreadId}`
        : `fallback:${action.fallbackTitle ?? ""}`;
    uniqueKeys.add(key);
    const resolved =
      action.targetThreadId !== null
        ? resolveTitle({
            threadId: action.targetThreadId,
            environmentId: action.targetEnvironmentId,
          })?.trim() || null
        : null;
    const title = resolved || action.fallbackTitle?.trim() || null;
    if (title !== null && !seenTitles.has(title)) {
      seenTitles.add(title);
      titles.push(title);
    }
  }
  return { uniqueKeys, titles };
}

function dedupeSenderTitles(
  senders: ReadonlyArray<InboxAgentSenderRef>,
  resolveTitle: (ref: {
    readonly threadId: ThreadId;
    readonly environmentId?: EnvironmentId | undefined;
  }) => string | null,
): { readonly uniqueKeys: ReadonlySet<string>; readonly titles: ReadonlyArray<string> } {
  const uniqueKeys = new Set<string>();
  const titles: string[] = [];
  const seenTitles = new Set<string>();
  for (const sender of senders) {
    uniqueKeys.add(`${sender.environmentId ?? ""}:${sender.threadId}`);
    const resolved =
      resolveTitle({
        threadId: sender.threadId,
        environmentId: sender.environmentId,
      })?.trim() || null;
    const title = resolved || sender.title?.trim() || null;
    if (title !== null && !seenTitles.has(title)) {
      seenTitles.add(title);
      titles.push(title);
    }
  }
  return { uniqueKeys, titles };
}

/**
 * Formats the concise label shown on a collapsed Inbox agent-exchange box.
 * Shared across web, desktop, and mobile clients so every surface reads identically.
 */
export function formatInboxAgentExchangeLabel(
  summary: Pick<InboxAgentExchangeSummary, "turnCount" | "senders" | "actions">,
  resolveTitle: (ref: {
    readonly threadId: ThreadId;
    readonly environmentId?: EnvironmentId | undefined;
  }) => string | null,
): InboxAgentExchangeLabel {
  const sends = summary.actions.filter((action) => action.kind === "send");
  const launches = summary.actions.filter((action) => action.kind === "launch");

  if (sends.length > 0 && launches.length === 0) {
    const { uniqueKeys, titles } = dedupeTargetTitles(sends, resolveTitle);
    const singleTitle = uniqueKeys.size === 1 ? titles[0] : undefined;
    if (sends.length === 1) {
      return {
        icon: "send",
        primary: singleTitle ? `Sent message to ${singleTitle}` : "Sent a message",
      };
    }
    if (singleTitle) {
      return {
        icon: "send",
        primary: `Sent ${sends.length} messages to ${singleTitle}`,
      };
    }
    return {
      icon: "send",
      primary: `Sent ${sends.length} messages`,
      secondary: summarizeNamedTargets(titles),
    };
  }

  if (launches.length > 0 && sends.length === 0) {
    const { titles } = dedupeTargetTitles(launches, resolveTitle);
    if (launches.length === 1) {
      return {
        icon: "launch",
        primary: titles[0] ? `Started ${titles[0]}` : "Started a thread",
      };
    }
    return {
      icon: "launch",
      primary: `Started ${launches.length} threads`,
      secondary: summarizeNamedTargets(titles),
    };
  }

  if (sends.length > 0 && launches.length > 0) {
    const { titles: launchTitles } = dedupeTargetTitles(launches, resolveTitle);
    const launchText =
      launches.length === 1
        ? launchTitles[0]
          ? `Started ${launchTitles[0]}`
          : "Started 1 thread"
        : `Started ${launches.length} threads`;
    return {
      icon: "send",
      primary: sends.length === 1 ? "Sent 1 message" : `Sent ${sends.length} messages`,
      secondary: launchText,
    };
  }

  const { uniqueKeys, titles } = dedupeSenderTitles(summary.senders, resolveTitle);
  const singleSender = uniqueKeys.size === 1 ? titles[0] : undefined;
  if (summary.turnCount === 1) {
    return {
      icon: "message",
      primary: singleSender ? `Message from ${singleSender}` : "Agent message",
    };
  }
  if (singleSender) {
    return {
      icon: "message",
      primary: `${summary.turnCount} messages from ${singleSender}`,
    };
  }
  return {
    icon: "message",
    primary: `${summary.turnCount} agent messages`,
    secondary: summarizeNamedTargets(titles),
  };
}

/** Whether two exchange summaries carry identical data (for row-stability memoization). */
export function sameInboxAgentExchangeSummary(
  left: InboxAgentExchangeSummary,
  right: InboxAgentExchangeSummary,
): boolean {
  return (
    left.id === right.id &&
    left.createdAt === right.createdAt &&
    left.turnCount === right.turnCount &&
    left.senders.length === right.senders.length &&
    left.actions.length === right.actions.length &&
    left.messageIds.length === right.messageIds.length &&
    left.entryIds.length === right.entryIds.length &&
    left.senders.every(
      (sender, index) =>
        sender.threadId === right.senders[index]?.threadId &&
        sender.environmentId === right.senders[index]?.environmentId &&
        sender.title === right.senders[index]?.title,
    ) &&
    left.actions.every(
      (action, index) =>
        action.kind === right.actions[index]?.kind &&
        action.targetThreadId === right.actions[index]?.targetThreadId &&
        action.targetEnvironmentId === right.actions[index]?.targetEnvironmentId &&
        action.fallbackTitle === right.actions[index]?.fallbackTitle,
    ) &&
    left.messageIds.every((id, index) => id === right.messageIds[index]) &&
    left.entryIds.every((id, index) => id === right.entryIds[index])
  );
}

/**
 * Collapses quiet internal-agent turns in a mobile `ThreadFeedEntry` list for an Inbox thread.
 * Non-Inbox threads are returned unchanged.
 */
export function collapseInboxAgentThreadFeed(
  presented: ReadonlyArray<ThreadFeedEntry>,
  rawFeed: ReadonlyArray<ThreadFeedEntry>,
  options: {
    readonly isInboxThread: boolean;
    readonly latestRun: ThreadFeedLatestRun | null;
    readonly expandedIds: ReadonlySet<string>;
    readonly isWorking?: boolean | undefined;
  },
): ReadonlyArray<ThreadFeedEntry> {
  if (!options.isInboxThread || presented.length === 0 || rawFeed.length === 0) {
    return presented;
  }
  const unsettledRunId = threadFeedRunIsUnsettled(options.latestRun)
    ? options.latestRun!.runId
    : null;
  const failedRunId = options.latestRun?.status === "failed" ? options.latestRun.runId : null;

  // Partition rawFeed into turns starting at each non-steer user message.
  const rawTurnsByStartMessageId = new Map<string, ReadonlyArray<ThreadFeedEntry>>();
  for (let index = 0; index < rawFeed.length;) {
    const entry = rawFeed[index]!;
    if (entry.type !== "message" || !isTurnStartUserMessage(entry.message)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < rawFeed.length) {
      const next = rawFeed[end]!;
      if (next.type === "message" && isTurnStartUserMessage(next.message)) break;
      end += 1;
    }
    rawTurnsByStartMessageId.set(entry.id, rawFeed.slice(index, end));
    index = end;
  }

  // Find corresponding spans in `presented`.
  const spans: QuietInboxTurnSpan[] = [];
  for (let index = 0; index < presented.length;) {
    const startEntry = presented[index]!;
    if (startEntry.type !== "message" || !isTurnStartUserMessage(startEntry.message)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < presented.length) {
      const next = presented[end]!;
      if (next.type === "message" && isTurnStartUserMessage(next.message)) break;
      end += 1;
    }
    const isLastTurn = end === presented.length;
    const rawTurn = rawTurnsByStartMessageId.get(startEntry.id);
    if (rawTurn !== undefined && isInternalAgentUserMessage(startEntry.message)) {
      const span = inspectMobileTurn({
        startRowIndex: index,
        endRowIndex: end,
        presentedSlice: presented.slice(index, end),
        rawTurn,
        startMessage: startEntry.message,
        unsettledRunId,
        failedRunId,
        isLastWorkingTurn: isLastTurn && options.isWorking === true,
      });
      if (span !== null) spans.push(span);
    }
    index = end;
  }

  if (spans.length === 0) return presented;
  const groups = mergeQuietInboxTurnSpans(spans);
  const result: ThreadFeedEntry[] = [];
  let cursor = 0;
  for (const group of groups) {
    for (; cursor < group.startRowIndex; cursor += 1) {
      result.push(presented[cursor]!);
    }
    const expanded = options.expandedIds.has(group.summary.id);
    const hiddenLastOrdinal = expanded
      ? undefined
      : presented
          .slice(group.startRowIndex, group.endRowIndex)
          .reduce<number | undefined>(
            (acc, entry) => feedEntryHistoryEndOrdinal(entry) ?? acc,
            undefined,
          );
    result.push({
      type: "inbox-agent-exchange",
      id: group.summary.id,
      createdAt: group.summary.createdAt,
      runId: null,
      ...(hiddenLastOrdinal !== undefined ? { historyEndOrdinal: hiddenLastOrdinal } : {}),
      summary: group.summary,
      expanded,
    });
    if (expanded) {
      for (let i = group.startRowIndex; i < group.endRowIndex; i += 1) {
        result.push(presented[i]!);
      }
    }
    cursor = group.endRowIndex;
  }
  for (; cursor < presented.length; cursor += 1) {
    result.push(presented[cursor]!);
  }
  return result;
}

function inspectMobileTurn(input: {
  readonly startRowIndex: number;
  readonly endRowIndex: number;
  readonly presentedSlice: ReadonlyArray<ThreadFeedEntry>;
  readonly rawTurn: ReadonlyArray<ThreadFeedEntry>;
  readonly startMessage: Extract<ThreadFeedEntry, { readonly type: "message" }>["message"];
  readonly unsettledRunId: RunId | null;
  readonly failedRunId: RunId | null;
  readonly isLastWorkingTurn: boolean;
}): QuietInboxTurnSpan | null {
  if (input.isLastWorkingTurn) return null;
  if (
    input.startMessage.runId !== null &&
    (input.startMessage.runId === input.unsettledRunId ||
      input.startMessage.runId === input.failedRunId)
  ) {
    return null;
  }
  const startItem = input.startMessage.projectedItem?.item;
  if (startItem && classifyInboxTurnItem(startItem).kind !== "quiet") {
    return null;
  }

  for (const row of input.presentedSlice) {
    if (
      row.type === "sent-message" ||
      row.type === "html-render" ||
      row.type === "mcp-app" ||
      row.type === "viewed-images" ||
      row.type === "thinking" ||
      (row.type === "run-fold" && row.workingSince !== undefined) ||
      (row.type === "work-toggle" && (row.live || row.hasFailure))
    ) {
      return null;
    }
  }

  const actions: InboxAgentSentAction[] = [];
  const messageIds: string[] = [input.startMessage.id];
  const entryIds: string[] = [input.startMessage.id];
  let hasSettledOutcome = false;
  let lastCreatedAt = input.startMessage.createdAt;

  for (let i = 1; i < input.rawTurn.length; i += 1) {
    const entry = input.rawTurn[i]!;
    entryIds.push(entry.id);
    if (entry.createdAt > lastCreatedAt) lastCreatedAt = entry.createdAt;

    if (
      entry.type === "sent-message" ||
      entry.type === "html-render" ||
      entry.type === "mcp-app" ||
      entry.type === "viewed-images" ||
      entry.type === "thinking"
    ) {
      return null;
    }
    if (entry.type === "message") {
      if (
        entry.message.runId !== null &&
        (entry.message.runId === input.unsettledRunId || entry.message.runId === input.failedRunId)
      ) {
        return null;
      }
      messageIds.push(entry.message.id);
      if (entry.message.role === "user") {
        if (!isInternalAgentUserMessage(entry.message)) return null;
        continue;
      }
      if (entry.message.streaming) return null;
      if (assistantTextEscalatesToUser(entry.message.text)) return null;
      const item = entry.message.projectedItem?.item;
      if (item && classifyInboxTurnItem(item).kind !== "quiet") return null;
      hasSettledOutcome = true;
      continue;
    }
    if (entry.type === "activity-group") {
      if (
        entry.runId !== null &&
        (entry.runId === input.unsettledRunId || entry.runId === input.failedRunId)
      ) {
        return null;
      }
      for (const activity of entry.activities) {
        const classified = classifyInboxTurnItem(activity.projectedItem.item);
        if (classified.kind === "active" || classified.kind === "escalation") return null;
        if (classified.kind === "action") {
          actions.push(classified.action);
          hasSettledOutcome = true;
        } else {
          hasSettledOutcome = true;
        }
      }
    }
  }

  if (!hasSettledOutcome) return null;

  return {
    startRowIndex: input.startRowIndex,
    endRowIndex: input.endRowIndex,
    id: input.startMessage.id,
    createdAt: lastCreatedAt,
    sender: inboxSenderOfMessage(input.startMessage),
    actions,
    messageIds,
    entryIds,
  };
}
