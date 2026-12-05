import { ProviderInstanceId, type McpServerConfig, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addBundledJuiceSkill,
  bundledMcpServerIcon,
  findEnabledJuiceMcpServerName,
  findJuiceMcpServer,
  isJuiceMcpUrl,
  JUICE_MARK_DATA_URL,
  JUICE_MCP_SERVER_URL,
  JUICE_SKILL_NAME,
  juiceMcpServerConfig,
} from "./juiceConnector.ts";

describe("juiceConnector", () => {
  it("matches only the official HTTPS Juice MCP URL", () => {
    expect(isJuiceMcpUrl(JUICE_MCP_SERVER_URL)).toBe(true);
    expect(isJuiceMcpUrl("https://api.tryjuice.ai/mcp/")).toBe(true);
    expect(isJuiceMcpUrl("  https://API.TRYJUICE.AI/mcp  ")).toBe(true);
    expect(isJuiceMcpUrl("http://api.tryjuice.ai/mcp")).toBe(false);
    expect(isJuiceMcpUrl("https://api.tryjuice.ai:8443/mcp")).toBe(false);
    expect(isJuiceMcpUrl("https://api.tryjuice.ai/v1")).toBe(false);
    expect(isJuiceMcpUrl("https://api.tryjuice.ai.example.com/mcp")).toBe(false);
    expect(isJuiceMcpUrl("not a url")).toBe(false);
  });

  it("finds a configured Juice server regardless of its alias", () => {
    const configs: Record<string, McpServerConfig> = {
      docs: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
      "my-juice": juiceMcpServerConfig(),
    };
    expect(findJuiceMcpServer(configs)?.[0]).toBe("my-juice");
    expect(
      findEnabledJuiceMcpServerName([
        { name: "docs", transport: configs.docs!.transport },
        { name: "my-juice", transport: configs["my-juice"]!.transport },
      ]),
    ).toBe("my-juice");
  });

  it("provides the bundled Juice icon fallback only for the Juice MCP URL", () => {
    expect(bundledMcpServerIcon(new URL(JUICE_MCP_SERVER_URL))).toBe(JUICE_MARK_DATA_URL);
    expect(bundledMcpServerIcon(new URL("https://example.com/mcp"))).toBeUndefined();
  });

  it("surfaces the bundled juice skill without overwriting a provider-discovered skill", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const providers = [
      { instanceId: claude, enabled: true },
      { instanceId: codex, enabled: false },
    ] as ReadonlyArray<Pick<ServerProvider, "instanceId" | "enabled">>;
    const skills = new Map<
      string,
      { name: string; description?: string; providers: ProviderInstanceId[] }
    >();

    addBundledJuiceSkill(
      skills,
      { juice: juiceMcpServerConfig() },
      { juice: juiceMcpServerConfig() },
      providers,
    );
    expect(skills.get(JUICE_SKILL_NAME)).toMatchObject({
      name: JUICE_SKILL_NAME,
      providers: [claude],
    });

    // Existing provider-discovered skill is preserved verbatim.
    const existing = new Map([
      [JUICE_SKILL_NAME, { name: "Juice", description: "Custom local skill", providers: [codex] }],
    ]);
    addBundledJuiceSkill(
      existing,
      { juice: juiceMcpServerConfig() },
      { juice: juiceMcpServerConfig() },
      providers,
    );
    expect(existing.get(JUICE_SKILL_NAME)).toEqual({
      name: "Juice",
      description: "Custom local skill",
      providers: [codex],
    });
  });
});
