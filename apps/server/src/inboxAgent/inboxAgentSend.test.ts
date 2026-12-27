import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  INBOX_LAUNCH_DELEGATED,
  INBOX_LAUNCH_NEEDS_WORKTREE,
  INBOX_LAUNCH_NOT_ALLOWED,
  INBOX_LAUNCH_OTHER_PROJECT,
  INBOX_LAUNCH_UNREADABLE,
  INBOX_SEND_NEEDS_QUEUE,
  INBOX_SEND_NOT_ALLOWED,
  INBOX_SEND_OTHER_PROJECT,
  INBOX_SEND_SELF,
  INBOX_SEND_UNREADABLE,
  inboxLaunchRefusal,
  inboxSendRefusal,
} from "./inboxAgentSend.ts";
import { recordInboxThread, replaceInboxThreads } from "./inboxAgentThreads.ts";
import { INBOX_WAKE_CREATED_BY, INBOX_WAKE_CREATION_SOURCE } from "./inboxAgentWake.ts";

const HERE = EnvironmentId.make("environment-here");
const INBOX = ThreadId.make("thread-inbox");
const SAME_PROJECT = ThreadId.make("thread-same");
const SAME_PROJECT_OTHER = ThreadId.make("thread-same-other");
const SCRATCH_THREAD = ThreadId.make("thread-scratch");
const OTHER_PROJECT = ThreadId.make("thread-other");
const OTHER_INBOX = ThreadId.make("thread-other-inbox");
const THIRD_INBOX = ThreadId.make("thread-third-inbox");
/** A user's thread in another project that is only named "Inbox". */
const LOOKALIKE_INBOX = ThreadId.make("thread-other-lookalike");
const UNKNOWN_THREAD = ThreadId.make("thread-unknown");
const RUN = RunId.make("run-inbox");
const USER_MESSAGE = MessageId.make("message-user");

const shell = (id: ThreadId, projectId: string, activeRunId: RunId | null = null) => ({
  ...liveThreadShell(id, { activeRunId }),
  projectId: ProjectId.make(projectId),
});

const inboxShell = (id: ThreadId, projectId: string, activeRunId: RunId | null = null) => ({
  ...shell(id, projectId, activeRunId),
  title: "Inbox",
  createdBy: "system" as const,
  creationSource: "server" as const,
});

const sentBy = (senderThreadId: ThreadId, senderRunId = RunId.make(`run-${senderThreadId}`)) =>
  ({
    message: { createdBy: "agent", creationSource: "mcp", senderThreadId, senderRunId },
  }) as const;

const LINEAR_LINKED_SENDER = {
  environmentId: EnvironmentId.make("linear"),
  threadId: ThreadId.make("linear-comment-1"),
  title: "Teammate",
} as const;

const sentAt = DateTime.makeUnsafe(1_000);
const typedByUser = {
  createdAt: sentAt,
  id: USER_MESSAGE,
  role: "user",
  createdBy: "user",
  creationSource: "web",
} as const;

interface ThreadSetup {
  readonly message?: Partial<OrchestrationV2ConversationMessage>;
  readonly activeRunId?: RunId | null;
  readonly unreadable?: boolean;
  readonly earlierRun?: RunId;
  readonly recovery?: {
    readonly source: RunId;
    readonly steer?: Partial<OrchestrationV2ConversationMessage>;
    readonly noteId?: MessageId;
  };
  readonly steers?: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
  readonly extraThreads?: ReadonlyMap<
    ThreadId,
    {
      readonly shell: OrchestrationV2ThreadShell;
      readonly finishedRun?: RunId;
      readonly missingMessage?: boolean;
      readonly message?: Partial<OrchestrationV2ConversationMessage>;
      readonly restarted?: boolean;
    }
  >;
  readonly omitShells?: ReadonlyArray<ThreadId>;
}

