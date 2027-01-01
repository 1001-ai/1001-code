import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatInboxAgentExchangeLabel } from "@t3tools/client-runtime/inbox-agent-turns";
import {
  isInboxThreadShell,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  ChevronRightIcon,
  MessageSquareIcon,
  PlusCircleIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { memo, use, useState } from "react";
import { create } from "zustand";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow, TimelineLatestRun } from "../chat/MessagesTimeline.logic";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { TimelineRowTimestamp } from "../chat/TimelineRowParts";
import { withInboxAgentExchangeRows, type InboxAgentExchangeRow } from "./inboxAgentTurns.logic";

const EMPTY_EXPANDED_IDS: ReadonlySet<string> = new Set();
const MAX_TRACKED_THREADS = 32;

const useInboxExchangeExpandedStore = create<{
  readonly byThreadKey: ReadonlyMap<string, ReadonlySet<string>>;
}>(() => ({
  byThreadKey: new Map(),
}));

function toggleInboxAgentExchange(threadKey: string, exchangeId: string): void {
  useInboxExchangeExpandedStore.setState((state) => {
    const nextMap = new Map(state.byThreadKey);
    const current = nextMap.get(threadKey);
    const nextSet = new Set(current);
    if (nextSet.has(exchangeId)) nextSet.delete(exchangeId);
    else nextSet.add(exchangeId);
    if (nextSet.size === 0) nextMap.delete(threadKey);
    else nextMap.set(threadKey, nextSet);
    while (nextMap.size > MAX_TRACKED_THREADS) {
      const oldest = nextMap.keys().next().value;
      if (oldest === undefined) break;
      nextMap.delete(oldest);
    }
    return { byThreadKey: nextMap };
  });
}

/**
 * Replaces quiet agent-to-agent turns in a project's Inbox timeline with simple expandable boxes.
 * Non-Inbox threads pass through untouched.
 */
export function useInboxAgentExchangeRows(
  rows: MessagesTimelineRow[],
  options: {
    readonly threadKey: string;
    readonly timelineEntries: ReadonlyArray<TimelineEntry>;
    readonly latestRun: TimelineLatestRun | null;
    readonly runningRunId: RunId | null;
    readonly isWorking: boolean;
    readonly activeFindEntryId?: string | null | undefined;
    readonly revealedMessageId?: string | null | undefined;
  },
): MessagesTimelineRow[] {
  const threadRef = parseScopedThreadKey(options.threadKey);
  const shell = useQuietThreadShell(threadRef);
  const isInboxThread = isInboxThreadShell(shell?.source);
  const expandedIds =
    useInboxExchangeExpandedStore((state) => state.byThreadKey.get(options.threadKey)) ??
    EMPTY_EXPANDED_IDS;
  const [cache, setCache] = useState<{
    readonly rows: MessagesTimelineRow[];
    readonly threadKey: string;
    readonly timelineEntries: ReadonlyArray<TimelineEntry>;
    readonly latestRun: TimelineLatestRun | null;
    readonly runningRunId: RunId | null;
    readonly isWorking: boolean;
    readonly expandedIds: ReadonlySet<string>;
    readonly activeFindEntryId: string | null;
    readonly revealedMessageId: string | null;
    readonly result: MessagesTimelineRow[];
  } | null>(null);

  if (!isInboxThread) return rows;

  const activeFindEntryId = options.activeFindEntryId ?? null;
  const revealedMessageId = options.revealedMessageId ?? null;
  if (
    cache &&
    cache.rows === rows &&
    cache.threadKey === options.threadKey &&
    cache.timelineEntries === options.timelineEntries &&
    cache.latestRun === options.latestRun &&
    cache.runningRunId === options.runningRunId &&
    cache.isWorking === options.isWorking &&
    cache.expandedIds === expandedIds &&
    cache.activeFindEntryId === activeFindEntryId &&
    cache.revealedMessageId === revealedMessageId
  ) {
    return cache.result;
  }

  const previous = new Map<string, InboxAgentExchangeRow>();
  for (const row of cache?.result ?? []) {
    if (row.kind === "inbox-agent-exchange") previous.set(row.id, row);
  }
  const result = withInboxAgentExchangeRows(rows, {
    isInboxThread: true,
    threadKey: options.threadKey,
    timelineEntries: options.timelineEntries,
    latestRun: options.latestRun,
    runningRunId: options.runningRunId,
    isWorking: options.isWorking,
    expandedIds,
    activeFindEntryId,
    revealedMessageId,
    previous,
  });
  setCache({
    rows,
    threadKey: options.threadKey,
    timelineEntries: options.timelineEntries,
    latestRun: options.latestRun,
    runningRunId: options.runningRunId,
    isWorking: options.isWorking,
    expandedIds,
    activeFindEntryId,
    revealedMessageId,
    result,
  });
  return result;
}

const ICONS = {
  send: SendHorizontalIcon,
  launch: PlusCircleIcon,
  message: MessageSquareIcon,
} as const;

/** Simple collapsible box for quiet agent-to-agent Inbox turns. */
export const InboxAgentExchangeTimelineRow = memo(function InboxAgentExchangeTimelineRow({
  row,
}: {
  readonly row: InboxAgentExchangeRow;
}) {
  const ctx = use(TimelineRowCtx);
  const threadIndex = useAtomValue(
    environmentThreadShells.environmentThreadIndexAtom(ctx.activeThreadEnvironmentId),
  );
  const label = formatInboxAgentExchangeLabel(
    row.summary,
    (ref: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId | undefined }) => {
      if (ref.environmentId !== undefined && ref.environmentId !== ctx.activeThreadEnvironmentId) {
        return null;
      }
      return threadIndex.get(ref.threadId)?.title ?? null;
    },
  );
  const Icon = ICONS[label.icon];

  return (
    <div
      className="group/timeline-row"
      data-inbox-agent-exchange={row.id}
      data-expanded={row.expanded ? "true" : "false"}
    >
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        onClick={() => toggleInboxAgentExchange(row.threadKey, row.id)}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-border/60 bg-muted/20 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/35 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          row.expanded && "border-border/80 bg-muted/30 text-foreground",
        )}
      >
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium text-foreground/90">{label.primary}</span>
          {label.secondary ? (
            <span className="text-muted-foreground"> · {label.secondary}</span>
          ) : null}
        </span>
        <TimelineRowTimestamp
          createdAt={row.createdAt}
          timestampFormat={ctx.timestampFormat}
          className="shrink-0"
        />
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            row.expanded && "rotate-90",
          )}
        />
      </button>
    </div>
  );
});
