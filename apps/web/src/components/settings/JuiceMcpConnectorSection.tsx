import {
  isManagedSettingPath,
  suggestMcpServerName,
  type EnvironmentId,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  findJuiceMcpServer,
  JUICE_MARK_DATA_URL,
  JUICE_MCP_SERVER_NAME,
  juiceMcpServerConfig,
} from "@t3tools/shared/juiceConnector";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * First-class MCP connector presets in Settings → Tools.
 * Adding Juice configures https://api.tryjuice.ai/mcp over OAuth 2.1 through the MCP gateway
 * and activates the bundled Juice design skill for coding agents.
 */
export function JuiceMcpConnectorSection({
  environmentId,
  settings,
  configs,
  names,
  canEdit,
  addLockedReason,
  onAdded,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings | null;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly names: ReadonlySet<string>;
  readonly canEdit: boolean;
  readonly addLockedReason: string | undefined;
  readonly onAdded: (name: string, config: McpServerConfig) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [connecting, setConnecting] = useState(false);

  const existing = findJuiceMcpServer(configs);
  const canEnableGateway =
    settings !== null &&
    !settings.mcpGatewayEnabled &&
    !isManagedSettingPath(policy, "mcpGatewayEnabled");

  const connect = async () => {
    if (connecting) return;
    const name = suggestMcpServerName(JUICE_MCP_SERVER_NAME, names);
    const config = juiceMcpServerConfig();
    setConnecting(true);
    const result = await save({
      environmentId,
      input: {
        patch: {
          ...(canEnableGateway ? { mcpGatewayEnabled: true } : {}),
          mcpServers: { [name]: config },
        },
      },
    });
    setConnecting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't add ${{ server: "Juice" }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    onAdded(name, config);
    toastManager.add({
      type: "success",
      title: gt`Added ${{ server: name }}`,
    });
  };

  return (
    <SettingsSection
      id="mcp-connectors"
      title={gt`Recommended connectors`}
      description={
        <T>
          One-click connectors that sign in with OAuth 2.1 through T3 Code's MCP gateway and bundle
          their companion agent skill.
        </T>
      }
    >
      <SettingsRow
        title={
          <span className="flex min-w-0 items-center gap-2">
            <McpServerIcon icon={JUICE_MARK_DATA_URL} />
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
            <span className="min-w-0 truncate">Juice</span>
          </span>
        }
        description={
          <T>
            Design taste model (<Var>juice-1</Var>) that creates complete HTML pages and images for
            your coding agents.
          </T>
        }
        status={
          existing === undefined ? (
            <T>
              Signs in with OAuth 2.1 through T3 Code's MCP gateway and enables the <Var>Juice</Var>{" "}
              design skill for every agent.
            </T>
          ) : existing[1].enabled ? (
            <T>
              Added above as <Var>{existing[0]}</Var>. The <Var>Juice</Var> design skill is active
              for your agents.
            </T>
          ) : (
            <T>
              Added above as <Var>{existing[0]}</Var>, currently turned off in settings.
            </T>
          )
        }
        control={
          existing !== undefined ? null : (
            <ManagedControl reason={addLockedReason}>
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit || connecting}
                aria-busy={connecting}
                aria-label={gt`Add ${{ server: "Juice" }} to T3 Code`}
                onClick={() => void connect()}
              >
                {connecting ? <Spinner size="sm" /> : null}
                {connecting ? <T>Adding…</T> : <T>Connect</T>}
              </Button>
            </ManagedControl>
          )
        }
      />
    </SettingsSection>
  );
}
