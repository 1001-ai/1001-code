import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatInboxAgentExchangeLabel } from "@t3tools/client-runtime/inbox-agent-turns";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const EMPTY_SET: ReadonlySet<string> = new Set();
const MAX_TRACKED_THREADS = 32;
const expandedByThread = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function toggleNitroInboxAgentExchange(threadKey: string, exchangeId: string): void {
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

export function useNitroInboxAgentExpandedIds(threadKey: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => expandedByThread.get(threadKey) ?? EMPTY_SET,
    () => EMPTY_SET,
  );
}

const SYMBOLS = {
  send: "arrow.up.right",
  launch: "plus.bubble",
  message: "bubble.left",
} as const;

export function InboxAgentExchangeRow(props: {
  readonly entry: Extract<ThreadFeedEntry, { readonly type: "inbox-agent-exchange" }>;
  readonly threadRef: ScopedThreadRef;
}) {
  const theme = useTheme();
  const threadIndex = useAtomValue(
    environmentThreadShells.environmentThreadIndexAtom(props.threadRef.environmentId),
  );
  const label = formatInboxAgentExchangeLabel(props.entry.summary, (ref) => {
    if (ref.environmentId !== undefined && ref.environmentId !== props.threadRef.environmentId) {
      return null;
    }
    return threadIndex.get(ref.threadId)?.title ?? null;
  });
  const text = label.secondary ? `${label.primary} · ${label.secondary}` : label.primary;
  const threadKey = scopedThreadKey(props.threadRef);

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
      <Pressable
        onPress={() => toggleNitroInboxAgentExchange(threadKey, props.entry.id)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
        style={{
          background: theme.subtle,
          cornerRadius: 12,
        }}
      >
        <Icon name={SYMBOLS[label.icon]} size={13} color={theme.iconSubtle} />
        <View layout={{ flex: 1 }}>
          <Text fontSize={13} color={theme.foreground} numberOfLines={1} iosRenderer="label">
            {text}
          </Text>
        </View>
        <Icon
          name={props.entry.expanded ? "chevron.down" : "chevron.right"}
          size={12}
          color={theme.iconSubtle}
        />
      </Pressable>
    </View>
  );
}
