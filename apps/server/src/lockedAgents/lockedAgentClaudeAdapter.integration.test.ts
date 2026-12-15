import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ClaudeSettings,
  EnvironmentId,
  LOCKED_AGENT_TOOL_NAMES,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  INBOX_AGENT_INSTRUCTIONS,
  VOICE_AGENT_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { recordInboxThread } from "../inboxAgent/inboxAgentThreads.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { voiceAgentThread } from "../voiceAgent/voiceAgentThread.ts";

const layerTest = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const resultMessage = (sessionId: string): SDKResultMessage => ({
  type: "result",
  subtype: "success",
  duration_ms: 1,
  duration_api_ms: 1,
  is_error: false,
  num_turns: 1,
  result: "Done.",
  stop_reason: "end_turn",
  total_cost_usd: 0,
  usage: {
    input_tokens: 1,
    output_tokens: 1,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: "",
    iterations: [],
    speed: "standard",
  },
  modelUsage: {},
  permission_denials: [],
  uuid: "00000000-0000-4000-8000-000000000001",
  session_id: sessionId,
});

const DEFAULT_SETTINGS: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({
  enabled: true,
  binaryPath: "",
  homePath: "",
  launchArgs: "--dangerously-skip-permissions --thinking-display summarized",
  customModels: [],
  autoCompactWindow: "",
});

/**
 * Exercises `ClaudeAdapterV2.makeClaudeAdapterV2` -> `openSession` -> `startTurn` -> `openQuery`
 * -> `lockClaudeQueryForLockedAgent` for Inbox, Voice, and ordinary threads (including memory-change
 * resume), catching any upstream sync that drops or reorders the Claude locked-agent hook.
 */
