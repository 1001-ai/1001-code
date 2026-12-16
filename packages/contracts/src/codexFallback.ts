import * as Schema from "effect/Schema";
import { ProviderInstanceId, type ProviderInstanceConfig } from "./providerInstance.ts";
import type { ServerProvider } from "./server.ts";
import { resolveProviderInstanceEnabled, type ServerSettings } from "./settings.ts";

const isInstanceId = Schema.is(ProviderInstanceId);

type Account = Pick<ServerProvider, "driver" | "instanceId" | "enabled" | "auth">;

export function codexFallbackId(instance: ProviderInstanceConfig | undefined) {
  const config = instance?.config;
  return instance?.driver === "codex" &&
    config &&
    typeof config === "object" &&
    "fallbackInstanceId" in config
    ? config.fallbackInstanceId
    : undefined;
}

export function isCodexAccount(provider: Account | undefined, type: "chatgpt" | "apiKey") {
  return (
    provider?.driver === "codex" &&
    provider.enabled &&
    provider.auth.status === "authenticated" &&
    provider.auth.type === type &&
    (type !== "apiKey" || provider.auth.usesOpenAiApiKey === true) &&
    provider.auth.endpoint === undefined
  );
}

export function isCodexFallbackTarget(
  instances: ServerSettings["providerInstances"],
  sourceId: ProviderInstanceId,
  targetId: unknown,
): targetId is ProviderInstanceId {
  if (!isInstanceId(targetId) || sourceId === targetId) return false;
  const target = instances[targetId];
  if (target === undefined) return targetId === "codex";
  return (
    target.driver === "codex" &&
    resolveProviderInstanceEnabled(target) &&
    codexFallbackId(target) === undefined &&
    !(
      target.config &&
      typeof target.config === "object" &&
      "setupMode" in target.config &&
      target.config.setupMode === "managed"
    )
  );
}
