import {
  codexFallbackId,
  isCodexAccount,
  isCodexFallbackTarget,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ServerSettingsError,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export const CODEX_FAILOVER_PREFIX = "codex-api-failover:";

export function canResumeCodexLimit(
  thread: OrchestrationV2ThreadShell,
  settings: ServerSettings,
  targetId: ProviderInstanceId | undefined,
  now: DateTime.Utc,
) {
  const sourceId = thread.providerInstanceId;
  const reset = thread.usageLimitResetAt;
  return (
    thread.lastErrorClass === "usage_limit" &&
    !thread.latestRunStopRequested &&
    !(thread.limitRecovery?.runId === thread.latestRunId && !thread.limitRecovery?.autoResume) &&
    (thread.snoozedUntil == null || !DateTime.isGreaterThan(thread.snoozedUntil, now)) &&
    // Honor automatic snooze even before the timed recovery worker has armed it.
    !(settings.snoozeLimitedThreads && reset && Date.parse(reset) > DateTime.toEpochMillis(now)) &&
    targetId === codexFallbackId(settings.providerInstances[sourceId]) &&
    isCodexFallbackTarget(settings.providerInstances, sourceId, targetId) &&
    resolveProjectProviderInstanceEnabled(settings, thread.projectId, sourceId) &&
    resolveProjectProviderInstanceEnabled(settings, thread.projectId, targetId)
  );
}

export const validateCodexFallbacks = Effect.fn("ServerSettings.validateCodexFallbacks")(function* (
  current: ServerSettings,
  next: ServerSettings,
  providers: ReadonlyArray<ServerProvider> = [],
) {
  for (const [id, source] of Object.entries(next.providerInstances)) {
    const target = codexFallbackId(source);
    if (target === undefined) continue;
    const sourceId = ProviderInstanceId.make(id);
    const changed = target !== codexFallbackId(current.providerInstances[sourceId]);
    // Do not block unrelated writes when an account signs out or a file contains a stale link.
    if (!changed && !isCodexFallbackTarget(current.providerInstances, sourceId, target)) continue;
    if (
      !isCodexFallbackTarget(next.providerInstances, sourceId, target) ||
      (changed &&
        (!isCodexAccount(
          providers.find((p) => p.instanceId === sourceId),
          "chatgpt",
        ) ||
          !isCodexAccount(
            providers.find((p) => p.instanceId === target),
            "apiKey",
          )))
    ) {
      return yield* new ServerSettingsError({
        operation: "configure-codex-fallback",
        settingsPath: "providerInstances",
        providerInstanceId: sourceId,
      });
    }
  }
});