const threadsWith = (options: ThreadSetup) => {
  replaceInboxThreads(
    new Map([
      [ProjectId.make("project-acme"), INBOX],
      [ProjectId.make("project-other"), OTHER_INBOX],
      [ProjectId.make("project-third"), THIRD_INBOX],
    ]),
  );
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [INBOX, inboxShell(INBOX, "project-acme", options.activeRunId === undefined ? RUN : null)],
    [SAME_PROJECT, shell(SAME_PROJECT, "project-acme")],
    [SAME_PROJECT_OTHER, shell(SAME_PROJECT_OTHER, "project-acme")],
    [SCRATCH_THREAD, shell(SCRATCH_THREAD, "project-scratch")],
    [OTHER_PROJECT, shell(OTHER_PROJECT, "project-other")],
    [OTHER_INBOX, inboxShell(OTHER_INBOX, "project-other")],
    [THIRD_INBOX, inboxShell(THIRD_INBOX, "project-third")],
    [LOOKALIKE_INBOX, { ...shell(LOOKALIKE_INBOX, "project-other"), title: "Inbox" }],
  ]);
  for (const omitted of options.omitShells ?? []) shells.delete(omitted);
  for (const [id, entry] of options.extraThreads ?? []) shells.set(id, entry.shell);

  return {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (
      threadId: ThreadId,
      fields: string[],
      filter: { runIds: RunId[]; messageRunIds: RunId[]; messageRoles: string[] },
    ) => {
      if (options.unreadable === true) return Effect.fail("unreadable");
      expect(fields).toEqual(["runs", "messages"]);
      expect(filter.messageRoles).toEqual(["user"]);
      expect(filter.messageRunIds).toEqual(filter.runIds);
      const extra = options.extraThreads?.get(threadId);
      if (threadId === INBOX && options.earlierRun && filter.runIds[0] === options.earlierRun) {
        return Effect.succeed({
          runs: [{ id: options.earlierRun, userMessageId: USER_MESSAGE }],
          messages: [typedByUser],
        });
      }
      if (threadId === INBOX && options.recovery && filter.runIds[0] === RUN) {
        const { source, steer } = options.recovery;
        const id =
          options.recovery.noteId ?? MessageId.make(`message:restart-continuation:${source}`);
        return Effect.succeed({
          runs: [{ id: RUN, userMessageId: id, restartContinuationOfRunId: source }],
          messages: [
            {
              id,
              role: "user",
              createdBy: "agent",
              creationSource: "server",
              notification: { source: { kind: "system" } },
            },
            ...(steer ? [{ ...typedByUser, ...steer }] : []),
          ],
        });
      }
      const runId =
        threadId === INBOX
          ? (options.recovery?.source ?? RUN)
          : (extra?.finishedRun ?? extra?.shell.activeRunId ?? RunId.make(`run-${threadId}`));
      if (filter.runIds.length !== 1 || filter.runIds[0] !== runId)
        return Effect.succeed({ runs: [], messages: [] });
      const steers =
        threadId === INBOX
          ? (options.steers ?? [])
          : extra?.restarted
            ? [{ createdAt: DateTime.makeUnsafe(3000) }]
            : [];
      const messages = [
        { ...typedByUser, ...(threadId === INBOX ? options.message : extra?.message) },
        ...steers.map((steer, index) => ({
          ...typedByUser,
          ...steer,
          id: MessageId.make(`steer-${index}`),
        })),
      ];
      return Effect.succeed({
        runs: [{ id: runId, userMessageId: messages[extra?.restarted ? 1 : 0]!.id }],
        messages: extra?.missingMessage ? [] : messages,
      });
    },
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];
};

const REFUSALS = { t3_thread_send: inboxSendRefusal, t3_thread_launch: inboxLaunchRefusal };

const refusal = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  tool: keyof typeof REFUSALS,
  args: unknown,
) =>
  REFUSALS[tool](threads, {
    inboxThreadId: INBOX,
    environmentId: HERE,
    payload: { name: tool, arguments: args },
  });

const WORKTREE = { type: "worktree", baseRef: "origin/main", startFromOrigin: true };

