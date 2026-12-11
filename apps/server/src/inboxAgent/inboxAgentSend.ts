import {
  EnvironmentId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isInboxThread, isKnownInboxThread } from "./inboxAgentThreads.ts";

export const MAX_INBOX_CHAIN_HOPS = 8;

export const INBOX_SEND_NOT_ALLOWED =
  "The Inbox messages threads only in a turn started by the user or an internal agent thread. Tell the user what you would send instead.";
export const INBOX_SEND_OTHER_PROJECT =
  "The Inbox messages only its own project's threads and other projects' Inboxes, in this environment. To reach another project's thread, message that project's Inbox.";
export const INBOX_SEND_LOOP =
  "The Inbox cannot message a thread already in this turn's sender chain, or continue past the hop limit. Answer in your reply instead.";
export const INBOX_SEND_NEEDS_QUEUE =
  'The Inbox messages another project\'s Inbox only as a new run. Retry with mode "queue".';
export const INBOX_SEND_SELF = "The Inbox cannot message itself.";
export const INBOX_SEND_UNREADABLE =
  "The Inbox could not confirm this send is allowed, so nothing was sent.";

export const INBOX_LAUNCH_NOT_ALLOWED =
  "The Inbox starts threads only in a turn started by the user or an internal agent thread. Tell the user what thread you would start instead.";
export const INBOX_LAUNCH_LOOP =
  "This turn's sender chain reached the hop limit, so no thread was started. Answer in your reply instead.";
export const INBOX_LAUNCH_OTHER_PROJECT =
  "The Inbox starts threads only in its own project in this environment. Omit projectId, environmentId and scratch.";
export const INBOX_LAUNCH_DELEGATED = "The Inbox cannot start delegated tasks. Omit delegatedFrom.";
export const INBOX_LAUNCH_NEEDS_WORKTREE =
  'The Inbox starts every thread in its own worktree. Retry with workspaceStrategy {type: "worktree", baseRef: "origin/<default branch>", startFromOrigin: true}.';
export const INBOX_LAUNCH_UNREADABLE =
  "The Inbox could not confirm this launch is allowed, so no thread was started.";

const SendCall = Schema.Struct({
  arguments: Schema.Struct({
    threadId: ThreadId,
    environmentId: Schema.optional(EnvironmentId),
    mode: Schema.optional(Schema.String),
  }),
});
const decodeSendCall = Schema.decodeUnknownOption(SendCall);

const LaunchCall = Schema.Struct({
  arguments: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    environmentId: Schema.optional(EnvironmentId),
    scratch: Schema.optional(Schema.Boolean),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    delegatedFrom: Schema.optional(Schema.Unknown),
  }),
});
const decodeLaunchCall = Schema.decodeUnknownOption(LaunchCall);

type TurnMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "role"
  | "createdBy"
  | "creationSource"
  | "senderThreadId"
  | "linkedSender"
  | "scheduledTaskId"
  | "context"
>;

/** The user's own words, typed in the thread: not another agent's, a schedule's or a guest's. */
function isUserTypedMessage(message: TurnMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined
  );
}

/**
 * A `t3_thread_send` from any internal T3 Code agent thread in this environment (which stamps the
 * caller as `senderThreadId` with `creationSource: "mcp"`). Refuses server wakes, Linear/remote
 * `linkedSender` messages, scheduled runs, and guest messages.
 */
function isInternalAgentMessage(message: TurnMessage, inboxThreadId: ThreadId): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.creationSource === "mcp" &&
    message.senderThreadId !== undefined &&
    message.senderThreadId !== inboxThreadId &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined
  );
}

const runUserMessage = Effect.fn("InboxAgent.runUserMessage")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return null;
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageIds: [run.userMessageId],
  });
  return messages.find((candidate) => candidate.id === run.userMessageId) ?? null;
});

/**
 * The Inbox's shell, active sender chain, and whether the chain hit a cycle or hop limit.
 * Returns null unless the active run answers a direct user message or an internal agent thread's
 * MCP send.
 */
