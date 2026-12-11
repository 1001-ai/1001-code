import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import { INBOX_FORWARD_NOT_TEAMMATE } from "../inboxAgent/inboxAgentForward.ts";
import {
  INBOX_LAUNCH_NEEDS_WORKTREE,
  INBOX_LAUNCH_NOT_ALLOWED,
  INBOX_SEND_LOOP,
  INBOX_SEND_NOT_ALLOWED,
  INBOX_SEND_OTHER_PROJECT,
} from "../inboxAgent/inboxAgentSend.ts";
import { recordInboxThread, replaceInboxThreads } from "../inboxAgent/inboxAgentThreads.ts";
import { INBOX_WAKE_CREATED_BY, INBOX_WAKE_CREATION_SOURCE } from "../inboxAgent/inboxAgentWake.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as VoiceAgentHandlers from "../mcp/toolkits/voiceAgent/handlers.ts";
import { VoiceAgentToolkit } from "../mcp/toolkits/voiceAgent/tools.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as VoiceAgent from "../voiceAgent/VoiceAgent.ts";
import { voiceAgentThread } from "../voiceAgent/voiceAgentThread.ts";

const environmentId = EnvironmentId.make("environment-test");
const CHAT = ThreadId.make("thread-chat");
const VOICE = ThreadId.make("thread-voice");
const INBOX = ThreadId.make("thread-inbox");
const ELSEWHERE = ThreadId.make("thread-elsewhere");

/**
 * Stand-ins under the real names of the tools the Inbox may use, and one it may not: the gate
 * reads only the name, so these show what it lets through without each toolkit's services.
 */
const NAMED_TOOLS = [
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_project_list",
  "board_list",
  "memory_propose",
  "memory_withdraw",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_thread_launch",
  "orchestrator_capabilities",
  "t3_thread_interrupt",
  "inbox_forward",
] as const;
const probe = (name: string) =>
  Tool.make(name, {
    description: "A stand-in.",
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      mode: Schema.optional(Schema.String),
      commentId: Schema.optional(Schema.String),
      workspaceStrategy: Schema.optional(Schema.Unknown),
    }),
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  });
const NamedToolkit = Toolkit.make(...NAMED_TOOLS.map(probe));
const namedHandlers = McpToolAccess.toLayer(
  NamedToolkit,
  Object.fromEntries(
    NAMED_TOOLS.map((name) => [name, McpToolAccess.reads(() => Effect.succeed({ ok: true }))]),
  ) as never,
);