const CASES: ReadonlyArray<{
  readonly name: string;
  readonly tool?: keyof typeof REFUSALS;
  readonly setup?: ThreadSetup;
  readonly args: object;
  readonly refused: string | null;
}> = [
  { name: "allows the user's own message", args: { threadId: SAME_PROJECT }, refused: null },
  {
    name: "allows naming this environment",
    args: { threadId: SAME_PROJECT, environmentId: HERE },
    refused: null,
  },
  {
    name: "allows sending to another own-project thread in a run started by an own-project agent",
    setup: sentBy(SAME_PROJECT),
    args: { threadId: SAME_PROJECT_OTHER },
    refused: null,
  },
  {
    name: "allows sending back to the same-project agent that started this turn",
    setup: sentBy(SAME_PROJECT),
    args: { threadId: SAME_PROJECT },
    refused: null,
  },
  {
    name: "allows sending to an own-project thread in a run started by a Scratch thread",
    setup: sentBy(SCRATCH_THREAD),
    args: { threadId: SAME_PROJECT },
    refused: null,
  },
  {
    name: "allows sending to another project's Inbox (queued) in a run started by a Scratch thread",
    setup: sentBy(SCRATCH_THREAD),
    args: { threadId: OTHER_INBOX, mode: "queue" },
    refused: null,
  },
  {
    name: "allows sending to an own-project thread in a run started by another project's ordinary thread",
    setup: sentBy(OTHER_PROJECT),
    args: { threadId: SAME_PROJECT },
    refused: null,
  },
  {
    name: "refuses a run the app's wake note started",
    setup: {
      message: { createdBy: INBOX_WAKE_CREATED_BY, creationSource: INBOX_WAKE_CREATION_SOURCE },
    },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a server-created message even if senderThreadId is set",
    setup: {
      message: {
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: SAME_PROJECT,
      },
    },
    args: { threadId: SAME_PROJECT_OTHER },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a run started by a Linear teammate comment",
    setup: {
      message: {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: LINEAR_LINKED_SENDER,
      },
    },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a linked-sender message even if senderThreadId is set",
    setup: {
      message: {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: SCRATCH_THREAD,
        linkedSender: LINEAR_LINKED_SENDER,
      },
    },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a scheduled run",
    setup: { message: { scheduledTaskId: ScheduledTaskId.make("task-1") } },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a run a guest's message started",
    setup: {
      message: {
        context: {
          version: 1,
          records: [],
          guest: { guestMessageId: "guest-1", name: "Ada", text: "hi" } as never,
        },
      },
    },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a run whose senderThreadId is not a known internal thread",
    setup: sentBy(UNKNOWN_THREAD),
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses a run self-attributed to the Inbox itself",
    setup: sentBy(INBOX),
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses with no run under way",
    setup: { activeRunId: null },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_NOT_ALLOWED,
  },
  {
    name: "refuses when the run cannot be read",
    setup: { unreadable: true },
    args: { threadId: SAME_PROJECT },
    refused: INBOX_SEND_UNREADABLE,
  },
  {
    name: "refuses another project's thread",
    args: { threadId: OTHER_PROJECT },
    refused: INBOX_SEND_OTHER_PROJECT,
  },
  {
    name: "allows another project's Inbox as a queued run",
    args: { threadId: OTHER_INBOX, mode: "queue" },
    refused: null,
  },
  {
    name: "refuses another project's Inbox with the default mode, which can join its run",
    args: { threadId: OTHER_INBOX },
    refused: INBOX_SEND_NEEDS_QUEUE,
  },
  {
    name: "refuses another project's Inbox in auto mode",
    args: { threadId: OTHER_INBOX, mode: "auto" },
    refused: INBOX_SEND_NEEDS_QUEUE,
  },
  {
    name: "refuses steering another project's Inbox",
    args: { threadId: OTHER_INBOX, mode: "steer" },
    refused: INBOX_SEND_NEEDS_QUEUE,
  },
  {
    name: "keeps any mode for its own project's threads",
    args: { threadId: SAME_PROJECT, mode: "steer" },
    refused: null,
  },
  {
    name: "refuses a thread of another project only named Inbox",
    args: { threadId: LOOKALIKE_INBOX, mode: "queue" },
    refused: INBOX_SEND_OTHER_PROJECT,
  },
  {
    name: "refuses another environment",
    args: { threadId: SAME_PROJECT, environmentId: "environment-elsewhere" },
    refused: INBOX_SEND_OTHER_PROJECT,
  },
  {
    name: "refuses another project's Inbox in another environment",
    args: { threadId: OTHER_INBOX, environmentId: "environment-elsewhere", mode: "queue" },
    refused: INBOX_SEND_OTHER_PROJECT,
  },
  {
    name: "allows its own project's thread in a run another project's Inbox started",
    setup: sentBy(OTHER_INBOX),
    args: { threadId: SAME_PROJECT },
    refused: null,
  },
  {
    name: "allows sending back to the sending Inbox in a run it started",
    setup: sentBy(OTHER_INBOX),
    args: { threadId: OTHER_INBOX, mode: "queue" },
    refused: null,
  },
  {
    name: "allows a third project's Inbox (queued) in a run another Inbox started",
    setup: sentBy(OTHER_INBOX),
    args: { threadId: THIRD_INBOX, mode: "queue" },
    refused: null,
  },
  {
    name: "refuses a third project's Inbox without queue mode in a run another Inbox started",
    setup: sentBy(OTHER_INBOX),
    args: { threadId: THIRD_INBOX },
    refused: INBOX_SEND_NEEDS_QUEUE,
  },
  {
    name: "refuses another project's ordinary thread in a run another Inbox started",
    setup: sentBy(OTHER_INBOX),
    args: { threadId: OTHER_PROJECT },
    refused: INBOX_SEND_OTHER_PROJECT,
  },
  { name: "refuses the Inbox itself", args: { threadId: INBOX }, refused: INBOX_SEND_SELF },
  {
    name: "refuses a thread it cannot read",
    args: { threadId: "thread-gone" },
    refused: INBOX_SEND_UNREADABLE,
  },
  { name: "refuses a call with no target", args: {}, refused: INBOX_SEND_UNREADABLE },
  {
    name: "launches into a new worktree of its project",
    tool: "t3_thread_launch",
    args: { title: "Fix", workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "launches naming its own project and environment",
    tool: "t3_thread_launch",
    args: { projectId: "project-acme", environmentId: HERE, workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "launches in a run another project's Inbox started",
    tool: "t3_thread_launch",
    setup: sentBy(OTHER_INBOX),
    args: { workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "launches in a run started by a Scratch thread",
    tool: "t3_thread_launch",
    setup: sentBy(SCRATCH_THREAD),
    args: { workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "launches in a run started by a same-project agent thread",
    tool: "t3_thread_launch",
    setup: sentBy(SAME_PROJECT),
    args: { workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "launches in a run started by another project's ordinary thread",
    tool: "t3_thread_launch",
    setup: sentBy(LOOKALIKE_INBOX),
    args: { workspaceStrategy: WORKTREE },
    refused: null,
  },
  {
    name: "refuses a launch in a run the app's wake note started",
    tool: "t3_thread_launch",
    setup: {
      message: { createdBy: INBOX_WAKE_CREATED_BY, creationSource: INBOX_WAKE_CREATION_SOURCE },
    },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch in a run started by a Linear teammate comment",
    tool: "t3_thread_launch",
    setup: {
      message: {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: LINEAR_LINKED_SENDER,
      },
    },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch in a scheduled run",
    tool: "t3_thread_launch",
    setup: { message: { scheduledTaskId: ScheduledTaskId.make("task-1") } },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch in a guest-started run",
    tool: "t3_thread_launch",
    setup: {
      message: {
        context: {
          version: 1,
          records: [],
          guest: { guestMessageId: "guest-1", name: "Ada", text: "hi" } as never,
        },
      },
    },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch when senderThreadId is not a known internal thread",
    tool: "t3_thread_launch",
    setup: sentBy(UNKNOWN_THREAD),
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch with no run under way",
    tool: "t3_thread_launch",
    setup: { activeRunId: null },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_NOT_ALLOWED,
  },
  {
    name: "refuses a launch in another project",
    tool: "t3_thread_launch",
    args: { projectId: "project-other", workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_OTHER_PROJECT,
  },
  {
    name: "refuses a launch in another environment",
    tool: "t3_thread_launch",
    args: { environmentId: "environment-elsewhere", workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_OTHER_PROJECT,
  },
  {
    name: "refuses a scratch launch",
    tool: "t3_thread_launch",
    args: { scratch: true },
    refused: INBOX_LAUNCH_OTHER_PROJECT,
  },
  {
    name: "refuses a delegated launch",
    tool: "t3_thread_launch",
    args: {
      delegatedFrom: { environmentId: "environment-elsewhere" },
      workspaceStrategy: WORKTREE,
    },
    refused: INBOX_LAUNCH_DELEGATED,
  },
  {
    name: "refuses a launch with no workspace",
    tool: "t3_thread_launch",
    args: { title: "Fix" },
    refused: INBOX_LAUNCH_NEEDS_WORKTREE,
  },
  {
    name: "refuses a launch in the project checkout",
    tool: "t3_thread_launch",
    args: { workspaceStrategy: { type: "root" } },
    refused: INBOX_LAUNCH_NEEDS_WORKTREE,
  },
  {
    name: "refuses a launch when the run cannot be read",
    tool: "t3_thread_launch",
    setup: { unreadable: true },
    args: { workspaceStrategy: WORKTREE },
    refused: INBOX_LAUNCH_UNREADABLE,
  },
  {
    name: "refuses a launch it cannot read",
    tool: "t3_thread_launch",
    args: { workspaceStrategy: { type: "worktree" } },
    refused: INBOX_LAUNCH_UNREADABLE,
  },
];

it.effect.each(CASES)("$name", ({ tool, setup, args, refused }) =>
  Effect.gen(function* () {
    expect(yield* refusal(threadsWith(setup ?? {}), tool ?? "t3_thread_send", args)).toBe(refused);
  }),
);

it.effect(
  "allows multi-hop active chains (Scratch -> other Inbox -> Inbox -> thread / third Inbox / launch)",
  () =>
    Effect.gen(function* () {
      const threads = threadsWith({
        ...sentBy(OTHER_INBOX),
        extraThreads: new Map([
          [
            OTHER_INBOX,
            {
              shell: inboxShell(OTHER_INBOX, "project-other", RunId.make(`run-${OTHER_INBOX}`)),
              ...sentBy(SCRATCH_THREAD),
            },
          ],
          [
            SCRATCH_THREAD,
            {
              shell: shell(SCRATCH_THREAD, "project-scratch", RunId.make(`run-${SCRATCH_THREAD}`)),
              message: typedByUser,
            },
          ],
        ]),
      });
      expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT })).toBeNull();
      expect(
        yield* refusal(threads, "t3_thread_send", { threadId: THIRD_INBOX, mode: "queue" }),
      ).toBeNull();
      expect(
        yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE }),
      ).toBeNull();
      expect(yield* refusal(threads, "t3_thread_send", { threadId: SCRATCH_THREAD })).toBeNull();
      expect(
        yield* refusal(threads, "t3_thread_send", { threadId: OTHER_INBOX, mode: "queue" }),
      ).toBeNull();
    }),
);

it.effect("allows internal relays after PR checks pass or a merge, even across recovery", () =>
  Effect.gen(function* () {
    const pullRequest = {
      host: "github.com",
      repository: "example/repo",
      number: 1,
      watchStartedAt: "2026-01-01T00:00:00Z",
      headSha: "abc1234",
    };
    const notice = {
      id: MessageId.make("message:pr-watch:checks"),
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "monitor", pullRequest },
        outcome: "completed",
        summary: "Checks passed",
      },
    } as const;
    const relay = (
      message: Partial<OrchestrationV2ConversationMessage>,
      sender = SAME_PROJECT,
    ): ThreadSetup => ({
      ...sentBy(sender),
      extraThreads: new Map([
        [SAME_PROJECT, { shell: shell(SAME_PROJECT, "project-acme"), message }],
        [
          SCRATCH_THREAD,
          { shell: shell(SCRATCH_THREAD, "project-scratch"), ...sentBy(SAME_PROJECT) },
        ],
      ]),
    });
    const merged = {
      ...notice,
      notification: {
        ...notice.notification,
        source: {
          kind: "monitor",
          pullRequest: { ...pullRequest, headSha: null, watchEnded: true },
        },
        summary: "Merged",
      },
    } as const;
    for (const setup of [
      relay(notice),
      { ...relay(merged, SCRATCH_THREAD), recovery: { source: RunId.make("original") } },
    ]) {
      const threads = threadsWith(setup);
      expect(
        yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT_OTHER }),
      ).toBeNull();
      expect(
        yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE }),
      ).toBeNull();
    }
    for (const setup of [
      { message: notice },
      relay({ ...notice, id: MessageId.make("message:unrelated") }),
      relay({ ...notice, notification: { ...notice.notification, outcome: "updated" } }),
      relay({ ...notice, notification: { ...notice.notification, source: { kind: "monitor" } } }),
      { ...relay(notice), steers: [{ linkedSender: LINEAR_LINKED_SENDER }] },
    ]) {
      const threads = threadsWith(setup);
      expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT_OTHER })).toBe(
        INBOX_SEND_NOT_ALLOWED,
      );
      expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBe(
        INBOX_LAUNCH_NOT_ALLOWED,
      );
    }
  }),
);

