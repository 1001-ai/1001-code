import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { BotIcon, ChevronDownIcon, PlusIcon, SquareIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "~/lib/utils";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import {
  useHiddenThreadKeys,
  useProjects,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../ThreadHoverCard";
import { SectionHeaderStatus } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import {
  collectLaunchedThreadCalls,
  partitionLaunchedThreads,
  resolveLaunchedThreadLiveState,
  type CompletedLaunchedThreadCall,
  type LaunchedThreadLiveState,
} from "./launchedThread.logic";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

const INITIAL_COUNT = 6;
const PAGE_COUNT = 12;

const EMPTY_THREAD_INDEX_ATOM = Atom.make<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(
  new Map(),
).pipe(Atom.withLabel("web-launched-threads:empty-index"));

interface ResolvedLaunchedThread {
  readonly call: CompletedLaunchedThreadCall;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly live: LaunchedThreadLiveState;
}

function LaunchedThreadRowList(props: {
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
  readonly children: ReactNode;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const showMore = () => {
    const exhausting = props.hiddenCount <= PAGE_COUNT;
    props.onShowMore();
    if (exhausting) listRef.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <ul
        ref={listRef}
        tabIndex={-1}
        aria-label="Launched threads"
        data-thread-details-tasks
        className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        {props.children}
      </ul>
      {props.hiddenCount > 0 ? (
        <button
          type="button"
          onClick={showMore}
          className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0" />
          Show {Math.min(props.hiddenCount, PAGE_COUNT)} more
        </button>
      ) : null}
    </>
  );
}

function LaunchedThreadGroupSection(props: {
  readonly label: string | null;
  readonly rows: ReadonlyArray<ResolvedLaunchedThread>;
  readonly failedCount: number;
  readonly expanded: boolean;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly children: (rows: ReadonlyArray<ResolvedLaunchedThread>) => ReactNode;
}) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(props.expanded);
  const expanded = props.onExpandedChange ? props.expanded : uncontrolledExpanded;
  const [visibleCount, setVisibleCount] = useState(INITIAL_COUNT);
  const visibleRows = props.rows.slice(0, visibleCount);
  const hiddenCount = props.rows.length - visibleRows.length;
  if (props.rows.length === 0) return null;
  return (
    <div>
      {props.label ? (
        <ThreadDetailsControl
          aria-expanded={expanded}
          onClick={() => {
            const next = !expanded;
            if (props.onExpandedChange) props.onExpandedChange(next);
            else setUncontrolledExpanded(next);
          }}
        >
          <BotIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
            {props.label}
          </span>
          {props.failedCount > 0 ? (
            <SectionHeaderStatus>{props.failedCount} failed</SectionHeaderStatus>
          ) : null}
          {expanded ? null : (
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
              {props.rows.length}
            </span>
          )}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "transition-transform",
              !expanded && "-rotate-90",
            )}
          />
        </ThreadDetailsControl>
      ) : null}
      {expanded ? (
        <LaunchedThreadRowList
          hiddenCount={hiddenCount}
          onShowMore={() => setVisibleCount((count) => count + PAGE_COUNT)}
        >
          {props.children(visibleRows)}
        </LaunchedThreadRowList>
      ) : null}
    </div>
  );
}