const actingInbox = Effect.fn("InboxAgent.actingInbox")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  inboxThreadId: ThreadId,
) {
  const inbox = yield* threads.getThreadShell(inboxThreadId);
  const runId = inbox?.activeRunId ?? null;
  if (inbox === null || runId === null) return null;
  const message = yield* runUserMessage(threads, inboxThreadId, runId);
  if (message === null) return null;
  if (isUserTypedMessage(message)) {
    return { inbox, ancestors: new Set<ThreadId>(), looped: false };
  }
  if (!isInternalAgentMessage(message, inboxThreadId)) return null;

  const firstSender = message.senderThreadId!;
  const firstSenderShell = yield* threads.getThreadShell(firstSender);
  if (firstSenderShell === null && !isKnownInboxThread(firstSender)) return null;

  const ancestors = new Set<ThreadId>([inboxThreadId, firstSender]);
  let senderShell: OrchestrationV2ThreadShell | null = firstSenderShell;
  let hops = 1;
  let looped = false;
  while (senderShell !== null && senderShell.activeRunId !== null) {
    const upstream = yield* runUserMessage(threads, senderShell.id, senderShell.activeRunId);
    const nextSender = upstream?.senderThreadId;
    if (nextSender === undefined) break;
    if (ancestors.has(nextSender) || hops >= MAX_INBOX_CHAIN_HOPS) {
      looped = true;
      break;
    }
    ancestors.add(nextSender);
    hops += 1;
    senderShell = yield* threads.getThreadShell(nextSender);
  }
  return { inbox, ancestors, looped };
});

interface InboxCallInput {
  readonly inboxThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly payload: unknown;
}

/**
 * Why an Inbox may not make this `t3_thread_send` call, or null when it may: in this environment,
 * never to itself, only in a user or internal-agent turn, targeting its own project or (queued)
 * another project's Inbox without looping or exceeding `MAX_INBOX_CHAIN_HOPS`.
 */
export const inboxSendRefusal = Effect.fn("InboxAgent.sendRefusal")(
  function* (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    input: InboxCallInput,
  ) {
    const call = decodeSendCall(input.payload);
    if (Option.isNone(call)) return INBOX_SEND_UNREADABLE;
    const target = call.value.arguments;
    if (target.environmentId !== undefined && target.environmentId !== input.environmentId) {
      return INBOX_SEND_OTHER_PROJECT;
    }
    if (target.threadId === input.inboxThreadId) return INBOX_SEND_SELF;

    const acting = yield* actingInbox(threads, input.inboxThreadId);
    if (acting === null) return INBOX_SEND_NOT_ALLOWED;

    const targetShell = yield* threads.getThreadShell(target.threadId);
    if (targetShell === null) return INBOX_SEND_UNREADABLE;
    const ownProject = targetShell.projectId === acting.inbox.projectId;
    // A user's thread titled "Inbox" is not one: only the server's record names a project's Inbox.
    if (!ownProject && !isInboxThread(target.threadId)) return INBOX_SEND_OTHER_PROJECT;
    if (acting.ancestors.has(target.threadId) || acting.looped) return INBOX_SEND_LOOP;
    if (ownProject) return null;
    // Only "queue" always starts its own run there; "auto" (the default) and steers can join an
    // unrelated active run (such as a wake or teammate turn) instead of starting a clean turn.
    return target.mode === "queue" ? null : INBOX_SEND_NEEDS_QUEUE;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => INBOX_SEND_UNREADABLE)),
);

/**
 * Why an Inbox may not make this `t3_thread_launch` call, or null when it may. It may launch only
 * while its active run answers the user's own message or an internal agent thread's MCP send
 * (within the hop limit), only in its own project in this environment, and always into a new
 * worktree. Anything it cannot read refuses.
 */
export const inboxLaunchRefusal = Effect.fn("InboxAgent.launchRefusal")(
  function* (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    input: InboxCallInput,
  ) {
    const call = decodeLaunchCall(input.payload);
    if (Option.isNone(call)) return INBOX_LAUNCH_UNREADABLE;
    const launch = call.value.arguments;
    if (
      launch.scratch === true ||
      (launch.environmentId !== undefined && launch.environmentId !== input.environmentId)
    ) {
      return INBOX_LAUNCH_OTHER_PROJECT;
    }
    if (launch.delegatedFrom !== undefined) return INBOX_LAUNCH_DELEGATED;
    if (launch.workspaceStrategy?.type !== "worktree") return INBOX_LAUNCH_NEEDS_WORKTREE;

    const acting = yield* actingInbox(threads, input.inboxThreadId);
    if (acting === null) return INBOX_LAUNCH_NOT_ALLOWED;
    if (acting.looped) return INBOX_LAUNCH_LOOP;
    if (launch.projectId !== undefined && launch.projectId !== acting.inbox.projectId) {
      return INBOX_LAUNCH_OTHER_PROJECT;
    }
    return null;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => INBOX_LAUNCH_UNREADABLE)),
);