it.effect("allows a reply to an earlier Inbox across several relays", () =>
  Effect.gen(function* () {
    const threads = threadsWith({
      ...sentBy(OTHER_INBOX),
      extraThreads: new Map([
        [
          OTHER_INBOX,
          {
            shell: inboxShell(OTHER_INBOX, "project-other", RunId.make(`run-${OTHER_INBOX}`)),
            ...sentBy(THIRD_INBOX),
          },
        ],
        [
          THIRD_INBOX,
          {
            shell: inboxShell(THIRD_INBOX, "project-third", RunId.make(`run-${THIRD_INBOX}`)),
            message: typedByUser,
          },
        ],
      ]),
    });
    expect(
      yield* refusal(threads, "t3_thread_send", { threadId: THIRD_INBOX, mode: "queue" }),
    ).toBeNull();
    expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT })).toBeNull();
  }),
);

it.effect("checks each run once when steers link two active runs in both directions", () =>
  Effect.gen(function* () {
    const threads = threadsWith({
      ...sentBy(SAME_PROJECT),
      extraThreads: new Map([
        [
          SAME_PROJECT,
          {
            shell: shell(SAME_PROJECT, "project-acme", RunId.make(`run-${SAME_PROJECT}`)),
            ...sentBy(INBOX, RUN),
          },
        ],
      ]),
    });
    expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT_OTHER })).toBeNull();
    expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBeNull();
  }),
);

