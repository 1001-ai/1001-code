import {
  codexFallbackId,
  CommandId,
  isCodexAccount,
  isCodexFallbackTarget,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { canResumeCodexLimit, CODEX_FAILOVER_PREFIX } from "../provider/codexFallback.ts";
import {
  classifyCodexManagedError,
  isCodexUsageLimitMessage,
} from "../provider/CodexManagedErrors.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

function confirmedLimit(thread: OrchestrationV2ThreadShell, source: ServerProvider) {
  if (
    thread.lastErrorCode === "usageLimitExceeded" ||
    classifyCodexManagedError(thread.lastErrorCode)?.usageLimit ||
    isCodexUsageLimitMessage(thread.lastError ?? "")
  )
    return true;
  // A stalled HTTP 429 can be transient. Only a fresh exhausted allowance justifies billing.
  const limits = source.usageLimits;
  if (!limits || limits.unavailable || limits.needsUsageAccess) return false;
  const checkedAt = Date.parse(limits.checkedAt);
  return (
    checkedAt >= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) &&
    limits.windows.some(
      (window) =>
        window.usedPercent >= 100 && (!window.resetsAt || Date.parse(window.resetsAt) > checkedAt),
    )
  );
}

export function codexFailoverCommand(
  thread: OrchestrationV2ThreadShell,
  run: OrchestrationV2Run,
  settings: ServerSettings,
  source: ServerProvider,
  target: ServerProvider,
  now: DateTime.Utc,
) {
  const sourceId = run.providerInstanceId;
  const targetId = target.instanceId;
  if (
    run.status !== "failed" ||
    run.userMessageId.startsWith(CODEX_FAILOVER_PREFIX) ||
    thread.status !== "failed" ||
    thread.latestRunId !== run.id ||
    !canResumeCodexLimit(thread, settings, targetId, now) ||
    !confirmedLimit(thread, source) ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    thread.providerInstanceId !== sourceId ||
    source.instanceId !== sourceId ||
    !isCodexAccount(source, "chatgpt") ||
    !isCodexAccount(target, "apiKey")
  )
    return null;
  const identity = `${CODEX_FAILOVER_PREFIX}${thread.id}:${run.id}`;
  return {
    type: "message.dispatch",
    threadId: thread.id,
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    manualContinuationOfRunId: run.id,
    modelSelection: { ...thread.modelSelection, instanceId: targetId },
    text: "",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  } as const;
}

// Only new failures can spend money. Enabling fallback must never revive old limited threads.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* Settings.ServerSettingsService;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const recoveries = yield* FiberMap.make<ThreadId>();
    const recover = Effect.fn("CodexFailoverWorker.recover")(function* (run: OrchestrationV2Run) {
      const current = yield* settings.getSettings;
      const sourceId = run.providerInstanceId;
      const targetId = codexFallbackId(current.providerInstances[sourceId]);
      if (!isCodexFallbackTarget(current.providerInstances, sourceId, targetId)) return;
      const thread = yield* orchestrator.getThreadShell(run.threadId);
      if (!thread || !canResumeCodexLimit(thread, current, targetId, yield* DateTime.now)) return;
      const source = yield* registry.getInstance(sourceId);
      const target = yield* registry.getInstance(targetId);
      if (!source?.enabled || !target?.enabled) return;
      const [sourceAccount, targetAccount] = yield* Effect.all(
        [source.snapshot.refresh, target.snapshot.refresh],
        { concurrency: 2 },
      );
      const latest = yield* orchestrator.getThreadShell(run.threadId);
      if (!latest) return;
      const command = codexFailoverCommand(
        latest,
        run,
        yield* settings.getSettings,
        sourceAccount,
        targetAccount,
        yield* DateTime.now,
      );
      if (command) yield* threads.dispatch(command);
    });
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? FiberMap.run(
              recoveries,
              event.threadId,
              recover(event.payload).pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("Codex failover skipped", { runId: event.payload.id }),
                ),
              ),
            )
          : Effect.void,
      ),
    );
  }),
);
