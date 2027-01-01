import {
  assistantTextEscalatesToUser,
  classifyInboxTurnItem,
  exchangeContainsAnyId,
  inboxSenderOfMessage,
  isInternalAgentUserMessage,
  isTurnStartUserMessage,
  mergeQuietInboxTurnSpans,
  sameInboxAgentExchangeSummary,
  type InboxAgentExchangeSummary,
  type InboxAgentSentAction,
  type QuietInboxTurnSpan,
} from "@t3tools/client-runtime/inbox-agent-turns";
import type { RunId } from "@t3tools/contracts";

import type { TimelineEntry } from "../../session-logic";
import { isLaunchedThreadItem } from "../chat/launchedThread.logic";
import {
  timelineRowHistoryEndOrdinal,
  type MessagesTimelineRow,
  type TimelineLatestRun,
} from "../chat/MessagesTimeline.logic";

/** One collapsed (or open-header) simple box representing quiet agent-to-agent Inbox turn(s). */
export type InboxAgentExchangeRow = {
  kind: "inbox-agent-exchange";
  id: string;
  createdAt: string;
  threadKey: string;
  summary: InboxAgentExchangeSummary;
  expanded: boolean;
  historyEndOrdinal?: number | undefined;
};

export interface InboxAgentExchangeRowsInput {
  readonly isInboxThread: boolean;
  readonly threadKey: string;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly latestRun: TimelineLatestRun | null;
  readonly runningRunId: RunId | null;
  readonly isWorking: boolean;
  readonly expandedIds: ReadonlySet<string>;
  readonly activeFindEntryId?: string | null | undefined;
  readonly revealedMessageId?: string | null | undefined;
  readonly previous?: ReadonlyMap<string, InboxAgentExchangeRow> | undefined;
}

function isUnsettledLatestRun(latestRun: TimelineLatestRun | null): boolean {
  if (latestRun === null) return false;
  return (
    latestRun.status === "preparing" ||
    latestRun.status === "starting" ||
    latestRun.status === "queued" ||
    latestRun.status === "running" ||
    latestRun.status === "waiting"
  );
}

function isEscalatingRenderedRow(row: MessagesTimelineRow): boolean {
  switch (row.kind) {
    case "working":
    case "work-live":
    case "thinking":
    case "worktree-setup":
    case "context-compaction":
    case "lamp-transcripts":
    case "sent-message":
    case "html-render":
    case "mcp-app":
    case "proposed-plan":
    case "viewed-images":
      return true;
    case "work-toggle":
      return row.hasFailure;
    case "event":
      return !isLaunchedThreadItem(row.projectedItem.item);
    default:
      return false;
  }
}

function inspectWebTurn(input: {
  readonly startRowIndex: number;
  readonly endRowIndex: number;
  readonly rowsSlice: ReadonlyArray<MessagesTimelineRow>;
  readonly entriesSlice: ReadonlyArray<TimelineEntry>;
  readonly startRow: Extract<MessagesTimelineRow, { kind: "message" }>;
  readonly unsettledRunId: RunId | null;
  readonly failedRunId: RunId | null;
  readonly isLastWorkingTurn: boolean;
}): QuietInboxTurnSpan | null {
  if (input.isLastWorkingTurn) return null;
  const startRunId = input.startRow.message.runId ?? null;
  if (
    startRunId !== null &&
    (startRunId === input.unsettledRunId || startRunId === input.failedRunId)
  ) {
    return null;
  }
  const startItem = input.startRow.projectedItem?.item;
  if (startItem && classifyInboxTurnItem(startItem).kind !== "quiet") {
    return null;
  }

  for (const row of input.rowsSlice) {
    if (isEscalatingRenderedRow(row)) return null;
  }

  const actions: InboxAgentSentAction[] = [];
  const messageIds: string[] = [input.startRow.message.id];
  const entryIds: string[] = [input.startRow.id];
  let hasSettledOutcome = false;
  let lastCreatedAt = input.startRow.createdAt;

  for (let index = 1; index < input.entriesSlice.length; index += 1) {
    const entry = input.entriesSlice[index]!;
    entryIds.push(entry.id);
    if (entry.createdAt > lastCreatedAt) lastCreatedAt = entry.createdAt;

    if (
      entry.kind === "sent-message" ||
      entry.kind === "html-render" ||
      entry.kind === "mcp-app" ||
      entry.kind === "proposed-plan"
    ) {
      return null;
    }

    if (entry.kind === "message") {
      const runId = entry.message.runId ?? null;
      if (runId !== null && (runId === input.unsettledRunId || runId === input.failedRunId)) {
        return null;
      }
      messageIds.push(entry.message.id);
      if (entry.message.role === "user") {
        if (!isInternalAgentUserMessage(entry.message)) return null;
        continue;
      }
      if (entry.message.streaming) return null;
      if (assistantTextEscalatesToUser(entry.message.text)) return null;
      const item = entry.projectedItem?.item;
      if (item && classifyInboxTurnItem(item).kind !== "quiet") return null;
      hasSettledOutcome = true;
      continue;
    }

    if (entry.kind === "event") {
      const item = entry.projectedItem.item;
      if (
        item.runId !== null &&
        (item.runId === input.unsettledRunId || item.runId === input.failedRunId)
      ) {
        return null;
      }
      const classified = classifyInboxTurnItem(item);
      if (classified.kind !== "action") return null;
      actions.push(classified.action);
      hasSettledOutcome = true;
      continue;
    }

    if (entry.kind === "work") {
      const work = entry.entry;
      if (
        work.runId != null &&
        (work.runId === input.unsettledRunId || work.runId === input.failedRunId)
      ) {
        return null;
      }
      if (
        work.itemType === "error" ||
        work.tone === "error" ||
        work.sourceActivityKind === "context-compaction" ||
        work.toolLifecycleStatus === "inProgress" ||
        work.itemType === "approval_request" ||
        work.itemType === "user_input_request"
      ) {
        return null;
      }
      const item = work.projectedItem?.item ?? work.structuredPayload;
      if (item !== undefined) {
        const classified = classifyInboxTurnItem(item);
        if (classified.kind === "active" || classified.kind === "escalation") return null;
        if (classified.kind === "action") {
          actions.push(classified.action);
        }
      }
      hasSettledOutcome = true;
    }
  }

  if (!hasSettledOutcome) return null;

  return {
    startRowIndex: input.startRowIndex,
    endRowIndex: input.endRowIndex,
    id: input.startRow.message.id,
    createdAt: lastCreatedAt,
    sender: inboxSenderOfMessage(input.startRow.message),
    actions,
    messageIds,
    entryIds,
  };
}