it.effect("resumes the same requester and checks steers on both sides of a restart", () =>
  Effect.gen(function* () {
    const source = RunId.make("original");
    const request = sentBy(OTHER_PROJECT);
    const threads = threadsWith({
      ...request,
      recovery: { source, steer: sentBy(SCRATCH_THREAD).message },
    });
    expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT })).toBeNull();
    expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBeNull();
    expect(yield* refusal(threads, "t3_thread_send", { threadId: OTHER_PROJECT })).toBeNull();
    expect(yield* refusal(threads, "t3_thread_send", { threadId: SCRATCH_THREAD })).toBeNull();
    const external = { linkedSender: LINEAR_LINKED_SENDER };
    for (const setup of [
      { ...request, recovery: { source }, steers: [external] },
      { ...request, recovery: { source, steer: external } },
      { ...request, recovery: { source: RUN } },
      { ...request, recovery: { source, noteId: MessageId.make("unrelated-wake") } },
      { message: { ...request.message, creationSource: "server" as const }, recovery: { source } },
    ]) {
      const denied = threadsWith(setup);
      expect(yield* refusal(denied, "t3_thread_send", { threadId: SAME_PROJECT })).toBe(
        INBOX_SEND_NOT_ALLOWED,
      );
      expect(yield* refusal(denied, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBe(
        INBOX_LAUNCH_NOT_ALLOWED,
      );
    }
  }),
);

