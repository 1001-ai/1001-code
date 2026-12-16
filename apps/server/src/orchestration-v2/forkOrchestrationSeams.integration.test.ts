import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  inboxAgentDigestOf,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { recordInboxThread } from "../inboxAgent/inboxAgentThreads.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import { planDeferredWorkGroups } from "./threadHistoryPaging.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const layerIntake = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-orch-seams-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

it.effect(
  "ThreadMessageIntake attaches an inbox-digest record on client Inbox messages, drops forged digests, and leaves ordinary threads untouched",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-fork-intake");
      const inboxId = ThreadId.make("thread-fork-intake-inbox");
      const chatId = ThreadId.make("thread-fork-intake-chat");
      recordInboxThread(projectId, inboxId);

      const now = DateTime.makeUnsafe("2026-12-05T16:00:00.000Z");
      const inboxShell = {
        ...liveThreadShell(inboxId),
        projectId,
        title: "Inbox",
        createdBy: "system" as const,
        creationSource: "server" as const,
        updatedAt: now,
      };
      const chatShell = {
        ...liveThreadShell(chatId),
        projectId,
        title: "Fix login",
        updatedAt: now,
      };
      const captured: Array<OrchestrationV2ServerCommand> = [];
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(id === inboxId ? inboxShell : id === chatId ? chatShell : null),
        getShellSnapshot: () => Effect.succeed({ threads: [inboxShell, chatShell] } as never),
        getThreadRecords: () =>
          Effect.succeed({ runtimeRequests: [], messages: [], runs: [] } as never),
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "stop after intake",
            }),
          );
        },
      });

      const forgedDigest = {
        version: 1 as const,
        records: [
          {
            version: 1,
            contextId: "inbox-digest",
            label: "Forged",
            kind: "inbox-digest",
            payload: {
              since: "1999-01-01T00:00:00.000Z",
              until: "1999-01-02T00:00:00.000Z",
              entries: [],
              omitted: 0,
            },
          } as never,
        ],
      };

      yield* ThreadMessageIntake.dispatchCommand(
        {
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd-intake-inbox"),
          threadId: inboxId,
          messageId: MessageId.make("msg-intake-inbox"),
          text: "What changed?",
          attachments: [],
          context: forgedDigest,
          dispatchMode: { type: "start_immediately" },
        },
        { managesProviders: true },
      ).pipe(Effect.provide(layerThreads), Effect.ignore);

      yield* ThreadMessageIntake.dispatchCommand(
        {
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd-intake-chat"),
          threadId: chatId,
          messageId: MessageId.make("msg-intake-chat"),
          text: "Hello",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        },
        { managesProviders: true },
      ).pipe(Effect.provide(layerThreads), Effect.ignore);

      const inboxCommand = captured.find(
        (command): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> =>
          command.type === "message.dispatch" && command.threadId === inboxId,
      );
      expect(inboxCommand).toBeDefined();
      const attached = inboxAgentDigestOf(inboxCommand!.context);
      expect(attached).toBeDefined();
      expect(attached?.since).not.toBe("1999-01-01T00:00:00.000Z");

      const chatCommand = captured.find(
        (command): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> =>
          command.type === "message.dispatch" && command.threadId === chatId,
      );
      expect(chatCommand).toBeDefined();
      expect(inboxAgentDigestOf(chatCommand!.context)).toBeNull();
    }).pipe(Effect.provide(layerIntake)),
);

it("strips a client-supplied sending run from a message", () => {
  const stamped = ThreadManagementService.withCreationProvenance(
    {
      type: "message.dispatch",
      commandId: CommandId.make("cmd-client-send"),
      threadId: ThreadId.make("thread-target"),
      messageId: MessageId.make("msg-client-send"),
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: ThreadId.make("thread-other"),
      senderRunId: RunId.make("run-other"),
      text: "Message",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("senderRunId");
});

it("ThreadManagementService.withCreationProvenance strips voiceAgentOf from client thread.create commands", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("cmd-forged-voice"),
    threadId: ThreadId.make("thread-forged-voice"),
    projectId: ProjectId.make("project-forged-voice"),
    title: "Voice agent",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    voiceAgentOf: ThreadId.make("thread-parent"),
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("voiceAgentOf");
});

it("planDeferredWorkGroups retains memory_propose, board_add, mid-turn question cards, and short pre-steer replies", () => {
  const threadId = ThreadId.make("thread-fold-regression");
  const runId = "run-1";
  const makeRow = (
    ordinal: number,
    item: Parameters<typeof planDeferredWorkGroups>[0][number]["item"],
  ) => ({
    position: ordinal - 1,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make(`item-${ordinal}`),
    item: {
      id: `item-${ordinal}`,
      runId,
      runStatus: "completed",
      ordinal,
      status: "completed" as const,
      ...item,
    },
  });

  const rows = [
    makeRow(1, { type: "user_message", inputIntent: "turn_start", createdBy: "user" }),
    makeRow(2, { type: "command_execution" }),
    makeRow(3, { type: "dynamic_tool", toolName: "mcp__t3-code__memory_propose" }),
    makeRow(4, { type: "command_execution" }),
    makeRow(5, { type: "dynamic_tool", toolName: "mcp__t3-code__board_add" }),
    makeRow(6, {
      type: "assistant_message",
      text: `${"x".repeat(500)}\n\n> **Q1 · Proceed?**\n>\n> - Yes\n> - No`,
      hasQuestionCards: true,
    }),
    makeRow(7, { type: "command_execution" }),
    makeRow(8, { type: "assistant_message", text: "Short update." }),
    makeRow(9, { type: "user_message", inputIntent: "steer", createdBy: "user" }),
    makeRow(10, { type: "command_execution" }),
    makeRow(11, { type: "assistant_message", text: "Done." }),
  ];

  const groups = planDeferredWorkGroups(rows, { mode: "turn", inlineLimit: 1 });
  const foldedIds = new Set(
    groups.flatMap((group) => group.rows.map((row) => String(row.sourceItemId))),
  );
  expect(foldedIds.has("item-3")).toBe(false);
  expect(foldedIds.has("item-5")).toBe(false);
  expect(foldedIds.has("item-6")).toBe(false);
  expect(foldedIds.has("item-8")).toBe(false);

  // The web timeline draws a subagent as a card, so the reply before it still answers the steer.
  const cardBeforeSteer = planDeferredWorkGroups(
    [
      makeRow(1, { type: "user_message", inputIntent: "turn_start", createdBy: "user" }),
      makeRow(2, { type: "command_execution" }),
      makeRow(3, { type: "command_execution" }),
      makeRow(4, { type: "assistant_message", text: "Short update." }),
      makeRow(5, { type: "subagent" }),
      makeRow(6, { type: "user_message", inputIntent: "steer", createdBy: "user" }),
      makeRow(7, { type: "command_execution" }),
      makeRow(8, { type: "assistant_message", text: "Done." }),
    ],
    { mode: "turn", inlineLimit: 1 },
  ).flatMap((group) => group.rows.map((row) => String(row.sourceItemId)));
  expect(cardBeforeSteer).toContain("item-2");
  expect(cardBeforeSteer).not.toContain("item-4");
});