function reuseOrCreateExchangeRow(
  summary: InboxAgentExchangeSummary,
  expanded: boolean,
  threadKey: string,
  historyEndOrdinal: number | undefined,
  previous: ReadonlyMap<string, InboxAgentExchangeRow> | undefined,
): InboxAgentExchangeRow {
  const reused = previous?.get(summary.id);
  if (
    reused &&
    reused.threadKey === threadKey &&
    reused.expanded === expanded &&
    reused.historyEndOrdinal === historyEndOrdinal &&
    sameInboxAgentExchangeSummary(reused.summary, summary)
  ) {
    return reused;
  }
  return {
    kind: "inbox-agent-exchange",
    id: summary.id,
    createdAt: summary.createdAt,
    threadKey,
    summary,
    expanded,
    ...(historyEndOrdinal !== undefined ? { historyEndOrdinal } : {}),
  };
}

/**
 * Collapses quiet internal-agent turns in a project's Inbox timeline into simple expandable boxes.
 * Non-Inbox threads, user turns, app updates, teammate messages, and any turn that needs the user
 * (questions, `send_to_user`, errors, approvals, memory proposals, active runs) stay open.
 */
export function withInboxAgentExchangeRows(
  rows: MessagesTimelineRow[],
  input: InboxAgentExchangeRowsInput,
): MessagesTimelineRow[] {
  if (!input.isInboxThread || rows.length === 0 || input.timelineEntries.length === 0) {
    return rows;
  }

  const unsettledRunId =
    input.runningRunId ?? (isUnsettledLatestRun(input.latestRun) ? input.latestRun!.runId : null);
  const failedRunId = input.latestRun?.status === "failed" ? input.latestRun.runId : null;

  const entriesByStartMessageId = new Map<string, ReadonlyArray<TimelineEntry>>();
  for (let index = 0; index < input.timelineEntries.length;) {
    const entry = input.timelineEntries[index]!;
    if (entry.kind !== "message" || !isTurnStartUserMessage(entry.message)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < input.timelineEntries.length) {
      const next = input.timelineEntries[end]!;
      if (next.kind === "message" && isTurnStartUserMessage(next.message)) break;
      end += 1;
    }
    entriesByStartMessageId.set(entry.message.id, input.timelineEntries.slice(index, end));
    index = end;
  }

  const spans: QuietInboxTurnSpan[] = [];
  for (let index = 0; index < rows.length;) {
    const startRow = rows[index]!;
    if (startRow.kind !== "message" || !isTurnStartUserMessage(startRow.message)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < rows.length) {
      const next = rows[end]!;
      if (next.kind === "message" && isTurnStartUserMessage(next.message)) break;
      end += 1;
    }
    const isLastTurn = end === rows.length;
    const entriesSlice = entriesByStartMessageId.get(startRow.message.id);
    if (entriesSlice !== undefined && isInternalAgentUserMessage(startRow.message)) {
      const span = inspectWebTurn({
        startRowIndex: index,
        endRowIndex: end,
        rowsSlice: rows.slice(index, end),
        entriesSlice,
        startRow,
        unsettledRunId,
        failedRunId,
        isLastWorkingTurn: isLastTurn && input.isWorking,
      });
      if (span !== null) spans.push(span);
    }
    index = end;
  }

  if (spans.length === 0) return rows;

  const groups = mergeQuietInboxTurnSpans(spans);
  const result: MessagesTimelineRow[] = [];
  let cursor = 0;
  for (const group of groups) {
    for (; cursor < group.startRowIndex; cursor += 1) {
      result.push(rows[cursor]!);
    }
    const expanded =
      input.expandedIds.has(group.summary.id) ||
      exchangeContainsAnyId(group.summary, {
        messageId: input.revealedMessageId ?? null,
        entryId: input.activeFindEntryId ?? null,
      });
    const hiddenLastOrdinal = expanded
      ? undefined
      : rows
          .slice(group.startRowIndex, group.endRowIndex)
          .reduce<number | undefined>(
            (acc, row) => timelineRowHistoryEndOrdinal(row) ?? acc,
            undefined,
          );
    result.push(
      reuseOrCreateExchangeRow(
        group.summary,
        expanded,
        input.threadKey,
        hiddenLastOrdinal,
        input.previous,
      ),
    );
    if (expanded) {
      for (let i = group.startRowIndex; i < group.endRowIndex; i += 1) {
        result.push(rows[i]!);
      }
    }
    cursor = group.endRowIndex;
  }
  for (; cursor < rows.length; cursor += 1) {
    result.push(rows[cursor]!);
  }
  return result;
}