it.effect(
  "allows a fresh launch when the requesting thread came from an earlier run of this Inbox",
  () =>
    Effect.gen(function* () {
      const prior = RunId.make("earlier");
      const threads = threadsWith({
        ...sentBy(SAME_PROJECT),
        earlierRun: prior,
        extraThreads: new Map([
          [SAME_PROJECT, { shell: shell(SAME_PROJECT, "project-acme"), ...sentBy(INBOX, prior) }],
        ]),
      });
      expect(
        yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE }),
      ).toBeNull();
      expect(
        yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT_OTHER }),
      ).toBeNull();
    }),
);

it.effect("allows sends and launches after a long relay and still checks its origin", () =>
  Effect.gen(function* () {
    const chain = Array.from({ length: 70 }, (_, i) => ThreadId.make(`thread-hop-${i}`));
    for (const trusted of [true, false]) {
      const threads = threadsWith({
        ...sentBy(chain[0]!),
        extraThreads: new Map(
          chain.map((id, index) => {
            const upstream = chain[index + 1];
            return [
              id,
              {
                shell: shell(id, "project-chain"),
                message: upstream
                  ? sentBy(upstream).message
                  : trusted
                    ? typedByUser
                    : { linkedSender: LINEAR_LINKED_SENDER },
              },
            ];
          }),
        ),
      });
      expect(yield* refusal(threads, "t3_thread_send", { threadId: chain.at(-1) })).toBe(
        trusted ? null : INBOX_SEND_NOT_ALLOWED,
      );
      expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBe(
        trusted ? null : INBOX_LAUNCH_NOT_ALLOWED,
      );
    }
  }),
);

