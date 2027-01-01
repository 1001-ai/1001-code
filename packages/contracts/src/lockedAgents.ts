import { BOARD_LIST_TOOL_NAME, BOARD_READ_TOOL_NAME } from "./board.ts";
import { INBOX_FORWARD_TOOL_NAME } from "./inboxAgent.ts";
import { MEMORY_PROPOSE_TOOL_NAME, MEMORY_WITHDRAW_TOOL_NAME } from "./memory.ts";
import { ProviderDriverKind } from "./providerInstance.ts";
import {
  VOICE_AGENT_BOARD_TOOL_NAME,
  VOICE_AGENT_SEND_MESSAGE_TOOL_NAME,
  VOICE_AGENT_SHOW_MEDIA_TOOL_NAME,
} from "./voiceAgent.ts";

/**
 * A locked agent is a thread that runs on a locked provider adapter with only its own tools: no
 * shell, no file tools, no built-ins. The server knows which threads are locked (the voice agent's
 * from its lineage, a project's Inbox from the server's own record), so the lock, the MCP gate and
 * the guard all follow the thread itself.
 */
export type LockedAgentKind = "voice" | "inbox";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

/**
 * Provider drivers a locked agent of each kind may run on, in preference order. Only adapters with
 * an equivalent tool lock belong here.
 */
export const LOCKED_AGENT_DRIVERS: Readonly<
  Record<LockedAgentKind, ReadonlyArray<ProviderDriverKind>>
> = {
  voice: [CLAUDE_DRIVER],
  inbox: [CLAUDE_DRIVER, ANTIGRAVITY_DRIVER, CODEX_DRIVER],
};

/** Whether a locked agent of this kind may run on the given provider driver. */
export function lockedAgentDriverAllowed(
  driver: ProviderDriverKind,
  kind: LockedAgentKind,
): boolean {
  return LOCKED_AGENT_DRIVERS[kind].includes(driver);
}

/** Every tool a locked agent of each kind may list or call. Nothing else reaches it. */
export const LOCKED_AGENT_TOOL_NAMES: Readonly<Record<LockedAgentKind, ReadonlyArray<string>>> = {
  voice: [
    VOICE_AGENT_BOARD_TOOL_NAME,
    VOICE_AGENT_SEND_MESSAGE_TOOL_NAME,
    VOICE_AGENT_SHOW_MEDIA_TOOL_NAME,
    MEMORY_PROPOSE_TOOL_NAME,
    MEMORY_WITHDRAW_TOOL_NAME,
  ],
  inbox: [
    "t3_thread_list",
    "t3_thread_read",
    "t3_thread_search",
    "t3_project_list",
    "t3_thread_send",
    "t3_thread_wait",
    "t3_thread_launch",
    "orchestrator_capabilities",
    BOARD_LIST_TOOL_NAME,
    BOARD_READ_TOOL_NAME,
    MEMORY_PROPOSE_TOOL_NAME,
    MEMORY_WITHDRAW_TOOL_NAME,
    INBOX_FORWARD_TOOL_NAME,
    "send_to_user",
  ],
};

/** The tools only a locked agent may list or call: every other caller is denied them. */
const LOCKED_AGENT_ONLY_TOOL_NAMES: ReadonlyArray<string> = [
  VOICE_AGENT_BOARD_TOOL_NAME,
  VOICE_AGENT_SEND_MESSAGE_TOOL_NAME,
  VOICE_AGENT_SHOW_MEDIA_TOOL_NAME,
  INBOX_FORWARD_TOOL_NAME,
];

/**
 * Whether a caller may list or call a tool of T3's MCP server: a locked agent only its own
 * kind's tools, and every other caller everything but the tools only locked agents have.
 */
export function lockedAgentToolAllowed(tool: string, kind: LockedAgentKind | null): boolean {
  return kind === null
    ? !LOCKED_AGENT_ONLY_TOOL_NAMES.includes(tool)
    : LOCKED_AGENT_TOOL_NAMES[kind].includes(tool);
}