it.effect(
  "applies lockClaudeQueryForLockedAgent inside ClaudeAdapterV2 for Inbox and voice sessions across start and memory-change resume",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-locked-att-",
        });
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-locked-cwd-" });

        const opened: Array<{
          readonly threadId: ThreadId;
          readonly options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions;
          readonly resume: boolean;
        }> = [];
        let sessionCounter = 0;

        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path,
          random,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.sync(() => `claude-native-${++sessionCounter}`),
            open: (input) =>
              Effect.gen(function* () {
                opened.push({
                  threadId: input.threadId,
                  options: input.options,
                  resume: input.resume === true,
                });
                const queue = yield* Queue.unbounded<SDKMessage>();
                const nativeSessionId =
                  input.options.resume ?? input.options.sessionId ?? "claude-native-1";
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () =>
                    Queue.offer(queue, resultMessage(nativeSessionId)).pipe(Effect.asVoid),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  interrupt: Effect.void,
                  stopTask: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.succeed({ contents: [] }),
                  callMcpTool: () => Effect.succeed({ content: [] }),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  close: Queue.shutdown(queue),
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        const projectId = ProjectId.make("project-claude-locked");
        const chatId = ThreadId.make("claude-locked-chat");
        const inboxId = ThreadId.make("claude-locked-inbox");
        const voiceId = ThreadId.make("claude-locked-voice");
        recordInboxThread(projectId, inboxId);

        const chatShell = { ...liveThreadShell(chatId), projectId };
        const now = yield* DateTime.now;
        const modelSelection = {
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-opus-5-5",
        } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });

        const registerMcp = (threadId: ThreadId, providerSessionId: ProviderSessionId) =>
          mcpSessions.set({
            environmentId: EnvironmentId.make("env-claude-locked"),
            threadId,
            providerSessionId,
            providerInstanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            endpoint: "http://127.0.0.1:4040/mcp",
            authorizationHeader: `Bearer ${threadId}`,
            browserToolsAvailable: false,
            tools: {
              servers: [
                {
                  name: "user-extra-mcp",
                  transport: { type: "http", url: "http://127.0.0.1:5050/mcp", headers: [] },
                },
              ],
              disabledSkills: [],
              fingerprint: "user-extra-mcp",
            },
          });

        type OpenedSession = Effect.Success<ReturnType<typeof adapter.openSession>>;
        const runOneTurn = (input: {
          readonly thread: OrchestrationV2AppThread;
          readonly memory?: string;
          readonly ordinal: number;
          readonly session: OpenedSession;
          readonly providerThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"];
        }) =>
          Effect.gen(function* () {
            const done = yield* Queue.unbounded<void>();
            const collector = yield* input.session.events.pipe(
              Stream.runForEach((event) =>
                event.type === "turn.terminal"
                  ? Queue.offer(done, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            yield* input.session.startTurn({
              appThread: input.thread,
              threadId: input.thread.id,
              runId: RunId.make(`run:${input.thread.id}:${input.ordinal}`),
              runOrdinal: input.ordinal,
              providerTurnOrdinal: input.ordinal,
              attemptId: RunAttemptId.make(`attempt:${input.thread.id}:${input.ordinal}`),
              rootNodeId: NodeId.make(`node:${input.thread.id}:${input.ordinal}`),
              providerThread: input.providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make(`msg:${input.thread.id}:${input.ordinal}`),
                text: "Status?",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
              ...(input.memory === undefined ? {} : { memory: input.memory }),
            });
            yield* Queue.take(done);
            yield* Fiber.interrupt(collector);
          });

        const makeAppThread = (
          id: ThreadId,
          providerThreadId: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"]["id"],
          lineage: OrchestrationV2AppThread["lineage"],
        ): OrchestrationV2AppThread => ({
          createdBy: "system",
          creationSource: "server",
          id,
          projectId,
          title: id === inboxId ? "Inbox" : "Thread",
          providerInstanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage,
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        });

        // 1. Inbox thread: initial turn + memory-change resume both stay strictly locked.
        const inboxSessionId = ProviderSessionId.make("ps-inbox");
        yield* registerMcp(inboxId, inboxSessionId);
        const inboxSession = yield* adapter.openSession({
          threadId: inboxId,
          providerSessionId: inboxSessionId,
          modelSelection,
          runtimePolicy,
        });
        const inboxProviderThread = yield* inboxSession.ensureThread({
          threadId: inboxId,
          modelSelection,
          runtimePolicy,
        });
        const inboxAppThread = makeAppThread(inboxId, inboxProviderThread.id, {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: inboxId,
        });
        yield* runOneTurn({
          thread: inboxAppThread,
          memory: "<memory>v1</memory>",
          ordinal: 1,
          session: inboxSession,
          providerThread: inboxProviderThread,
        });
        yield* runOneTurn({
          thread: inboxAppThread,
          memory: "<memory>v2</memory>",
          ordinal: 2,
          session: inboxSession,
          providerThread: inboxProviderThread,
        });

        const inboxOpens = opened.filter((entry) => entry.threadId === inboxId);
        expect(inboxOpens).toHaveLength(2);
        expect(inboxOpens[1]!.options.resume).toBe("claude-native-1");
        for (const [index, entry] of inboxOpens.entries()) {
          expect(entry.options.tools).toEqual([]);
          expect(entry.options.allowedTools).toEqual(
            LOCKED_AGENT_TOOL_NAMES.inbox.map((tool) => `mcp__t3-code__${tool}`),
          );
          expect(entry.options.disallowedTools).toContain("Bash");
          expect(entry.options.permissionMode).toBe("dontAsk");
          expect(entry.options.allowDangerouslySkipPermissions).toBeUndefined();
          expect(entry.options.strictMcpConfig).toBe(true);
          expect(Object.keys(entry.options.mcpServers ?? {})).toEqual(["t3-code"]);
          expect(entry.options.settingSources).toEqual(["user"]);
          expect(entry.options.extraArgs).toEqual({
            "no-chrome": null,
            "thinking-display": "summarized",
          });
          expect(entry.options.systemPrompt).toBe(
            `${INBOX_AGENT_INSTRUCTIONS}\n\n<memory>v${index + 1}</memory>`,
          );
        }

        // 2. Voice agent thread: strictly locked to voice tools with thinking disabled.
        const voiceSessionId = ProviderSessionId.make("ps-voice");
        yield* registerMcp(voiceId, voiceSessionId);
        const voiceSession = yield* adapter.openSession({
          threadId: voiceId,
          providerSessionId: voiceSessionId,
          modelSelection,
          runtimePolicy,
        });
        const voiceProviderThread = yield* voiceSession.ensureThread({
          threadId: voiceId,
          modelSelection,
          runtimePolicy,
        });
        const voiceLineage = voiceAgentThread(
          { ...chatShell, id: voiceId } as never,
          chatId,
          chatShell,
        ).lineage;
        yield* runOneTurn({
          thread: makeAppThread(voiceId, voiceProviderThread.id, voiceLineage),
          memory: "<voice_agent_memories>brief</voice_agent_memories>",
          ordinal: 1,
          session: voiceSession,
          providerThread: voiceProviderThread,
        });

        const voiceOpen = opened.find((entry) => entry.threadId === voiceId);
        expect(voiceOpen).toBeDefined();
        expect(voiceOpen!.options.tools).toEqual([]);
        expect(voiceOpen!.options.allowedTools).toEqual(
          LOCKED_AGENT_TOOL_NAMES.voice.map((tool) => `mcp__t3-code__${tool}`),
        );
        expect(voiceOpen!.options.permissionMode).toBe("dontAsk");
        expect(voiceOpen!.options.thinking).toEqual({ type: "disabled" });
        expect(Object.keys(voiceOpen!.options.mcpServers ?? {})).toEqual(["t3-code"]);
        expect(voiceOpen!.options.systemPrompt).toBe(
          `${VOICE_AGENT_INSTRUCTIONS}\n\n<voice_agent_memories>brief</voice_agent_memories>`,
        );

        // 3. Ordinary thread: remains unlocked with full-access and extra user MCP servers.
        const chatSessionId = ProviderSessionId.make("ps-chat");
        yield* registerMcp(chatId, chatSessionId);
        const chatSession = yield* adapter.openSession({
          threadId: chatId,
          providerSessionId: chatSessionId,
          modelSelection,
          runtimePolicy,
        });
        const chatProviderThread = yield* chatSession.ensureThread({
          threadId: chatId,
          modelSelection,
          runtimePolicy,
        });
        yield* runOneTurn({
          thread: makeAppThread(chatId, chatProviderThread.id, {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: chatId,
          }),
          ordinal: 1,
          session: chatSession,
          providerThread: chatProviderThread,
        });

        const chatOpen = opened.find((entry) => entry.threadId === chatId);
        expect(chatOpen).toBeDefined();
        expect(chatOpen!.options.permissionMode).toBe("bypassPermissions");
        expect(Object.keys(chatOpen!.options.mcpServers ?? {}).toSorted()).toEqual([
          "t3-code",
          "user-extra-mcp",
        ]);
      }),
    ).pipe(Effect.provide(layerTest)),
);
