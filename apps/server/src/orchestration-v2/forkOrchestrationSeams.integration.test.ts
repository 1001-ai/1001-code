import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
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