/** Threads launched from this conversation via `t3_thread_launch`, styled like Lineage subagents. */
export function ThreadDetailsLaunchedThreads(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const m = useMessages();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const threadScopeKey = scopedThreadKey(ref);
  const visibleTurnItems = useTimelineVisibleTurnItems(ref);
  const calls = collectLaunchedThreadCalls(visibleTurnItems);
  const hasCalls = calls.length > 0;

  const threadIndex = useAtomValue(
    hasCalls
      ? environmentThreadShells.environmentThreadIndexAtom(props.environmentId)
      : EMPTY_THREAD_INDEX_ATOM,
  );
  const hasMissingShell = calls.some((call) => !threadIndex.has(call.targetThreadId));
  const archived = useArchivedThreadSnapshots(hasMissingShell ? [props.environmentId] : []);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const archivedById = new Map((archivedShells ?? []).map((thread) => [thread.id, thread]));

  const unlistedThreadIds = calls
    .filter(
      (call) => !threadIndex.has(call.targetThreadId) && !archivedById.has(call.targetThreadId),
    )
    .map((call) => call.targetThreadId);
  const threadTitles = useEnvironmentQuery(
    unlistedThreadIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId: props.environmentId,
          input: { threadIds: unlistedThreadIds },
        }),
  );
  const resolvedThreadTitles = threadTitles.data ?? {};

  const providersByEnvironment = useEnvironmentProviders();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const hiddenKeys = useHiddenThreadKeys();
  const allProjects = useProjects();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [stoppingId, setStoppingId] = useState<ThreadId | null>(null);
  const [expandedPreviousKey, setExpandedPreviousKey] = useState<string | null>(null);
  const previousExpanded = expandedPreviousKey === threadScopeKey;

  if (!hasCalls) return null;

  const currentThread = threadIndex.get(props.threadId) ?? archivedById.get(props.threadId);
  const providers = providersByEnvironment.get(props.environmentId);
  const derivedProviderEntries = deriveProviderInstanceEntries(providers ?? []);
  const providerEntries = settings
    ? applyProviderInstanceSettings(
        derivedProviderEntries,
        settings,
        currentThread?.projectId ?? null,
      )
    : derivedProviderEntries;
  const projects = allProjects.filter((project) => project.environmentId === props.environmentId);
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);

  const unlistedSet = new Set(unlistedThreadIds);
  const resolved: ResolvedLaunchedThread[] = [];
  for (const call of calls) {
    const targetId = call.targetThreadId;
    if (hiddenKeys.has(threadKey({ environmentId: props.environmentId, threadId: targetId }))) {
      continue;
    }
    const shell = threadIndex.get(targetId) ?? archivedById.get(targetId) ?? null;
    if (shell?.deletedAt != null) continue;
    // Once the title lookup settles, drop threads the server no longer knows (deleted).
    if (
      unlistedSet.has(targetId) &&
      threadTitles.isSuccess &&
      !threadTitles.isPending &&
      !Object.hasOwn(resolvedThreadTitles, targetId)
    ) {
      continue;
    }
    const fallbackTitle = Object.hasOwn(resolvedThreadTitles, targetId)
      ? resolvedThreadTitles[targetId]
      : undefined;
    resolved.push({
      call,
      shell,
      live: resolveLaunchedThreadLiveState(call, shell, { fallbackTitle }),
    });
  }

  if (resolved.length === 0) return null;

  const { active, previous, runningCount, failedPreviousCount } =
    partitionLaunchedThreads(resolved);

  const openLaunchedThread = (targetThreadId: ThreadId, intent: SideThreadOpenIntent) => {
    openSideThread({
      threadRef: scopeThreadRef(props.environmentId, targetThreadId),
      panelRef: ref,
      intent,
      navigate: (threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    });
  };

  const stopThread = async (targetThreadId: ThreadId, runId: RunId) => {
    if (stoppingId !== null) return;
    setStoppingId(targetThreadId);
    const result = await interruptTurn({
      environmentId: props.environmentId,
      input: { threadId: targetThreadId, runId },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: "Could not stop thread" });
    }
  };

  const renderRow = ({ call, shell, live }: ResolvedLaunchedThread) => {
    const targetId = call.targetThreadId;
    const provider =
      live.providerInstanceId === null
        ? undefined
        : providers?.find((entry) => entry.instanceId === live.providerInstanceId);
    const childProject = projects.find((project) => project.id === shell?.projectId);
    const failed = live.status === "failed";
    const activeRunId = shell?.activeRunId ?? null;
    const canStop = live.isActive && activeRunId !== null;
    const showElapsed = !failed && deriveSubagentElapsedMs(live.timing, 0) !== null;
    const trailingVisibilityClass = canStop
      ? "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
      : "";

    return (
      <li key={targetId} className="group relative flex h-8 items-center rounded-lg">
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                {...trigger((intent) => openLaunchedThread(targetId, intent))}
              />
            }
          >
            <ThreadRelationshipIcon
              driver={provider?.driver}
              provider={provider}
              providerEntries={providerEntries}
              fallbackIcon={BotIcon}
              status={live.status}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
                {live.title}
              </span>
            </span>
            {showElapsed ? (
              <span
                className={`shrink-0 text-2xs font-normal tabular-nums text-muted-foreground ${trailingVisibilityClass}`}
              >
                <AgentElapsed agent={live.timing} compact />
              </span>
            ) : (
              <span
                className={`shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`}
              >
                {threadRelationshipStatusLabel(live.status, m)}
              </span>
            )}
          </TooltipTrigger>
          <ThreadHoverCardPopup side="left">
            {live.providerInstanceId !== null ? (
              <SubagentTooltipContent
                title={live.title}
                model={live.model}
                providerInstanceId={live.providerInstanceId}
                origin="app_owned"
                modelSelection={live.modelSelection}
                provider={provider}
                providers={providers}
                driver={provider?.driver}
                elapsed={showElapsed ? <AgentElapsed agent={live.timing} /> : null}
                status={live.status}
                result={live.result}
                progress={live.progress}
                parentThread={currentThread}
                childThread={shell ?? undefined}
                parentProject={currentProject}
                childProject={childProject}
              />
            ) : (
              <ThreadHoverCard title={live.title}>
                <div className="text-muted-foreground">
                  {threadRelationshipStatusLabel(live.status, m)}
                </div>
              </ThreadHoverCard>
            )}
          </ThreadHoverCardPopup>
        </Tooltip>
        {canStop && activeRunId !== null ? (
          <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  tone="destructive"
                  aria-label={`Stop ${live.title}`}
                  disabled={stoppingId !== null}
                  onClick={() => void stopThread(targetId, activeRunId)}
                />
              }
              label="Stop thread"
              side="left"
            >
              {stoppingId === targetId ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <SquareIcon aria-hidden className="size-3 fill-current" />
              )}
            </SharedTooltipTrigger>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <TooltipProvider>
      <ThreadDetailsSection
        headingId="thread-details-launched-threads-heading"
        title={runningCount > 0 ? `Launched threads · ${runningCount} running` : "Launched threads"}
        showHeading={runningCount > 0 || active.length > 0}
        data-thread-launched-threads-panel
      >
        <LaunchedThreadGroupSection
          key={`${threadScopeKey}:active`}
          label={null}
          rows={active}
          failedCount={0}
          expanded
        >
          {(visibleRows) => visibleRows.map(renderRow)}
        </LaunchedThreadGroupSection>
        <LaunchedThreadGroupSection
          key={`${threadScopeKey}:previous`}
          label="Previous launched threads"
          rows={previous}
          failedCount={failedPreviousCount}
          expanded={previousExpanded}
          onExpandedChange={(expanded) => setExpandedPreviousKey(expanded ? threadScopeKey : null)}
        >
          {(visibleRows) => visibleRows.map(renderRow)}
        </LaunchedThreadGroupSection>
      </ThreadDetailsSection>
    </TooltipProvider>
  );
}
