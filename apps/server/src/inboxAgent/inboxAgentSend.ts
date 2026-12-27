import {
  EnvironmentId,
  type OrchestrationV2ConversationMessage,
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

export const INBOX_SEND_NOT_ALLOWED =
  "The Inbox messages threads only in a turn started by the user or an internal agent thread. Tell the user what you would send instead.";
export const INBOX_SEND_OTHER_PROJECT =
  "In this environment the Inbox can message its own project's threads, other Inboxes and threads in this conversation. Route new requests for other projects through their Inbox.";
export const INBOX_SEND_NEEDS_QUEUE =
  'The Inbox messages another project\'s Inbox only as a new run. Retry with mode "queue".';
export const INBOX_SEND_SELF = "The Inbox cannot message itself.";
export const INBOX_SEND_UNREADABLE =
  "The Inbox could not confirm this send is allowed, so nothing was sent.";

export const INBOX_LAUNCH_NOT_ALLOWED =
  "The Inbox starts threads only in a turn started by the user or an internal agent thread. Tell the user what thread you would start instead.";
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
  | "senderRunId"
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
    message.senderRunId === undefined &&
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
function isInternalAgentMessage(
  message: TurnMessage,
  inboxThreadId: ThreadId,
): message is TurnMessage & { readonly senderThreadId: ThreadId; readonly senderRunId: RunId } {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.creationSource === "mcp" &&
    message.senderThreadId !== undefined &&
    message.senderRunId !== undefined &&
    message.senderThreadId !== inboxThreadId &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined
  );
}

function isServerNote(message: TurnMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.creationSource === "server" &&
    message.senderThreadId === undefined &&
    message.senderRunId === undefined &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined &&
    message.context?.guest === undefined
  );
}

function isRestartNote(message: OrchestrationV2ConversationMessage, source: RunId): boolean {
  return (
    isServerNote(message) &&
    message.id === `message:restart-continuation:${source}` &&
    message.notification?.source.kind === "system"
  );
}

// Only passing checks and merges are completed. Updates can carry external comments.
function isPullRequestCompletion(message: OrchestrationV2ConversationMessage): boolean {
  return (
    isServerNote(message) &&
    message.id.startsWith("message:pr-watch:") &&
    message.notification?.source.kind === "monitor" &&
    message.notification.source.pullRequest !== undefined &&
    message.notification.outcome === "completed"
  );
}

const actingInbox = Effect.fn("InboxAgent.actingInbox")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  inboxThreadId: ThreadId,
) {
  const inbox = yield* threads.getThreadShell(inboxThreadId);
  const runId = inbox?.activeRunId ?? null;
  if (inbox === null || runId === null) return null;
  const senders = new Set<ThreadId>();
  // The same threads can talk back and forth, including steers into an already visited run.
  // Map iteration visits entries added below, so each distinct run is read once.
  const pending = new Map<RunId, ThreadId>([[runId, inboxThreadId]]);
  for (const [id, threadId] of pending) {
    const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [id],
      messageRunIds: [id],
      messageRoles: ["user"],
    });
    const run = runs.find((candidate) => candidate.id === id);
    if (!run || !messages.some((message) => message.id === run.userMessageId)) return null;

    // A steer can replace userMessageId. Skip only the server's own recovery note and
    // check the opening message and all steers on both sides of the restart.
    const source = run.restartContinuationOfRunId;
    const note =
      source === undefined ? undefined : messages.find((message) => isRestartNote(message, source));
    if (source !== undefined) {
      const owner = pending.get(source);
      if (!note || source === id || (owner !== undefined && owner !== threadId)) return null;
      pending.set(source, threadId);
    }
    for (const message of messages) {
      if (message === note || isUserTypedMessage(message)) continue;
      if (
        isPullRequestCompletion(message) &&
        threadId !== inboxThreadId &&
        !isKnownInboxThread(threadId)
      )
        continue;
      if (!isInternalAgentMessage(message, threadId)) return null;
      const { senderThreadId: sender, senderRunId } = message;
      const previous = pending.get(senderRunId);
      if (previous !== undefined && previous !== sender) return null;
      if (!senders.has(sender)) {
        const shell = yield* threads.getThreadShell(sender);
        if (shell === null) {
          // Reset deletes the old Inbox. It cannot be messaged again.
          if (isKnownInboxThread(sender) && !isInboxThread(sender)) continue;
          return null;
        }
        senders.add(sender);
      }
      pending.set(senderRunId, sender);
    }
  }
  return { inbox, senders };
});

interface InboxCallInput {
  readonly inboxThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly payload: unknown;
}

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
    if (targetShell.projectId === acting.inbox.projectId) return null;
    if (!isInboxThread(target.threadId)) {
      return acting.senders.has(target.threadId) ? null : INBOX_SEND_OTHER_PROJECT;
    }
    // Only "queue" always starts its own run there; "auto" (the default) and steers can join an
    // unrelated active run (such as a wake or teammate turn) instead of starting a clean turn.
    return target.mode === "queue" ? null : INBOX_SEND_NEEDS_QUEUE;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => INBOX_SEND_UNREADABLE)),
);

/**
 * Why an Inbox may not make this `t3_thread_launch` call, or null when it may. It may launch only
 * while its active run answers the user's own message or an internal agent thread's MCP send,
 * only in its own project in this environment, and always into a new worktree.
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
    if (launch.projectId !== undefined && launch.projectId !== acting.inbox.projectId) {
      return INBOX_LAUNCH_OTHER_PROJECT;
    }
    return null;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => INBOX_LAUNCH_UNREADABLE)),
);