it.effect(
  "uses the original run after queue promotion, restart and delivery during a later run",
  () =>
    Effect.gen(function* () {
      for (const active of [null, RunId.make("unrelated")]) {
        const threads = threadsWith({
          message: {
            ...sentBy(OTHER_INBOX, RunId.make("old-sender")).message,
            createdAt: DateTime.makeUnsafe(2000),
          },
          extraThreads: new Map([
            [
              OTHER_INBOX,
              {
                shell: inboxShell(OTHER_INBOX, "project-other", active),
                finishedRun: RunId.make("old-sender"),
                restarted: true,
                ...sentBy(SCRATCH_THREAD),
              },
            ],
          ]),
        });
        expect(
          yield* refusal(threads, "t3_thread_send", { threadId: SCRATCH_THREAD, mode: "queue" }),
        ).toBeNull();
        expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT })).toBeNull();
      }
    }),
);

it.effect(
  "checks steered sources alongside the opening message and refuses unreadable histories",
  () =>
    Effect.gen(function* () {
      const steered = threadsWith({
        steers: Array.from({ length: 70 }, () => sentBy(SCRATCH_THREAD).message),
      });
      expect(yield* refusal(steered, "t3_thread_send", { threadId: SCRATCH_THREAD })).toBeNull();
      expect(
        yield* refusal(steered, "t3_thread_send", { threadId: SAME_PROJECT_OTHER }),
      ).toBeNull();
      for (const threads of [
        threadsWith({ steers: [{ linkedSender: LINEAR_LINKED_SENDER }] }),
        threadsWith(sentBy(SAME_PROJECT, RunId.make("missing"))),
        threadsWith({
          message: { ...sentBy(OTHER_INBOX).message, createdAt: DateTime.makeUnsafe(5000) },
          extraThreads: new Map([
            [
              OTHER_INBOX,
              {
                shell: inboxShell(OTHER_INBOX, "project-other", RunId.make("newer-run")),
                finishedRun: RunId.make(`run-${OTHER_INBOX}`),
                message: { linkedSender: LINEAR_LINKED_SENDER },
              },
            ],
          ]),
        }),
        threadsWith({
          ...sentBy(SAME_PROJECT),
          extraThreads: new Map([
            [SAME_PROJECT, { shell: shell(SAME_PROJECT, "project-acme"), missingMessage: true }],
          ]),
        }),
        threadsWith({
          message: { createdBy: "agent", creationSource: "mcp", senderThreadId: SAME_PROJECT },
        }),
      ]) {
        expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT_OTHER })).toBe(
          INBOX_SEND_NOT_ALLOWED,
        );
        expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBe(
          INBOX_LAUNCH_NOT_ALLOWED,
        );
      }
    }),
);

it.effect("keeps an in-flight relayed run working after the sending Inbox is reset", () =>
  Effect.gen(function* () {
    const replacement = ThreadId.make("thread-other-inbox-replacement");
    const threads = threadsWith({ ...sentBy(OTHER_INBOX), omitShells: [OTHER_INBOX] });
    recordInboxThread(ProjectId.make("project-other"), replacement);
    expect(yield* refusal(threads, "t3_thread_send", { threadId: SAME_PROJECT })).toBeNull();
    expect(yield* refusal(threads, "t3_thread_launch", { workspaceStrategy: WORKTREE })).toBeNull();
    expect(
      yield* refusal(threads, "t3_thread_send", { threadId: THIRD_INBOX, mode: "queue" }),
    ).toBeNull();
  }),
);

it.effect("refuses sending to a retired Inbox after it was reset", () =>
  Effect.gen(function* () {
    const replacement = ThreadId.make("thread-other-inbox-replacement");
    const threads = threadsWith({});
    recordInboxThread(ProjectId.make("project-other"), replacement);
    expect(
      yield* refusal(threads, "t3_thread_send", { threadId: OTHER_INBOX, mode: "queue" }),
    ).toBe(INBOX_SEND_OTHER_PROJECT);
  }),
);
