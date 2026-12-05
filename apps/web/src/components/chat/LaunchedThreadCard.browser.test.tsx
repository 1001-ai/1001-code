import "~/index.css";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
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
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: ((ref: ScopedThreadRef | null) =>
    ref ? (state.shells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useThreadShell: ((ref: ScopedThreadRef | null) =>
    ref ? (state.shells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useProject: (() => null) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const emptyProviders = Atom.make([]);
  const emptySettings = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => emptyProviders) as never,
      settingsValueAtom: (() => emptySettings) as never,
    },
  };
});

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import { LaunchedThreadCard } from "./LaunchedThreadCard";

const environmentId = EnvironmentId.make("local");
const inboxId = ThreadId.make("inbox-thread");
const launchedId = ThreadId.make("launched-thread-1");

function makeLaunchItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  const now = DateTime.makeUnsafe("2026-12-06T00:00:00.000Z");
  return {
    id: TurnItemId.make("launch-item-1"),
    threadId: inboxId,
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_thread_launch",
    title: "Launch a project thread",
    input: { title: "Fallback title" },
    output: { threadId: launchedId },
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

it("renders live title, assistant summary, and passes side-thread click intents", async () => {
  state.shells.clear();
  const base = makeThreadProjectionFixture().thread;
  state.shells.set(`${environmentId}/${launchedId}`, {
    source: {
      ...base,
      id: launchedId,
      projectId: ProjectId.make("project-1"),
      title: "Fix login timeout",
      providerInstanceId: ProviderInstanceId.make("claude-default"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude-default"),
        model: "claude-sonnet-4-5",
      },
      status: "completed",
      activityRunStatus: null,
      activeRunId: null,
      latestRunStartedAt: DateTime.makeUnsafe("2026-12-06T00:00:00.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-06T00:00:45.000Z"),
      latestVisibleMessage: {
        id: MessageId.make("msg-1"),
        role: "assistant",
        text: "Patched the OAuth callback timeout.",
        updatedAt: DateTime.makeUnsafe("2026-12-06T00:00:45.000Z"),
      },
      deletedAt: null,
    },
  });

  const onOpenThread = vi.fn();
  await using screen = await render(
    <TooltipProvider>
      <LaunchedThreadCard
        environmentId={environmentId}
        item={makeLaunchItem()}
        onOpenThread={onOpenThread}
      />
    </TooltipProvider>,
  );

  const card = screen.getByRole("button", { name: "Open Fix login timeout" });
  await expect.element(card).toBeVisible();
  await expect.element(screen.getByText("Patched the OAuth callback timeout.")).toBeVisible();

  await card.click();
  expect(onOpenThread).toHaveBeenLastCalledWith(launchedId, undefined, "primary");

  await card.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  expect(onOpenThread).toHaveBeenLastCalledWith(launchedId, undefined, "alternate");
});
