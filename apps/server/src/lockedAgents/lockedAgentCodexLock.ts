import { LOCKED_AGENT_TOOL_NAMES } from "@t3tools/contracts";
import { INBOX_AGENT_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

export function inboxCodexThreadParams(
  configuredServers: ReadonlyArray<string>,
  t3Server:
    | { url: string; tool_timeout_sec: number; http_headers: { Authorization: string } }
    | undefined,
) {
  // Codex merges this table with user and project settings. A dotted override cannot
  // address a server whose name contains a dot, so disable each one in the table.
  const servers = Object.fromEntries(configuredServers.map((name) => [name, { enabled: false }]));
  return {
    baseInstructions: INBOX_AGENT_INSTRUCTIONS,
    developerInstructions: "",
    sandbox: "read-only" as const,
    approvalPolicy: "never" as const,
    config: {
      project_doc_max_bytes: 0,
      web_search: "disabled",
      "tools.update_plan.enabled": false,
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.view_image": false,
      "features.image_generation": false,
      "features.request_permissions_tool": false,
      "features.apps": false,
      "features.connectors": false,
      "features.plugins": false,
      "features.hooks": false,
      "features.skip_host_skill_discovery": true,
      "features.skill_mcp_dependency_install": false,
      "features.goals": false,
      "features.code_mode": false,
      "agents.enabled": false,
      "features.multi_agent": false,
      "features.multi_agent_v2": { enabled: false, disable_native_tools: true },
      mcp_servers: {
        ...servers,
        ...(t3Server === undefined
          ? {}
          : {
              "t3-code": {
                ...t3Server,
                enabled: true,
                required: true,
                enabled_tools: [...LOCKED_AGENT_TOOL_NAMES.inbox],
                tools: {
                  t3_thread_launch: { approval_mode: "approve" },
                  t3_thread_send: { approval_mode: "approve" },
                },
                omit_tools_from: ["code_mode", "deferred"],
              },
            }),
      },
    },
  };
}

export const INBOX_CODEX_TURN_PERMISSIONS = {
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandboxPolicy: { type: "readOnly", networkAccess: false },
  environments: [],
} as const;
