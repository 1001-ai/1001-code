import {
  ProviderDriverKind,
  ProviderSetupError,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { codexInstanceShadowPath } from "./CodexManagedHome.ts";
import * as ServerSettings from "../serverSettings.ts";
import { materializeCodexShadowHome, type CodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import type * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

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
  const isolate = Effect.fn("CodexLoginIsolation.isolate")(
    function* (
      operation: "start" | "logout",
      beforeSave: Effect.Effect<void, ProviderSetupError> = Effect.void,
    ) {
      yield* materializeCodexShadowHome({
        ...layout,
        mode: "authOverlay",
        effectiveHomePath: shadowHomePath,
      });
      // Codex treats an empty JSON object as a login. Leave auth.json absent until sign-in.
      if (yield* fs.exists(path.join(shadowHomePath, "auth.json"))) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: "The shadow home already has a login. Choose an empty shadow home in Settings.",
        });
      }
      yield* beforeSave;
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
          operation,
          detail: "Codex settings changed. Refresh and try again.",
        });
      }
    },
    (effect, operation) =>
      effect.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.mapError((cause) =>
          cause._tag === "ProviderSetupError"
            ? cause
            : new ProviderSetupError({
                instanceId,
                operation,
                detail: "Could not isolate the Codex login. The shared login is unchanged.",
                cause,
              }),
        ),
      ),
  );
  return { loginScope: "shared" as const, isolate };
});

export const isolateAuthBeforeStart = Effect.fn("CodexLoginIsolation.isolateAuthBeforeStart")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly previous: ProviderAuthController;
    readonly registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
    readonly stopSessions: Effect.Effect<void, ProviderSetupError>;
  }) {
    const isolate = input.previous.isolateForStart;
    if (!isolate) return input.previous;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribe before saving settings so a fast registry reload cannot be missed.
        const changes = yield* input.registry.subscribeChanges;
        yield* isolate(input.stopSessions);
        const resolveReplacement = Effect.gen(function* () {
          const instance = yield* input.registry.getInstance(input.instanceId);
          if (
            instance?.auth &&
            instance.auth !== input.previous &&
            !instance.auth.isolateForStart
          ) {
            return instance.auth;
          }
          if (!instance) {
            const unavailable = yield* input.registry.listUnavailable;
            if (unavailable.some((provider) => provider.instanceId === input.instanceId)) {
              return yield* new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "start",
                detail: "Could not reload Codex with its isolated login. Refresh and try again.",
              });
            }
          }
          return undefined;
        });
        const ready = yield* resolveReplacement;
        if (ready) return ready;
        return yield* Stream.fromSubscription(changes).pipe(
          Stream.mapEffect(() => resolveReplacement),
          Stream.filter((auth): auth is ProviderAuthController => auth !== undefined),
          Stream.runHead,
          Effect.flatMap((next) =>
            Effect.fromOption(next).pipe(
              Effect.mapError(
                () =>
                  new ProviderSetupError({
                    instanceId: input.instanceId,
                    operation: "start",
                    detail: "This provider instance is no longer available.",
                  }),
              ),
            ),
          ),
        );
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "start",
              detail: "Codex did not finish switching logins in time. Try again.",
            }),
          ),
      }),
    );
  },
);
