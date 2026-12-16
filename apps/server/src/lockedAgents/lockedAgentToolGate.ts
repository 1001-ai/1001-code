import {
  INBOX_FORWARD_TOOL_NAME,
  type LockedAgentKind,
  type ThreadId,
  lockedAgentToolAllowed,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type McpServer, McpSchema } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { inboxForwardRefusal } from "../inboxAgent/inboxAgentForward.ts";
import { inboxLaunchRefusal, inboxSendRefusal } from "../inboxAgent/inboxAgentSend.ts";
import { isInboxThread } from "../inboxAgent/inboxAgentThreads.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { lockedAgentKindOf } from "./lockedAgentKind.ts";
import { isVerifier, verifierTool } from "../workflows/verification.ts";

/**
 * Whether the calling thread is a locked agent (Inbox or voice agent). Used by `McpHttpServer`'s
 * deferred listing so locked agents always list their small fixed allowlist directly instead of
 * intersecting it with `DIRECT_TOOLS` / `PROXY_DIRECT_TOOLS` (which drops every Inbox tool except
 * `orchestrator_capabilities` and every voice tool).
 */
export const makeIsLockedAgent = Effect.gen(function* () {
  const threads = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
  );
  const kinds = new Map<ThreadId, LockedAgentKind | null>();
  return Effect.fnUntraced(function* (threadId: ThreadId | undefined) {
    if (threadId === undefined) return false;
    if (isInboxThread(threadId) || isVerifier(threadId)) return true;
    if (threads === undefined) return false;
    let kind = kinds.get(threadId);
    if (kind === undefined) {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return false;
      kind = lockedAgentKindOf(shell);
      kinds.set(threadId, kind);
      if (kinds.size > 2_000) kinds.delete(kinds.keys().next().value!);
    }
    return kind !== null;
  });
});

/**
 * The check behind T3's MCP server for every tool, on lists and calls: a locked agent thread gets
 * its own kind's tools only, no other caller gets the voice agent's, and a thread that cannot be
 * read gets nothing. An Inbox's `t3_thread_send`, `t3_thread_launch` and `inbox_forward` also
 * need `inboxSendRefusal`, `inboxLaunchRefusal` and `inboxForwardRefusal` to allow them.
 */
export const makeToolGate = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A voice agent thread's kind never changes, so one read a thread is enough.
  const kinds = new Map<ThreadId, LockedAgentKind | null>();
  // Untraced: it runs once per tool on every list request.
  return Effect.fnUntraced(function* ({ method, target, payload }: McpServer.MiddlewareOptions) {
    if (method !== "tools/list" && method !== "tools/call") return true;
    const scope = Option.getOrUndefined(
      yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
    );
    const threadId = scope?.thread?.threadId;
    if (scope === undefined || threadId === undefined) return lockedAgentToolAllowed(target, null);
    if (isVerifier(threadId)) return verifierTool(target);
    if (isInboxThread(threadId)) {
      const check =
        method !== "tools/call"
          ? null
          : target === "t3_thread_send"
            ? inboxSendRefusal
            : target === "t3_thread_launch"
              ? inboxLaunchRefusal
              : target === INBOX_FORWARD_TOOL_NAME
                ? inboxForwardRefusal
                : null;
      if (check !== null) {
        const refusal = yield* check(threads, {
          inboxThreadId: threadId,
          environmentId: scope.environmentId,
          payload,
        });
        if (refusal !== null) return yield* new McpSchema.InvalidRequest({ message: refusal });
      }
      return lockedAgentToolAllowed(target, "inbox");
    }
    let kind = kinds.get(threadId);
    if (kind === undefined) {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return false;
      kind = lockedAgentKindOf(shell);
      kinds.set(threadId, kind);
      if (kinds.size > 2_000) kinds.delete(kinds.keys().next().value!);
    }
    return lockedAgentToolAllowed(target, kind);
  });
});
