import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  subagentGroupSummary,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { BotIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { memo, use, useState, type ReactNode } from "react";

import { SideThreadsOpenContext, useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { useProject, useQuietThreadShell, useThreadShell } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import {
  launchedThreadCallOf,
  resolveLaunchedThreadLiveState,
  type LaunchedThreadLiveState,
  type LaunchedThreadShellSnapshot,
} from "./launchedThread.logic";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { EnvironmentSubagentAvatar, SubagentElapsed } from "./V2LifecycleRow";
import { WorkLogBlock } from "./WorkLog";

const STATUS_META: Record<
  OrchestrationV2TurnItem["status"],
  { readonly dotClass: string; readonly label: string }
> = {
  pending: { dotClass: "bg-info", label: "Queued" },
  running: { dotClass: "bg-info", label: "Running" },
  waiting: { dotClass: "bg-info", label: "Waiting" },
  idle: { dotClass: "bg-muted-foreground/50", label: "Idle" },
  completed: { dotClass: "bg-success", label: "Completed" },
  failed: { dotClass: "bg-destructive", label: "Failed" },
  cancelled: { dotClass: "bg-muted-foreground/60", label: "Stopped" },
  interrupted: { dotClass: "bg-muted-foreground/60", label: "Stopped" },
};

function FallbackThreadAvatar(props: {
  readonly status?: OrchestrationV2TurnItem["status"] | undefined;
}) {
  return (
    <span
      aria-hidden
      className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted ring-2 ring-background"
    >
      <BotIcon className="size-3.5 text-muted-foreground" />
      {props.status ? (
        <span
          className={cn(
            "absolute -right-px -bottom-px size-2 rounded-full ring-2 ring-background",
            STATUS_META[props.status].dotClass,
          )}
        />
      ) : null}
    </span>
  );
}

function groupTiming(agents: ReadonlyArray<LaunchedThreadLiveState["timing"]>) {
  let startMs: number | null = null;
  let endMs: number | null = null;
  let endUnknown = false;
  for (const agent of agents) {
    if (agent.startedAt !== null) {
      const ms = Date.parse(agent.startedAt);
      if (Number.isFinite(ms)) startMs = startMs === null ? ms : Math.min(startMs, ms);
    }
    if (agent.completedAt !== null) {
      const ms = Date.parse(agent.completedAt);
      if (Number.isFinite(ms)) endMs = endMs === null ? ms : Math.max(endMs, ms);
    } else {
      endUnknown = true;
    }
  }
  const live = agents.some(
    ({ status }) => status === "pending" || status === "running" || status === "waiting",
  );
  return {
    status: live ? ("running" as const) : ("completed" as const),
    startedAt: startMs === null ? null : new Date(startMs).toISOString(),
    completedAt: live || endUnknown || endMs === null ? null : new Date(endMs).toISOString(),
  };
}

/** Inline card for a thread launched via `t3_thread_launch`, styled like a subagent timeline card. */
export function LaunchedThreadCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}) {
  const call = launchedThreadCallOf(props.item);
  const targetRef =
    call?.targetThreadId != null ? scopeThreadRef(props.environmentId, call.targetThreadId) : null;
  const shell = useQuietThreadShell(targetRef)?.source ?? null;
  const trigger = useSideThreadTrigger();
  const canOpen = use(SideThreadsOpenContext);
  if (call === null) return null;

  const live = resolveLaunchedThreadLiveState(call, shell);
  const statusLabel = live.deleted ? "Deleted" : STATUS_META[live.status].label;
  const failed = live.status === "failed";
  const targetThreadId = call.targetThreadId;
  const open =
    !canOpen || targetThreadId === null || live.deleted
      ? null
      : (intent: SideThreadOpenIntent) => props.onOpenThread(targetThreadId, undefined, intent);
  const showElapsed = !live.deleted && deriveSubagentElapsedMs(live.timing, 0) !== null;

  const content = (
    <>
      {live.providerInstanceId !== null ? (
        <EnvironmentSubagentAvatar
          environmentId={props.environmentId}
          providerInstanceId={live.providerInstanceId}
          status={live.status}
        />
      ) : (
        <FallbackThreadAvatar status={live.status} />
      )}
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-xs font-medium text-foreground">{live.title}</span>
        </span>
        <span
          className={cn(
            "block text-2xs leading-relaxed",
            failed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {live.detail === null ? (
            statusLabel
          ) : live.detail.includes("/") && !live.detail.includes(" ") ? (
            <MiddleTruncate value={live.detail} showTitle={false} className="flex" />
          ) : (
            <span className="block truncate">{live.detail}</span>
          )}
        </span>
      </span>
      {live.detail !== null && live.status !== "completed" && !live.deleted ? (
        <span
          className={cn("shrink-0 text-xs", failed ? "text-destructive" : "text-muted-foreground")}
        >
          {statusLabel}
        </span>
      ) : null}
      {showElapsed ? (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          <SubagentElapsed agent={live.timing} />
        </span>
      ) : null}
      {open !== null ? (
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover/subagent:text-foreground"
        />
      ) : null}
    </>
  );

  const className =
    "group/subagent flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left";
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          open === null ? (
            <div
              data-v2-item-type="launched-thread"
              aria-description={statusLabel}
              className={className}
            >
              {content}
            </div>
          ) : (
            <button
              type="button"
              data-v2-item-type="launched-thread"
              aria-label={`Open ${live.title}`}
              aria-description={statusLabel}
              {...trigger(open, { panel: true })}
              className={cn(
                className,
                "cursor-pointer transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              )}
            >
              {content}
            </button>
          )
        }
      />
      <ThreadHoverCardPopup>
        <LaunchedThreadHoverContent
          parentRef={scopeThreadRef(props.environmentId, props.item.threadId)}
          live={live}
          shell={shell}
          elapsed={showElapsed ? <AgentElapsed agent={live.timing} /> : null}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}

function LaunchedThreadHoverContent(props: {
  readonly parentRef: ScopedThreadRef;
  readonly live: LaunchedThreadLiveState;
  readonly shell: LaunchedThreadShellSnapshot | null;
  readonly elapsed: ReactNode;
}) {
  const environmentId = props.parentRef.environmentId;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const parent = useThreadShell(props.parentRef)?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(
    props.shell ? scopeProjectRef(environmentId, props.shell.projectId) : null,
  );
  if (props.live.providerInstanceId === null) {
    return (
      <ThreadHoverCard title={props.live.title}>
        <div className="text-muted-foreground">
          {props.live.deleted ? "Thread deleted" : STATUS_META[props.live.status].label}
        </div>
      </ThreadHoverCard>
    );
  }
  const provider = providers.find(
    (candidate) => candidate.instanceId === props.live.providerInstanceId,
  );
  return (
    <SubagentTooltipContent
      title={props.live.title}
      model={props.live.model}
      providerInstanceId={props.live.providerInstanceId}
      origin="app_owned"
      modelSelection={props.live.modelSelection}
      provider={provider}
      providers={providers}
      driver={provider?.driver}
      elapsed={props.elapsed}
      status={props.live.status}
      result={props.live.result}
      progress={props.live.progress}
      parentThread={parent}
      childThread={props.shell ?? undefined}
      parentProject={parentProject ?? undefined}
      childProject={childProject ?? undefined}
    />
  );
}

/** Collapsible group for consecutive `t3_thread_launch` calls in one turn, matching `V2SubagentGroup`. */
export const LaunchedThreadGroup = memo(function LaunchedThreadGroup({
  row,
}: {
  readonly row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();
  const groupId = `launched-thread-group:${row.id}`;
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(groupId),
  );
  const members = (row.subagents ?? [row.projectedItem]).flatMap(({ item }) =>
    item.type === "dynamic_tool" && launchedThreadCallOf(item) !== null ? [item] : [],
  );
  const threadIndex = useAtomValue(
    environmentThreadShells.environmentThreadIndexAtom(ctx.activeThreadEnvironmentId),
  );
  const resolved = members.flatMap((item) => {
    const call = launchedThreadCallOf(item);
    if (call === null) return [];
    const shell =
      call.targetThreadId === null ? null : (threadIndex.get(call.targetThreadId) ?? null);
    return [{ item, live: resolveLaunchedThreadLiveState(call, shell) }];
  });
  const summary = subagentGroupSummary(
    resolved.map(({ live }) => ({ status: live.status })),
    m,
  );
  const label = `${resolved.length} launched threads`;
  const statusSummary = summarizeSubagentStatuses(
    resolved.map(({ live }) => live.status),
    m,
  );
  const timing = groupTiming(resolved.map(({ live }) => live.timing));
  const showElapsed = deriveSubagentElapsedMs(timing, 0) !== null;
  const toggleExpanded = (open: boolean) => {
    ctx.onToggleWorkEntry(row.id);
    if (open) ctx.workGroupViewState.expandedEntries.add(groupId);
    else ctx.workGroupViewState.expandedEntries.delete(groupId);
    setExpanded(open);
  };

  return (
    <WorkLogBlock continues={row.continuesWorkLog}>
      <Collapsible open={expanded} onOpenChange={toggleExpanded} data-launched-thread-group>
        <CollapsibleTrigger
          aria-label={label}
          aria-description={statusSummary}
          className={cn(
            "flex w-full min-w-0 items-center gap-2.5 py-2 pr-3.25 text-left transition-opacity hover:opacity-100",
            expanded || summary.active
              ? "text-foreground opacity-100"
              : "text-muted-foreground opacity-55",
          )}
        >
          <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
            {resolved
              .slice(0, 3)
              .map(({ item, live }) =>
                live.providerInstanceId !== null ? (
                  <EnvironmentSubagentAvatar
                    key={item.id}
                    environmentId={ctx.activeThreadEnvironmentId}
                    providerInstanceId={live.providerInstanceId}
                    status={resolved.length === 1 ? live.status : undefined}
                  />
                ) : (
                  <FallbackThreadAvatar
                    key={item.id}
                    status={resolved.length === 1 ? live.status : undefined}
                  />
                ),
              )}
            {resolved.length > 3 ? (
              <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground ring-2 ring-background">
                +{resolved.length - 3}
              </span>
            ) : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold">{label}</span>
            <span
              className={cn(
                "block truncate text-3xs text-muted-foreground",
                summary.active ? "text-info" : summary.failed && "text-destructive",
              )}
            >
              {statusSummary}
            </span>
          </span>
          {showElapsed ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              <SubagentElapsed agent={timing} />
            </span>
          ) : null}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel animate={false}>
          {expanded ? (
            <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
              {members.map((item) => (
                <LaunchedThreadCard
                  key={item.id}
                  environmentId={ctx.activeThreadEnvironmentId}
                  item={item}
                  onOpenThread={ctx.onOpenThread}
                />
              ))}
            </div>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </WorkLogBlock>
  );
});
