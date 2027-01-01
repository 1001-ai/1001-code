import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatImageAttachment,
  TurnItemId,
  EnvironmentId,
  LOCKED_AGENT_TOOL_NAMES,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as Board from "../board/Board.ts";
import * as LinearInbox from "../board/LinearInbox.ts";
import * as ServerConfig from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import { INBOX_FORWARD_NOT_TEAMMATE } from "../inboxAgent/inboxAgentForward.ts";
import { INBOX_SEND_SELF, INBOX_LAUNCH_NEEDS_WORKTREE } from "../inboxAgent/inboxAgentSend.ts";
import { recordInboxThread } from "../inboxAgent/inboxAgentThreads.ts";
import { IssueService } from "../issue/IssueService.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import * as Memory from "../memory/Memory.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { PullRequestWatchService } from "../pullRequest/PullRequestWatchService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import * as VoiceAgent from "../voiceAgent/VoiceAgent.ts";
import { voiceAgentThread } from "../voiceAgent/voiceAgentThread.ts";
import { PreMergeVerification } from "../workflows/verification.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { PreviewAutomationBroker } from "./PreviewAutomationBroker.ts";

const environmentId = EnvironmentId.make("env-fork-mcp-wiring");
const projectId = ProjectId.make("project-fork-mcp-wiring");
const CHAT = ThreadId.make("thread-fork-mcp-chat");
const INBOX = ThreadId.make("thread-fork-mcp-inbox");
const VOICE = ThreadId.make("thread-fork-mcp-voice");

/**
 * Mounts the real `McpHttpServer.layer` over HTTP JSON-RPC so upstream sync regressions
 * (new visibility layers, renamed tools, tightened `EnabledWhen`) fail immediately.
 */
