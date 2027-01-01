import "~/index.css";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  shells: new Map<string, unknown>(),
  threadTitles: new Map<ThreadId, { readonly title: string }>(),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: ((ref: ScopedThreadRef | null) =>
    ref ? (state.shells.get(scopedThreadKey(ref)) ?? null) : null) as never,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  let cachedAtom: ReturnType<typeof Atom.make<Map<ThreadId, { readonly title: string }>>> | null =
    null;
  let cachedMap: Map<ThreadId, { readonly title: string }> | null = null;
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      environmentThreadIndexAtom: (() => {
        if (!cachedAtom || cachedMap !== state.threadTitles) {
          cachedMap = state.threadTitles;
          cachedAtom = Atom.make(state.threadTitles);
        }
        return cachedAtom;
      }) as never,
    },
  };
});

import { render } from "../../../test/render";
import type { TimelineEntry } from "../../session-logic";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { TimelineRowCtx, type TimelineRowSharedState } from "../chat/timelineRowContext";
import { InboxAgentExchangeTimelineRow, useInboxAgentExchangeRows } from "./InboxAgentExchangeRow";

const environmentId = EnvironmentId.make("local");
const inboxId = ThreadId.make("inbox-thread-1");
const senderId = ThreadId.make("sender-thread-1");
const targetId = ThreadId.make("target-thread-1");
const threadKey = scopedThreadKey({ environmentId, threadId: inboxId });

function makeInboxShell(isInbox: boolean) {
  const base = makeThreadProjectionFixture().thread;
  return {
    source: {
      ...base,
      id: inboxId,
      projectId: ProjectId.make("project-1"),
      title: isInbox ? "Inbox" : "Normal thread",
      createdBy: isInbox ? ("system" as const) : ("user" as const),
      creationSource: isInbox ? ("server" as const) : ("web" as const),
      lineage: {
        ...base.lineage,
        parentThreadId: null,
        sideChat: false,
      },
      deletedAt: null,
    },
  };
}

function makeFixtureRows(): {
  readonly rows: MessagesTimelineRow[];
  readonly entries: ReadonlyArray<TimelineEntry>;
} {
  const runId = RunId.make("run-1");
  const now = DateTime.makeUnsafe("2026-12-06T12:00:00.000Z");
  const userMessage = {
    id: MessageId.make("msg-user-1"),
    role: "user" as const,
    text: "Please tell the release thread that checks passed.",
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
    runId,
    streaming: false,
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
    senderThreadId: senderId,
    senderTitle: "Worker thread",
  };
  const sendItem: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
    id: TurnItemId.make("item-send-1"),
    threadId: inboxId,
    runId,
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_thread_send",
    title: "Send message to thread",
    input: { threadId: targetId, message: "Checks passed." },
    output: { threadId: targetId },
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  const assistantMessage = {
    id: MessageId.make("msg-assistant-1"),
    role: "assistant" as const,
    text: "Forwarded to the release thread.",
    createdAt: "2026-12-06T12:00:02.000Z",
    updatedAt: "2026-12-06T12:00:02.000Z",
    completedAt: "2026-12-06T12:00:02.000Z",
    runId,
    streaming: false,
  };

  const entries: ReadonlyArray<TimelineEntry> = [
    {
      id: userMessage.id,
      kind: "message",
      createdAt: userMessage.createdAt,
      message: userMessage,
    },
    {
      id: sendItem.id,
      kind: "work",
      createdAt: "2026-12-06T12:00:01.000Z",
      entry: {
        id: sendItem.id,
        createdAt: "2026-12-06T12:00:01.000Z",
        label: "Send message",
        tone: "tool",
        runId,
        projectedItem: {
          position: 1,
          visibility: "local",
          sourceThreadId: inboxId,
          sourceItemId: sendItem.id,
          item: sendItem,
        },
      },
    },
    {
      id: assistantMessage.id,
      kind: "message",
      createdAt: assistantMessage.createdAt,
      message: assistantMessage,
    },
  ];

  const rows: MessagesTimelineRow[] = [
    {
      kind: "message",
      id: userMessage.id,
      createdAt: userMessage.createdAt,
      message: userMessage,
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: false,
    },
    {
      kind: "message",
      id: assistantMessage.id,
      createdAt: assistantMessage.createdAt,
      message: assistantMessage,
      showAssistantMeta: true,
      showAssistantCopyButton: true,
      assistantCopyStreaming: false,
    },
  ];

  return { rows, entries };
}

function Harness({
  rows: rawRows,
  entries,
}: {
  readonly rows: MessagesTimelineRow[];
  readonly entries: ReadonlyArray<TimelineEntry>;
}) {
  const rows = useInboxAgentExchangeRows(rawRows, {
    threadKey,
    timelineEntries: entries,
    latestRun: null,
    runningRunId: null,
    isWorking: false,
  });

  const ctxValue = {
    activeThreadEnvironmentId: environmentId,
    timestampFormat: "24-hour",
  } as unknown as TimelineRowSharedState;

  return (
    <TimelineRowCtx value={ctxValue}>
      <div>
        {rows.map((row) =>
          row.kind === "inbox-agent-exchange" ? (
            <InboxAgentExchangeTimelineRow key={row.id} row={row} />
          ) : row.kind === "message" ? (
            <div key={row.id} data-testid={`msg-${row.id}`}>
              {row.message.text}
            </div>
          ) : null,
        )}
      </div>
    </TimelineRowCtx>
  );
}

it("collapses quiet Inbox agent turns into a simple expandable box with live thread titles", async () => {
  state.shells.clear();
  state.shells.set(threadKey, makeInboxShell(true));
  state.threadTitles = new Map<ThreadId, { readonly title: string }>([
    [targetId, { title: "Release checklist" }],
  ]);

  const fixture = makeFixtureRows();
  await using screen = await render(<Harness rows={fixture.rows} entries={fixture.entries} />);

  const button = screen.getByRole("button", { name: /Sent message to Release checklist/ });
  await expect.element(button).toBeVisible();
  await expect.element(button).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByTestId("msg-msg-user-1")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("msg-msg-assistant-1")).not.toBeInTheDocument();

  await button.click();
  await expect.element(button).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByTestId("msg-msg-user-1")).toBeVisible();
  await expect.element(screen.getByTestId("msg-msg-assistant-1")).toBeVisible();

  await button.click();
  await expect.element(button).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByTestId("msg-msg-user-1")).not.toBeInTheDocument();
});

it("leaves non-Inbox threads untouched", async () => {
  state.shells.clear();
  state.shells.set(threadKey, makeInboxShell(false));

  const fixture = makeFixtureRows();
  await using screen = await render(<Harness rows={fixture.rows} entries={fixture.entries} />);

  await expect.element(screen.getByTestId("msg-msg-user-1")).toBeVisible();
  await expect.element(screen.getByTestId("msg-msg-assistant-1")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
