import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  visibleTurnItems: [] as OrchestrationV2ProjectedTurnItem[],
  threadIndexAtom: null as unknown as Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>,
  archivedThreads: [] as OrchestrationV2ThreadShell[],
  threadTitles: {} as Record<string, string>,
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  interruptCalls: [] as Array<{ environmentId: EnvironmentId; input: unknown }>,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useTimelineVisibleTurnItems: (() => state.visibleTurnItems) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useProjects: (() => []) as never,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      environmentThreadIndexAtom: (() => state.threadIndexAtom) as never,
    },
  };
});

vi.mock(import("../../state/environments"), () => ({
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentProviders: () => state.providers,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const emptySettings = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (() => emptySettings) as never,
    },
  };
});

vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "local", snapshot: { threads: state.archivedThreads } }],
    error: null,
    isLoading: false,
    refresh: () => {},
  })) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : { data: state.threadTitles, isSuccess: true, isPending: false }) as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async (args: { environmentId: EnvironmentId; input: unknown }) => {
    state.interruptCalls.push(args);
    return AsyncResult.success(undefined);
  }) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadDetailsLaunchedThreads } from "./ThreadDetailsLaunchedThreads";

const environmentId = EnvironmentId.make("local");
const inboxId = ThreadId.make("inbox-thread");
const activeChildId = ThreadId.make("launched-active");
const doneChildId = ThreadId.make("launched-done");
const activeRunId = RunId.make("active-child-run");

function makeShell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell {
  const base = makeThreadProjectionFixture().thread;
  return {
    ...base,
    id,
    projectId: ProjectId.make("project-1"),
    providerInstanceId: ProviderInstanceId.make("claude-default"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude-default"),
      model: "claude-sonnet-4-5",
    },
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  };
}

function makeLaunchRow(
  position: number,
  targetThreadId: ThreadId,
  title: string,
  iso: string,
): OrchestrationV2ProjectedTurnItem {
  const ts = DateTime.makeUnsafe(iso);
  return {
    position,
    visibility: "local",
    sourceThreadId: inboxId,
    sourceItemId: TurnItemId.make(`launch-${position}`),
    item: {
      id: TurnItemId.make(`launch-${position}`),
      threadId: inboxId,
      runId: RunId.make("inbox-run-1"),
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position + 1,
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_thread_launch",
      title: "Launch a project thread",
      input: { title },
      output: { threadId: targetThreadId },
      status: "completed",
      startedAt: ts,
      completedAt: ts,
      updatedAt: ts,
    },
  };
}

it("shows active launched threads at the top, collapses finished ones, opens in side panel or full page, and stops active runs", async () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.interruptCalls = [];
  state.archivedThreads = [];
  state.threadTitles = {};
  state.providers = new Map();

  const activeShell = makeShell(activeChildId, {
    title: "Refactor auth flow",
    status: "running",
    activityRunStatus: "running",
    activityRunStartedAt: DateTime.makeUnsafe("2026-12-06T00:01:00.000Z"),
    activeRunId,
  });
  const doneShell = makeShell(doneChildId, {
    title: "Fix sidebar badge",
    status: "completed",
    activityRunStatus: null,
    activeRunId: null,
    latestRunStartedAt: DateTime.makeUnsafe("2026-12-06T00:00:00.000Z"),
    latestRunCompletedAt: DateTime.makeUnsafe("2026-12-06T00:00:30.000Z"),
  });

  state.threadIndexAtom = Atom.make(
    new Map<ThreadId, OrchestrationV2ThreadShell>([
      [activeChildId, activeShell],
      [doneChildId, doneShell],
    ]),
  );
  state.visibleTurnItems = [
    makeLaunchRow(0, doneChildId, "Fix sidebar badge", "2026-12-06T00:00:00.000Z"),
    makeLaunchRow(1, activeChildId, "Refactor auth flow", "2026-12-06T00:01:00.000Z"),
  ];

  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadDetailsLaunchedThreads environmentId={environmentId} threadId={inboxId} />
    </ToastProvider>,
    { router: `/local/${inboxId}` },
  );

  // Active thread is immediately visible; finished thread is collapsed under Previous launched threads.
  const activeRow = screen.getByRole("button", { name: /^Refactor auth flow/ });
  await expect.element(activeRow).toBeVisible();
  await expect.element(screen.getByText("Launched threads · 1 running")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Fix sidebar badge/ }))
    .not.toBeInTheDocument();

  // Clicking opens the launched thread in the side panel beside the Inbox.
  const panelRef = scopeThreadRef(environmentId, inboxId);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await activeRow.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: `thread:${activeChildId}`,
    surfaces: [{ kind: "thread", threadId: activeChildId }],
  });
  expect(screen.router?.state.location.pathname).toBe(`/local/${inboxId}`);

  // Expanding Previous launched threads reveals the finished thread; modifier-click navigates to full page.
  await screen.getByRole("button", { name: /Previous launched threads/ }).click();
  const doneRow = screen.getByRole("button", { name: /Fix sidebar badge/ });
  await expect.element(doneRow).toBeVisible();
  await doneRow.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(`/local/${doneChildId}`);
  });

  // Stopping the active launched thread dispatches interruptTurn with its activeRunId.
  await activeRow.hover();
  await screen.getByRole("button", { name: "Stop Refactor auth flow" }).click();
  expect(state.interruptCalls).toEqual([
    {
      environmentId,
      input: { threadId: activeChildId, runId: activeRunId },
    },
  ]);
});