it.effect(
  "exposes every real Inbox, voice, Board, and memory tool through McpHttpServer.layer under deferred and direct exposure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chat = { ...liveThreadShell(CHAT), projectId };
        const inbox = { ...liveThreadShell(INBOX), projectId };
        const voice = {
          ...liveThreadShell(VOICE),
          ...voiceAgentThread(chat as never, CHAT, chat),
          id: VOICE,
          projectId,
        };
        recordInboxThread(projectId, INBOX);
        const shells = new Map([
          [CHAT, chat],
          [INBOX, inbox],
          [VOICE, voice],
        ]);
        const activeProviderByThread = new Map<ThreadId, ProviderInstanceId>([
          [CHAT, ProviderInstanceId.make("claudeAgent")],
          [INBOX, ProviderInstanceId.make("antigravity")],
          [VOICE, ProviderInstanceId.make("claudeAgent")],
        ]);
        const shellFor = (id: ThreadId) => {
          const base = shells.get(id);
          if (base === undefined) return null;
          const providerInstanceId = activeProviderByThread.get(id) ?? base.providerInstanceId;
          return { ...base, providerInstanceId };
        };

        const scopeFor = (
          threadId: ThreadId,
          providerInstanceId: ProviderInstanceId,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: threadId,
          thread: {
            threadId,
            providerSessionId: `session:${threadId}:${providerInstanceId}`,
            providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration", "background-wait", "pull-requests"]),
          issuedAt: 1,
        });

        const config = yield* ServerConfig.ServerConfig;
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const bytes = Buffer.from(png, "base64");
        const shot = (owner: ThreadId, n: number) =>
          ChatImageAttachment.make({
            type: "image",
            id: `${owner}-00000000-0000-4000-8000-00000000000${n}`,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: bytes.length,
          });
        const own = shot(CHAT, 1);
        const foreign = shot(VOICE, 2);
        const linked = shot(CHAT, 3);
        const file = (image: ChatImageAttachment) => `${config.attachmentsDir}/${image.id}.png`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(file(own), bytes);
        yield* fs.writeFile(file(foreign), bytes);
        yield* fs.symlink(file(foreign), file(linked));
        const calls: Array<string> = [];
        const serverLayer = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(AnalyticsService)({
                record: () => Effect.succeed(true),
              }),
              Layer.mock(AssetSigner)({}),
              Layer.mock(Board.Board)({
                readTask: (pid, identifier) =>
                  Effect.sync(() => {
                    calls.push(`board_read:${pid}:${identifier}`);
                    return {
                      identifier,
                      title: "Login",
                      url: "https://acme.test/ENG-1",
                      status: { name: "Todo", type: "unstarted" },
                      assignee: null,
                      project: null,
                      description: "Fix login",
                      pullRequests: [],
                      comments: [],
                    };
                  }),
                listTasks: (pid) =>
                  Effect.sync(() => {
                    calls.push(`board_list:${pid}`);
                    return { tasks: [], truncated: false };
                  }),
                addTask: (input) =>
                  Effect.sync(() => {
                    calls.push(`board_add:${input.title}`);
                    return {
                      task: {
                        identifier: "ENG-1",
                        title: input.title,
                        url: "https://linear.app/team/issue/ENG-1",
                        status: { name: "Todo", type: "unstarted" },
                        assignee: null,
                        project: null,
                      },
                      threadLinked: true,
                    };
                  }),
              }),
              Layer.mock(LinearInbox.LinearInbox)({
                reply: (input) =>
                  Effect.sync(() => {
                    calls.push(`board_reply:${input.commentId}`);
                    return { task: "ENG-1", commentId: "reply-1" };
                  }),
                forward: () => Effect.die("refused by gate"),
              }),
              Layer.mock(Memory.Memory)({
                proposeFromAgent: (input) =>
                  Effect.sync(() => {
                    calls.push(`memory_propose:${input.threadId}`);
                    return { id: "prop-1" } as never;
                  }),
                withdraw: (input) =>
                  Effect.sync(() => {
                    calls.push(`memory_withdraw:${input.proposalId}`);
                    return { id: input.proposalId } as never;
                  }),
              }),
              Layer.mock(VoiceAgent.VoiceAgent)({
                board: (caller) =>
                  Effect.sync(() => {
                    calls.push(`voice_board:${caller.threadId}`);
                    return { agentsRunning: 1 } as never;
                  }),
                sendMessage: (caller, input) =>
                  Effect.sync(() => {
                    calls.push(`voice_send_message:${caller.threadId}:${input.to}`);
                    return {
                      sent: true as const,
                      to: input.to,
                      signedAs: "User",
                      text: input.text,
                    };
                  }),
                showMedia: (caller, input) =>
                  Effect.sync(() => {
                    calls.push(`voice_show_media:${caller.threadId}:${input.action}`);
                    return { shown: false } as never;
                  }),
              }),
              Layer.mock(DeviceService)({}),
              Layer.mock(DocumentText)({}),
              Layer.mock(EnvironmentThemeService)({}),
              Layer.mock(FeedbackStore)({}),
              Layer.mock(GitManager)({}),
              Layer.mock(GitVcsDriver)({}),
              Layer.mock(GitWorkflowService)({}),
              Layer.mock(HostResources)({}),
              Layer.mock(HtmlRender.HtmlRender)({}),
              Layer.mock(IssueService)({}),
              Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
              Layer.mock(McpSignIn)({}),
              MilestoneHub.layer,
              McpProviderSessions.layer,
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) => {
                  const [threadId, provider] = token.split("|");
                  if (!threadId) return Effect.undefined;
                  return Effect.succeed(
                    scopeFor(
                      ThreadId.make(threadId),
                      ProviderInstanceId.make(provider ?? "antigravity"),
                    ),
                  );
                },
              }),
              Layer.mock(OrchestratorV2)({}),
              Layer.mock(PeerForwarding)({}),
              Layer.mock(PeerLinkRequests)({}),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PreviewAutomationBroker)({}),
              Layer.mock(PreviewBrowser)({}),
              Layer.mock(PreviewManager)({}),
              Layer.mock(ProjectCloneTracker)({}),
              Layer.mock(ProjectService)({
                getById: () => Effect.succeedNone,
              }),
              Layer.mock(ProjectSetupScriptRunner)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (id) => Effect.succeed(shellFor(id)),
              }),
              Layer.mock(ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderRegistry)({
                getProviders: Effect.succeed([]),
              }),
              Layer.mock(PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService)({
                servesProject: () => Effect.succeed(false),
              }),
              Layer.mock(PullRequestWatchService)({}),
              Layer.mock(RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService)({}),
              Layer.mock(SecretRequests)({}),
              Layer.mock(ServerEnvironment)({
                getEnvironmentId: Effect.succeed(environmentId),
              }),
              Layer.mock(ServerSecretStore)({}),
              Layer.mock(SourceControlRepositoryService)({}),
              Layer.mock(TaskFolders)({}),
              Layer.mock(ThreadImportService)({}),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(shellFor(id)),
                getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(chat)),
                getRunCount: () => Effect.succeed(0),
                getTimelinePage: () =>
                  Effect.succeed({
                    totalItems: 1,
                    hasMore: false,
                    hasEarlier: false,
                    items: [
                      {
                        position: 0,
                        visibility: "local",
                        sourceThreadId: CHAT,
                        sourceItemId: TurnItemId.make("reply"),
                        item: {
                          id: TurnItemId.make("reply"),
                          threadId: CHAT,
                          runId: chat.activeRunId,
                          nodeId: null,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: 0,
                          status: "completed",
                          title: null,
                          startedAt: chat.createdAt,
                          completedAt: chat.updatedAt,
                          updatedAt: chat.updatedAt,
                          type: "assistant_message",
                          streaming: false,
                          messageId: MessageId.make("reply"),
                          text: `![linked](${file(foreign)})`,
                          attachments: [foreign, linked, own],
                        },
                      },
                    ],
                  }),
                getThreadRecords: (id) =>
                  Effect.succeed({
                    thread: shellFor(id),
                    runs: [
                      {
                        id: RunId.make("run:fork-mcp"),
                        userMessageId: MessageId.make("message-fork-mcp-user"),
                      },
                    ],
                    messages: [
                      {
                        id: MessageId.make("message-fork-mcp-user"),
                        role: "user",
                        createdBy: "user",
                        creationSource: "web",
                      },
                    ],
                  } as never),
              }),
              Layer.mock(ThreadSearch)({}),
              ThreadViewers.layer,
              Layer.mock(VcsStatusBroadcaster)({}),
              Layer.mock(PreMergeVerification)({}),
              Layer.mock(Workflows)({}),
              Layer.mock(WorkspaceFolders)({}),
              ServerSettings.layerTest(),
              ServerConfig.layer(config),
              NodeSqliteClient.layer({ filename: ":memory:" }),
              HandoffTestkit.layerUnused,
            ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        );

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;

        const open = (
          threadId: ThreadId,
          options?: {
            readonly provider?: string;
            readonly exposure?: "deferred" | "deferred-proxy";
          },
        ) =>
          Effect.gen(function* () {
            const provider = options?.provider ?? "antigravity";
            activeProviderByThread.set(threadId, ProviderInstanceId.make(provider));
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${threadId}|${provider}`,
              ...(options?.exposure === undefined ? {} : { "t3-tool-exposure": options.exposure }),
            };
            const init = yield* httpClient.post("/mcp", {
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
                    "mcp-session-id": init.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((response) => response.text),
                  Effect.map((text) => {
                    const parsed = text
                      .split("\n")
                      .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                      .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                      .find((message) => message.id === 2);
                    return parsed as {
                      readonly error?: { readonly message?: string };
                      readonly result?: {
                        readonly tools?: ReadonlyArray<{ readonly name: string }>;
                        readonly isError?: boolean;
                        readonly structuredContent?: unknown;
                        readonly content?: ReadonlyArray<unknown>;
                      };
                    };
                  }),
                );
            return {
              listed: rpc("tools/list", {}).pipe(
                Effect.map((body) =>
                  (body.result?.tools ?? []).map((tool) => tool.name).toSorted(),
                ),
              ),
              call: (name: string, args: object = {}) =>
                rpc("tools/call", { name, arguments: args }),
            };
          });

        const expectedInboxTools = [...LOCKED_AGENT_TOOL_NAMES.inbox].toSorted();
        const expectedVoiceTools = [...LOCKED_AGENT_TOOL_NAMES.voice].toSorted();

        // 1. Inbox: ALL 12 real tools are listed and callable across direct, deferred-proxy, and deferred modes.
        for (const options of [
          { provider: "claudeAgent" },
          { provider: "antigravity", exposure: "deferred-proxy" },
          { provider: "codex" },
          { provider: "codex", exposure: "deferred" },
          { provider: "antigravity", exposure: "deferred" },
        ] as const) {
          const inboxSession = yield* open(INBOX, options);
          expect(
            (yield* inboxSession.call("t3_thread_send", { threadId: INBOX, message: "Hello" }))
              .error?.message,
          ).toBe(INBOX_SEND_SELF);
          expect(
            (yield* inboxSession.call("t3_thread_launch", { message: "Hello" })).error?.message,
          ).toBe(INBOX_LAUNCH_NEEDS_WORKTREE);
          expect(yield* inboxSession.listed).toEqual(expectedInboxTools);
          const plain = yield* inboxSession.call("t3_thread_read", { threadId: CHAT });
          expect(plain.result?.content).toEqual([
            { type: "text", text: JSON.stringify(plain.result?.structuredContent) },
          ]);
          const read = yield* inboxSession.call("t3_thread_read", {
            threadId: CHAT,
            includeImages: true,
          });
          expect(read.result?.structuredContent).toMatchObject({
            imagePositions: [0],
            omittedImages: 2,
          });
          expect(JSON.stringify(read.result?.structuredContent)).not.toContain(png);
          expect(read.result?.content).toEqual([
            { type: "text", text: JSON.stringify(read.result?.structuredContent) },
            { type: "image", mimeType: "image/png", data: png },
          ]);
          expect((yield* inboxSession.call("board_list")).result?.isError).not.toBe(true);
          expect(
            (yield* inboxSession.call("board_read", { task: "ENG-1" })).result?.structuredContent,
          ).toMatchObject({ description: "Fix login" });
          expect(calls).toContain(`board_read:${projectId}:ENG-1`);
          const propose = yield* inboxSession.call("memory_propose", {
            text: "Prefer small PRs.",
            reason: "User asked.",
          });
          expect(propose.error).toBeUndefined();
          expect(propose.result?.isError).not.toBe(true);
          expect(propose.result?.structuredContent).toMatchObject({
            status: "pending",
            proposalId: "prop-1",
          });
          expect(
            (yield* inboxSession.call("memory_withdraw", {
              proposalId: "prop-1",
              reason: "Superseded.",
            })).result?.structuredContent,
          ).toEqual({ status: "withdrawn" });
          expect(
            (yield* inboxSession.call("inbox_forward", {
              threadId: CHAT,
              commentId: "comment-unknown",
            })).error?.message,
          ).toBe(INBOX_FORWARD_NOT_TEAMMATE);
          expect((yield* inboxSession.call("orchestrator_capabilities")).result?.isError).not.toBe(
            true,
          );
          expect(
            (yield* inboxSession.call("send_to_user", {
              message: "Blocked on deployment approval.",
            })).result?.structuredContent,
          ).toMatchObject({ sentMessage: "Blocked on deployment approval." });
          // Disallowed tools (including tool_search/tool_call and voice/write-board tools) stay blocked.
          for (const forbidden of [
            "tool_search",
            "tool_call",
            "delegate_task",
            "t3_thread_interrupt",
            "voice_board",
            "board_add",
          ]) {
            const response = yield* inboxSession.call(forbidden, {});
            expect(response.error !== undefined || response.result?.isError === true).toBe(true);
          }
        }

        // 2. Voice agent: ALL 5 real tools are listed and callable even under deferred headers.
        for (const exposure of [undefined, "deferred-proxy", "deferred"] as const) {
          const voiceSession = yield* open(VOICE, {
            provider: "claudeAgent",
            ...(exposure === undefined ? {} : { exposure }),
          });
          expect(yield* voiceSession.listed).toEqual(expectedVoiceTools);
          expect((yield* voiceSession.call("voice_board")).result?.isError).not.toBe(true);
          expect(
            (yield* voiceSession.call("voice_send_message", { to: "sam-1", text: "Ship it." }))
              .result?.structuredContent,
          ).toMatchObject({ sent: true, to: "sam-1" });
          expect(
            (yield* voiceSession.call("voice_show_media", { action: "show" })).result?.isError,
          ).not.toBe(true);
          for (const forbidden of [
            "t3_thread_read",
            "board_list",
            "inbox_forward",
            "tool_search",
          ]) {
            const response = yield* voiceSession.call(forbidden, {});
            expect(response.error !== undefined || response.result?.isError === true).toBe(true);
          }
        }

        // 3. Ordinary thread: lists Board + Memory tools (not voice/inbox_forward), and honors deferred-proxy.
        const ordinaryDirect = yield* open(CHAT, { provider: "claudeAgent" });
        const ordinaryTools = yield* ordinaryDirect.listed;
        for (const expected of [
          "board_add",
          "board_update",
          "board_list",
          "board_message",
          "board_reply",
          "memory_propose",
          "memory_withdraw",
          "t3_thread_list",
          "orchestrator_capabilities",
        ]) {
          expect(ordinaryTools).toContain(expected);
        }
        expect(ordinaryTools).not.toContain("inbox_forward");
        expect(ordinaryTools).not.toContain("voice_board");
        expect(ordinaryTools).not.toContain("tool_search");
        expect(ordinaryTools).not.toContain("tool_call");
        expect(
          (yield* ordinaryDirect.call("board_add", { title: "Check wiring" })).result
            ?.structuredContent,
        ).toMatchObject({
          task: { identifier: "ENG-1", title: "Check wiring" },
          threadLinked: true,
        });
        expect(
          (yield* ordinaryDirect.call("board_reply", { commentId: "c-1", text: "Done." })).result
            ?.structuredContent,
        ).toEqual({ task: "ENG-1", commentId: "reply-1" });
        expect((yield* ordinaryDirect.call("voice_board")).error).toBeDefined();
        expect(
          (yield* ordinaryDirect.call("inbox_forward", { threadId: CHAT, commentId: "c-1" })).error,
        ).toBeDefined();

        const ordinaryDeferred = yield* open(CHAT, {
          provider: "antigravity",
          exposure: "deferred-proxy",
        });
        expect(yield* ordinaryDeferred.listed).toEqual([
          "delegate_task",
          "orchestrator_capabilities",
          "task_status",
          "tool_call",
          "tool_search",
        ]);
        expect(
          (yield* ordinaryDeferred.call("tool_call", { name: "board_list", arguments: {} })).result
            ?.isError,
        ).not.toBe(true);
        const voiceViaToolCall = yield* ordinaryDeferred.call("tool_call", {
          name: "voice_board",
          arguments: {},
        });
        expect(
          voiceViaToolCall.error !== undefined || voiceViaToolCall.result?.isError === true,
        ).toBe(true);
        expect(calls).not.toContain(`voice_board:${CHAT}`);

        expect(calls).toContain(`board_list:${projectId}`);
        expect(calls).toContain(`memory_propose:${INBOX}`);
        expect(calls).toContain(`voice_board:${VOICE}`);
        expect(calls).toContain(`voice_send_message:${VOICE}:sam-1`);
        expect(calls).toContain(`voice_show_media:${VOICE}:show`);
        expect(calls).toContain("board_add:Check wiring");
        expect(calls).toContain("board_reply:c-1");
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-mcp-wiring-" }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    ),
);
