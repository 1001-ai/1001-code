import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  ThreadId,
  inboxAgentDigestOf,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as InboxWakeWatch from "./InboxWakeWatch.ts";
import { replaceInboxThreads } from "./inboxAgentThreads.ts";
import {
  INBOX_WAKE_BATCH_MS,
  INBOX_WAKE_CREATED_BY,
  INBOX_WAKE_CREATION_SOURCE,
  INBOX_WAKE_MARKER,
} from "./inboxAgentWake.ts";

const ENV = EnvironmentId.make("env-local");
const PROJECT = ProjectId.make("project-acme");
const INBOX = ThreadId.make("inbox-watch-1");
const MINUTE = 60_000;
const START = 100 * 60 * MINUTE;
const at = (ms: number) => DateTime.makeUnsafe(ms);
const iso = (ms: number) => DateTime.formatIso(at(ms));

type MessageDispatch = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

const inboxShell = (
  fields: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(INBOX, { activeRunId: null }),
  projectId: PROJECT,
  title: "Inbox",
  status: "idle",
  createdBy: "system",
  creationSource: "server",
  createdAt: at(START - MINUTE),
  latestUserAuthoredMessageAt: null,
  ...fields,
});

const workerShell = (
  id: ThreadId,
  fields: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id, { activeRunId: null }),
  projectId: PROJECT,
  title: "Auth research",
  status: "completed",
  latestRunId: RunId.make("run-1"),
  latestRunCompletedAt: at(START + 10_000),
  lastVisitedAt: at(START),
  openQuestionsAt: null,
  pendingRuntimeRequest: null,
  pullRequests: [],
  ...fields,
});

const assistantMessage = (
  threadId: ThreadId,
  runId: RunId,
  text: string,
  createdAtMs: number,
): OrchestrationV2ConversationMessage =>
  ({
    id: MessageId.make(`msg-${threadId}-${runId}`),
    threadId,
    runId,
    role: "assistant",
    text,
    streaming: false,
    createdAt: at(createdAtMs),
    updatedAt: at(createdAtMs),
  }) as unknown as OrchestrationV2ConversationMessage;

const withWatch = <A, E>(
  test: (fixture: {
    readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
    readonly messagesByThread: Map<ThreadId, Array<OrchestrationV2ConversationMessage>>;
    readonly events: Queue.Queue<OrchestrationV2DomainEvent>;
    readonly dispatches: Array<MessageDispatch>;
    readonly advance: (ms: number) => Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      replaceInboxThreads(new Map([[PROJECT, INBOX]]));
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([[INBOX, inboxShell()]]);
      const messagesByThread = new Map<ThreadId, Array<OrchestrationV2ConversationMessage>>();
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const dispatches: Array<MessageDispatch> = [];
      const dependencies = Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir,
        } as ServerConfig.ServerConfig["Service"]),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedNone,
        }),
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: () => Effect.die("unused"),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.die("unused"),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(events),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.sync(() => shells.get(threadId) ?? null),
          getShellSnapshot: (query) =>
            Effect.sync(() => {
              const all = [...shells.values()];
              const filtered =
                query?.threadIds !== undefined
                  ? all.filter((shell) => query.threadIds!.includes(shell.id))
                  : query?.projectId !== undefined
                    ? all.filter((shell) => shell.projectId === query.projectId)
                    : all;
              return { threads: filtered } as never;
            }),
          getThreadRecords: (threadId, _kinds, options) =>
            Effect.sync(() => {
              const list = messagesByThread.get(threadId) ?? [];
              const filtered = list.filter(
                (message) =>
                  (options?.messageRoles === undefined ||
                    options.messageRoles.includes(message.role)) &&
                  (options?.messageRunIds === undefined ||
                    (message.runId != null && options.messageRunIds.includes(message.runId))),
              );
              return { messages: filtered } as never;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return undefined as never;
            }),
        }),
        NodeServices.layer,
      );
      yield* Layer.build(InboxWakeWatch.layer.pipe(Layer.provide(dependencies)));
      // Let the forked watcher subscribe to the event stream before emitting events.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const advance = (ms: number) =>
        Effect.gen(function* () {
          // Step in 30s increments so Stream.tick fires each tick deterministically.
          const step = 30_000;
          let remaining = ms;
          while (remaining > 0) {
            const delta = Math.min(step, remaining);
            yield* TestClock.adjust(Duration.millis(delta));
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            remaining -= delta;
          }
        });
      return yield* test({ shells, messagesByThread, events, dispatches, advance });
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("wakes the Inbox once with the finished run's summary and newly linked open PR", () =>
  withWatch(({ shells, messagesByThread, events, dispatches, advance }) =>
    Effect.gen(function* () {
      // Clear the startup check tick first so firstSeen is driven by our event.
      yield* advance(INBOX_WAKE_BATCH_MS + 30_000);
      expect(dispatches).toHaveLength(0);

      const workerId = ThreadId.make("thread-auth");
      const runId = RunId.make("run-auth-1");
      const completedAtMs = START + INBOX_WAKE_BATCH_MS + 35_000;
      shells.set(
        workerId,
        workerShell(workerId, {
          title: "Auth research",
          latestRunId: runId,
          latestRunCompletedAt: at(completedAtMs),
          pullRequests: [
            {
              url: "https://github.com/acme/app/pull/88",
              source: "agent",
              linkedAt: iso(completedAtMs - 1_000),
              snapshot: {
                state: "open",
                title: "Fix OAuth retry loop",
                syncedAt: iso(completedAtMs - 1_000),
              },
            } as never,
          ],
        }),
      );
      messagesByThread.set(workerId, [
        assistantMessage(
          workerId,
          runId,
          "## Compared OAuth PKCE vs device flow\nPKCE is simpler and works offline.",
          completedAtMs - 500,
        ),
      ]);

      yield* Queue.offer(events, {
        type: "run.updated",
        threadId: workerId,
        occurredAt: at(completedAtMs),
        payload: { id: runId, status: "completed" },
      } as unknown as OrchestrationV2DomainEvent);

      yield* advance(INBOX_WAKE_BATCH_MS + 60_000);

      expect(dispatches).toHaveLength(1);
      const wake = dispatches[0]!;
      expect(wake.threadId).toBe(INBOX);
      expect(wake.createdBy).toBe(INBOX_WAKE_CREATED_BY);
      expect(wake.creationSource).toBe(INBOX_WAKE_CREATION_SOURCE);
      expect(wake.text).toBe(
        [
          `${INBOX_WAKE_MARKER} 1 change in this project's threads:`,
          "- Finished: [Auth research](t3-thread://v2/env-local/thread-auth): Compared OAuth PKCE vs device flow (https://github.com/acme/app/pull/88)",
        ].join("\n"),
      );
      expect(inboxAgentDigestOf(wake.context)?.entries.some((e) => e.kind === "run-finished")).toBe(
        true,
      );

      // No duplicate wake on subsequent ticks for the same run.
      yield* advance(INBOX_WAKE_BATCH_MS + 60_000);
      expect(dispatches).toHaveLength(1);
    }),
  ),
);

