import {
  codexFallbackId,
  isCodexAccount,
  isCodexFallbackTarget,
  ProviderInstanceId,
  ServerSettingsError,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export const CODEX_FAILOVER_PREFIX = "codex-api-failover:";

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
