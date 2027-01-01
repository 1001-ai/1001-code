import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  collapseInboxAgentThreadFeed,
  formatInboxAgentExchangeLabel,
} from "@t3tools/client-runtime/inbox-agent-turns";
import type {
  ThreadFeedEntry,
  ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { isInboxThreadShell, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadShells } from "../../state/threads";

const EMPTY_SET: ReadonlySet<string> = new Set();
const MAX_TRACKED_THREADS = 32;
const expandedByThread = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function toggleExchange(threadKey: string, exchangeId: string): void {
  const next = new Set(expandedByThread.get(threadKey));
  if (next.has(exchangeId)) next.delete(exchangeId);
  else next.add(exchangeId);
  if (next.size === 0) expandedByThread.delete(threadKey);
  else expandedByThread.set(threadKey, next);
  while (expandedByThread.size > MAX_TRACKED_THREADS) {
    const oldest = expandedByThread.keys().next().value;
    if (oldest === undefined) break;
    expandedByThread.delete(oldest);
  }
  for (const listener of listeners) listener();
}

export function useInboxAgentExchangeFeed(
  presented: ReadonlyArray<ThreadFeedEntry>,
  rawFeed: ReadonlyArray<ThreadFeedEntry>,
  options: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly latestRun: ThreadFeedLatestRun | null;
    readonly isWorking?: boolean | undefined;
  },
): ReadonlyArray<ThreadFeedEntry> {
  const shell = useAtomValue(
    environmentThreadShells.threadShellAtom(
      scopeThreadRef(options.environmentId, options.threadId),
    ),
  );
  const threadKey = scopedThreadKey(options.environmentId, options.threadId);
  const expandedIds = useSyncExternalStore(
    subscribe,
    () => expandedByThread.get(threadKey) ?? EMPTY_SET,
    () => EMPTY_SET,
  );
  return collapseInboxAgentThreadFeed(presented, rawFeed, {
    isInboxThread: isInboxThreadShell(shell?.source),
    latestRun: options.latestRun,
    expandedIds,
    isWorking: options.isWorking,
  });
}

const SYMBOLS: Record<"send" | "launch" | "message", AppSymbolName> = {
  send: "arrow.up.right",
  launch: "plus.bubble",
  message: "bubble.left",
};

export function InboxAgentExchangeRow(props: {
  readonly entry: Extract<ThreadFeedEntry, { readonly type: "inbox-agent-exchange" }>;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly iconColor: ColorValue;
}) {
  const threadIndex = useAtomValue(
    environmentThreadShells.environmentThreadIndexAtom(props.environmentId),
  );
  const label = formatInboxAgentExchangeLabel(props.entry.summary, (ref) => {
    if (ref.environmentId !== undefined && ref.environmentId !== props.environmentId) return null;
    return threadIndex.get(ref.threadId)?.title ?? null;
  });
  const threadKey = scopedThreadKey(props.environmentId, props.threadId);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.entry.expanded }}
      onPress={() => toggleExchange(threadKey, props.entry.id)}
      className="my-1 min-w-0 flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 active:opacity-80"
    >
      <SymbolView
        name={SYMBOLS[label.icon]}
        size={14}
        tintColor={props.iconColor}
        style={{ width: 14, height: 14 }}
      />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-xs font-t3-medium text-foreground">
          {label.primary}
          {label.secondary ? (
            <Text className="text-xs text-foreground-muted"> · {label.secondary}</Text>
          ) : null}
        </Text>
      </View>
      <SymbolView
        name={props.entry.expanded ? "chevron.down" : "chevron.right"}
        size={12}
        tintColor={props.iconColor}
        style={{ width: 12, height: 12 }}
      />
    </Pressable>
  );
}