it.effect("does not wake when a finished run has no answer and no newly linked PR", () =>
  withWatch(({ shells, messagesByThread, events, dispatches, advance }) =>
    Effect.gen(function* () {
      yield* advance(INBOX_WAKE_BATCH_MS + 30_000);

      const workerId = ThreadId.make("thread-silent");
      const runId = RunId.make("run-silent-1");
      const completedAtMs = START + INBOX_WAKE_BATCH_MS + 35_000;
      shells.set(
        workerId,
        workerShell(workerId, {
          title: "Silent worker",
          latestRunId: runId,
          latestRunCompletedAt: at(completedAtMs),
        }),
      );
      messagesByThread.set(workerId, [assistantMessage(workerId, runId, "   \n", completedAtMs)]);

      yield* Queue.offer(events, {
        type: "run.updated",
        threadId: workerId,
        occurredAt: at(completedAtMs),
        payload: { id: runId, status: "completed" },
      } as unknown as OrchestrationV2DomainEvent);

      yield* advance(INBOX_WAKE_BATCH_MS + 60_000);
      expect(dispatches).toHaveLength(0);
    }),
  ),
);

it.effect("does not wake for a finished run the Inbox already read via t3_thread_read", () =>
  withWatch(({ shells, messagesByThread, events, dispatches, advance }) =>
    Effect.gen(function* () {
      yield* advance(INBOX_WAKE_BATCH_MS + 30_000);

      const workerId = ThreadId.make("thread-search");
      const runId = RunId.make("run-search-2");
      const completedAtMs = START + INBOX_WAKE_BATCH_MS + 35_000;
      shells.set(
        workerId,
        workerShell(workerId, {
          title: "Search index",
          latestRunId: runId,
          latestRunCompletedAt: at(completedAtMs),
        }),
      );
      messagesByThread.set(workerId, [
        assistantMessage(workerId, runId, "Indexed 48,210 documents.", completedAtMs - 100),
      ]);

      yield* Queue.offer(events, {
        type: "run.updated",
        threadId: workerId,
        occurredAt: at(completedAtMs),
        payload: { id: runId, status: "completed" },
      } as unknown as OrchestrationV2DomainEvent);

      // The Inbox reads the thread right after it finishes (as in t3_thread_send + wait + read).
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        threadId: INBOX,
        occurredAt: at(completedAtMs + 1_000),
        payload: {
          id: "item-read-1",
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__t3-code__t3_thread_read",
          input: { threadId: workerId },
        },
      } as unknown as OrchestrationV2DomainEvent);

      yield* advance(INBOX_WAKE_BATCH_MS + 60_000);
      expect(dispatches).toHaveLength(0);
    }),
  ),
);