it.effect(
  "lists and runs only a locked agent's own tools for its thread, and hides the voice tools from every other",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: threadId,
          thread: {
            threadId,
            providerSessionId: threadId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration", "pull-requests"]),
          issuedAt: 1,
        });
        const chat = liveThreadShell(CHAT);
        const shells = new Map([
          [CHAT, chat],
          [
            VOICE,
            {
              ...liveThreadShell(VOICE),
              ...voiceAgentThread(chat as never, CHAT, chat),
              id: VOICE,
            },
          ],
          // An ordinary thread: only the server's record makes it the Inbox.
          [INBOX, liveThreadShell(INBOX)],
          [
            ELSEWHERE,
            { ...liveThreadShell(ELSEWHERE), projectId: ProjectId.make("project-other") },
          ],
        ]);
        const userMessageId = MessageId.make("message-user");
        recordInboxThread(ProjectId.make("project-acme"), INBOX);
        const boardCalls: Array<string> = [];
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerPullRequestsToolkit,
            McpHttpServer.layerToolSearch,
            McpHttpServer.toolkitRegistration(VoiceAgentToolkit, VoiceAgentHandlers.layer),
            McpHttpServer.toolkitRegistration(NamedToolkit, namedHandlers),
            McpHttpServer.layerLockedAgentToolGate,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed(token === "" ? undefined : scopeFor(ThreadId.make(token))),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed((shells.get(threadId) as typeof chat | undefined) ?? null),
                // The Inbox's run answers the user's own message.
                getThreadRecords: () =>
                  Effect.succeed({
                    runs: [{ id: RunId.make("run:mcp-test"), userMessageId }],
                    messages: [
                      { id: userMessageId, role: "user", createdBy: "user", creationSource: "web" },
                    ],
                  } as never),
              }),
              Layer.mock(VoiceAgent.VoiceAgent)({
                board: (caller) =>
                  Effect.sync(() => {
                    boardCalls.push(caller.threadId);
                    return { agentsRunning: 2 } as never;
                  }),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
              Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: () => Effect.succeed(false),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const session = (threadId: ThreadId, exposure?: "deferred" | "deferred-proxy") =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${threadId}`,
              ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const rpc = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": initialize.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((response) => response.json),
                  Effect.map(
                    (body) =>
                      body as {
                        readonly error?: { readonly message?: string };
                        readonly result?: {
                          readonly tools?: ReadonlyArray<{ readonly name: string }>;
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                        };
                      },
                  ),
                );
            return {
              listed: rpc("tools/list", {}).pipe(
                Effect.map((body) =>
                  (body.result?.tools ?? []).map((tool) => tool.name).toSorted(),
                ),
              ),
              /** Whether the call ran: a tool the caller cannot see fails like one that is not there. */
              ran: (name: string, args: object = {}) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map((body) => body.error === undefined && body.result?.isError !== true),
                ),
              refusal: (name: string, args: object) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map((body) => body.error?.message),
                ),
            };
          });

        const voice = yield* session(VOICE);
        expect(yield* voice.listed).toEqual([
          "memory_propose",
          "memory_withdraw",
          "voice_board",
          "voice_send_message",
          "voice_show_media",
        ]);
        expect(yield* voice.ran("voice_board")).toBe(true);
        expect(boardCalls).toEqual([VOICE]);
        // Every other tool of the server is gone for it, on the call as on the list.
        expect(yield* voice.ran("link_pull_request")).toBe(false);
        expect(yield* voice.ran("read_pull_request_guide")).toBe(false);
        expect(yield* voice.ran("t3_thread_read")).toBe(false);

        // The Inbox reads threads and the Board, and messages and starts its own project's threads.
        const inbox = yield* session(INBOX);
        expect(yield* inbox.listed).toEqual([
          "board_list",
          "inbox_forward",
          "memory_propose",
          "memory_withdraw",
          "orchestrator_capabilities",
          "t3_project_list",
          "t3_thread_launch",
          "t3_thread_list",
          "t3_thread_read",
          "t3_thread_search",
          "t3_thread_send",
          "t3_thread_wait",
        ]);
        expect(yield* inbox.ran("t3_thread_read")).toBe(true);
        expect(yield* inbox.ran("t3_thread_send", { threadId: CHAT, message: "Status?" })).toBe(
          true,
        );
        expect(yield* inbox.refusal("t3_thread_send", { threadId: ELSEWHERE, message: "Hi" })).toBe(
          INBOX_SEND_OTHER_PROJECT,
        );
        expect(yield* inbox.ran("t3_thread_send")).toBe(false);
        // A forward needs a teammate's message that reached this Inbox.
        expect(
          yield* inbox.refusal("inbox_forward", { threadId: CHAT, commentId: "comment-1" }),
        ).toBe(INBOX_FORWARD_NOT_TEAMMATE);
        const worktree = { type: "worktree", baseRef: "origin/main", startFromOrigin: true };
        expect(yield* inbox.ran("t3_thread_launch", { workspaceStrategy: worktree })).toBe(true);
        expect(yield* inbox.refusal("t3_thread_launch", { message: "Fix it" })).toBe(
          INBOX_LAUNCH_NEEDS_WORKTREE,
        );
        expect(yield* inbox.ran("orchestrator_capabilities")).toBe(true);
        expect(yield* inbox.ran("t3_thread_interrupt", { threadId: CHAT })).toBe(false);
        expect(yield* inbox.ran("link_pull_request")).toBe(false);
        expect(yield* inbox.ran("voice_board")).toBe(false);
        expect(boardCalls).toEqual([VOICE]);

        const ordinary = yield* session(CHAT);
        const ordinaryTools = yield* ordinary.listed;
        expect(ordinaryTools).toContain("link_pull_request");
        expect(ordinaryTools.filter((tool) => tool.startsWith("voice_"))).toEqual([]);
        expect(ordinaryTools).toContain("t3_thread_send");
        expect(ordinaryTools).not.toContain("inbox_forward");
        expect(yield* ordinary.ran("voice_board")).toBe(false);
        expect(boardCalls).toEqual([VOICE]);

        // A thread that cannot be read is given nothing, rather than everything.
        const unknown = yield* session(ThreadId.make("thread-gone"));
        expect(yield* unknown.listed).toEqual([]);
        expect(yield* unknown.ran("voice_board")).toBe(false);

        // Deferred tool exposure headers (e.g. Antigravity's `deferred-proxy` or Copilot's
        // `deferred`) must not collapse a locked agent's small allowlist down to `PROXY_DIRECT_TOOLS`
        // (which would leave Inbox with only `orchestrator_capabilities` and Voice with nothing).
        for (const exposure of ["deferred-proxy", "deferred"] as const) {
          const deferredInbox = yield* session(INBOX, exposure);
          expect(yield* deferredInbox.listed).toEqual([
            "board_list",
            "inbox_forward",
            "memory_propose",
            "memory_withdraw",
            "orchestrator_capabilities",
            "t3_project_list",
            "t3_thread_launch",
            "t3_thread_list",
            "t3_thread_read",
            "t3_thread_search",
            "t3_thread_send",
            "t3_thread_wait",
          ]);
          expect(yield* deferredInbox.ran("t3_thread_list")).toBe(true);
          expect(yield* deferredInbox.ran("board_list")).toBe(true);
          expect(yield* deferredInbox.ran("tool_search", { query: "thread" })).toBe(false);
          expect(
            yield* deferredInbox.ran("tool_call", { name: "t3_thread_list", arguments: {} }),
          ).toBe(false);

          const deferredVoice = yield* session(VOICE, exposure);
          expect(yield* deferredVoice.listed).toEqual([
            "memory_propose",
            "memory_withdraw",
            "voice_board",
            "voice_send_message",
            "voice_show_media",
          ]);
          expect(yield* deferredVoice.ran("tool_search", { query: "voice" })).toBe(false);
          expect(
            yield* deferredVoice.ran("tool_call", { name: "voice_board", arguments: {} }),
          ).toBe(false);
        }

        // Ordinary threads still honor deferred-proxy tool exposure.
        const deferredOrdinary = yield* session(CHAT, "deferred-proxy");
        expect(yield* deferredOrdinary.listed).toEqual([
          "orchestrator_capabilities",
          "tool_call",
          "tool_search",
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "allows Inbox sends and launches in internal agent-started turns while refusing wakes, Linear comments, and loops",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const SCRATCH = ThreadId.make("thread-scratch");
        const OTHER_INBOX = ThreadId.make("thread-other-inbox");
        const scopeFor = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: threadId,
          thread: {
            threadId,
            providerSessionId: threadId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration", "pull-requests"]),
          issuedAt: 1,
        });
        const shells = new Map([
          [CHAT, liveThreadShell(CHAT, { activeRunId: null })],
          [INBOX, liveThreadShell(INBOX)],
          [
            SCRATCH,
            {
              ...liveThreadShell(SCRATCH, { activeRunId: null }),
              projectId: ProjectId.make("project-scratch"),
            },
          ],
          [
            OTHER_INBOX,
            {
              ...liveThreadShell(OTHER_INBOX, { activeRunId: null }),
              projectId: ProjectId.make("project-other"),
            },
          ],
          [
            ELSEWHERE,
            {
              ...liveThreadShell(ELSEWHERE, { activeRunId: null }),
              projectId: ProjectId.make("project-other"),
            },
          ],
        ]);
        replaceInboxThreads(
          new Map([
            [ProjectId.make("project:mcp-test"), INBOX],
            [ProjectId.make("project-other"), OTHER_INBOX],
          ]),
        );
        const userMessageId = MessageId.make("message-inbox-trigger");
        let activeMessage: Record<string, unknown> = {
          id: userMessageId,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: SCRATCH,
        };
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(NamedToolkit, namedHandlers),
            McpHttpServer.layerLockedAgentToolGate,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed(token === "" ? undefined : scopeFor(ThreadId.make(token))),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
                getThreadRecords: () =>
                  Effect.succeed({
                    runs: [{ id: RunId.make("run:mcp-test"), userMessageId }],
                    messages: [activeMessage],
                  } as never),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
              Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: () => Effect.succeed(false),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${INBOX}`,
        };
        const initialize = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        const call = (name: string, args: object) =>
          httpClient
            .post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name, arguments: args },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map(
                (body) =>
                  body as {
                    readonly error?: { readonly message?: string };
                    readonly result?: { readonly isError?: boolean };
                  },
              ),
            );

        const worktree = { type: "worktree", baseRef: "origin/main", startFromOrigin: true };

        // Scratch thread -> Inbox: launch, own-project send, and cross-Inbox queued send succeed.
        expect(
          (yield* call("t3_thread_launch", { workspaceStrategy: worktree })).error,
        ).toBeUndefined();
        expect(
          (yield* call("t3_thread_send", { threadId: CHAT, message: "Take this." })).error,
        ).toBeUndefined();
        expect(
          (yield* call("t3_thread_send", {
            threadId: OTHER_INBOX,
            mode: "queue",
            message: "Relay to other project.",
          })).error,
        ).toBeUndefined();
        expect(
          (yield* call("t3_thread_send", { threadId: ELSEWHERE, message: "Direct." })).error
            ?.message,
        ).toBe(INBOX_SEND_OTHER_PROJECT);

        // Sending back to the immediate sender thread is refused as a loop.
        activeMessage = {
          id: userMessageId,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: OTHER_INBOX,
        };
        expect(
          (yield* call("t3_thread_send", {
            threadId: OTHER_INBOX,
            mode: "queue",
            message: "Ping back.",
          })).error?.message,
        ).toBe(INBOX_SEND_LOOP);

        // Server [Inbox update] wake turns still refuse sends and launches.
        activeMessage = {
          id: userMessageId,
          role: "user",
          createdBy: INBOX_WAKE_CREATED_BY,
          creationSource: INBOX_WAKE_CREATION_SOURCE,
        };
        expect(
          (yield* call("t3_thread_send", { threadId: CHAT, message: "From wake." })).error?.message,
        ).toBe(INBOX_SEND_NOT_ALLOWED);
        expect(
          (yield* call("t3_thread_launch", { workspaceStrategy: worktree })).error?.message,
        ).toBe(INBOX_LAUNCH_NOT_ALLOWED);

        // Linear teammate comments still refuse sends and launches.
        activeMessage = {
          id: userMessageId,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: "linear",
            threadId: "linear-comment-1",
            title: "Sam Lee's agent",
          },
        };
        expect(
          (yield* call("t3_thread_send", { threadId: CHAT, message: "From Linear." })).error
            ?.message,
        ).toBe(INBOX_SEND_NOT_ALLOWED);
        expect(
          (yield* call("t3_thread_launch", { workspaceStrategy: worktree })).error?.message,
        ).toBe(INBOX_LAUNCH_NOT_ALLOWED);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
