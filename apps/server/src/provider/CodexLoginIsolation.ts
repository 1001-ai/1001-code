import {
  ProviderDriverKind,
  ProviderSetupError,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { codexInstanceShadowPath } from "./CodexManagedHome.ts";
import * as ServerSettings from "../serverSettings.ts";
import { materializeCodexShadowHome, type CodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

export const makeCodexLoginIsolation = Effect.fn("CodexLoginIsolation.make")(function* (
  instanceId: ProviderInstanceId,
  stateDir: string,
  layout: CodexHomeLayout,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (layout.mode === "authOverlay") return { loginScope: "isolated" as const };
  if (path.relative(path.resolve(home, ".codex"), layout.sharedHomePath) !== "") return {};

  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const shadowHomePath = codexInstanceShadowPath(path, stateDir, instanceId);
  const isolate = Effect.gen(function* () {
    yield* materializeCodexShadowHome({
      ...layout,
      mode: "authOverlay",
      effectiveHomePath: shadowHomePath,
    });
    // Codex treats an empty JSON object as a login. Leave auth.json absent until sign-in.
    if (yield* fs.exists(path.join(shadowHomePath, "auth.json"))) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "logout",
        detail: "The shadow home already has a login. Choose an empty shadow home in Settings.",
      });
    }
    const saved = yield* settings.updateProviderInstance({
      operation: "modify",
      instanceId,
      modify: (current) => {
        const config = Predicate.isObject(current?.config) ? current.config : {};
        if (
          (current ? current.driver !== "codex" : instanceId !== "codex") ||
          config.setupMode === "managed" ||
          (typeof config.shadowHomePath === "string" && config.shadowHomePath.trim())
        )
          return undefined;
        return {
          ...current,
          driver: ProviderDriverKind.make("codex"),
          config: { ...config, shadowHomePath },
        };
      },
    });
    const updated = saved.providerInstances[instanceId]?.config;
    if (!Predicate.isObject(updated) || updated.shadowHomePath !== shadowHomePath) {
      return yield* new ProviderSetupError({
        instanceId,
        operation: "logout",
        detail: "Codex settings changed. Refresh and try again.",
      });
    }
  }).pipe(
    Effect.provideService(Path.Path, path),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.mapError((cause) =>
      cause._tag === "ProviderSetupError"
        ? cause
        : new ProviderSetupError({
            instanceId,
            operation: "logout",
            detail: "Could not isolate the Codex login. The shared login is unchanged.",
            cause,
          }),
    ),
  );
  return { loginScope: "shared" as const, isolate };
});
