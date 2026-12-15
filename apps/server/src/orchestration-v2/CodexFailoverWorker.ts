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
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { CODEX_FAILOVER_PREFIX } from "../provider/codexFallback.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export function codexFailoverCommand(
  thread: OrchestrationV2ThreadShell,
  run: OrchestrationV2Run,
  settings: ServerSettings,
  source: ServerProvider,
  target: ServerProvider,
) {
  const sourceId = run.providerInstanceId;
  const targetId = codexFallbackId(settings.providerInstances[sourceId]);
  if (
    run.status !== "failed" ||
    run.userMessageId.startsWith(CODEX_FAILOVER_PREFIX) ||
    thread.status !== "failed" ||
    thread.latestRunId !== run.id ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    thread.providerInstanceId !== sourceId ||
    source.instanceId !== sourceId ||
    target.instanceId !== targetId ||
    !isCodexFallbackTarget(settings.providerInstances, sourceId, targetId) ||
    !resolveProjectProviderInstanceEnabled(settings, thread.projectId, sourceId) ||
    !resolveProjectProviderInstanceEnabled(settings, thread.projectId, targetId) ||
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
    const recover = Effect.fn("CodexFailoverWorker.recover")(function* (run: OrchestrationV2Run) {
      const current = yield* settings.getSettings;
      const sourceId = run.providerInstanceId;
      const targetId = codexFallbackId(current.providerInstances[sourceId]);
      if (!isCodexFallbackTarget(current.providerInstances, sourceId, targetId)) return;
      const thread = yield* orchestrator.getThreadShell(run.threadId);
      if (
        !thread ||
        thread.lastErrorClass !== "usage_limit" ||
        (thread.snoozedUntil != null &&
          DateTime.isGreaterThan(thread.snoozedUntil, yield* DateTime.now))
      )
        return;
      const source = yield* registry.getInstance(sourceId);
      const target = yield* registry.getInstance(targetId);
      if (!source?.enabled || !target?.enabled) return;
      const sourceAccount = yield* source.snapshot.getSnapshot;
      if (!isCodexAccount(sourceAccount, "chatgpt")) return;
      // A cached API-key login may have changed outside the application.
      const targetAccount = yield* target.snapshot.refresh;
      const command = codexFailoverCommand(
        thread,
        run,
        yield* settings.getSettings,
        sourceAccount,
        targetAccount,
      );
      if (command) yield* threads.dispatch(command);
    });
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? recover(event.payload).pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Codex failover skipped", { runId: event.payload.id }),
              ),
            )
          : Effect.void,
      ),
    );
  }),
);
