// oxlint-disable effecttsgo/node-builtin-import -- the loopback MCP fixture uses a native HTTP server.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { buildJuiceSkillInstructions } from "@t3tools/provider-core/server/juiceSkill";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  JUICE_MCP_SERVER_URL,
  JUICE_SKILL_NAME,
  juiceMcpServerConfig,
} from "@t3tools/shared/juiceConnector";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import {
  codexSkillContext,
  combineClaudeContextBlocks,
  juiceSkillTurnInput,
} from "./juiceSkillTurnInput.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { listAgentTools } from "./resolveAgentTools.ts";

const bytes = (text: string) => new TextEncoder().encode(text).length;

const settingsServiceOf = (settings: ServerSettings): ServerSettingsService["Service"] =>
  ({ getSettings: Effect.succeed(settings) }) as unknown as ServerSettingsService["Service"];

it.effect(
  "injects the Juice skill only when Juice MCP is enabled and the skill is not disabled",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-1");
      const withJuice: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: { juice: juiceMcpServerConfig() },
      };

      const enabled = yield* juiceSkillTurnInput({
        serverSettings: settingsServiceOf(withJuice),
        projectId,
        toolOverrides: undefined,
        lineage: undefined,
        isLockedAgent: false,
      });
      expect(enabled.skillInstructions).toContain('<skill name="juice">');
      expect(enabled.skillInstructions).toContain("create_generation");

      // Custom alias names the server in the skill instructions.
      const renamed: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: { "juice-design": juiceMcpServerConfig() },
      };
      const renamedResult = yield* juiceSkillTurnInput({
        serverSettings: settingsServiceOf(renamed),
        projectId,
        toolOverrides: undefined,
        lineage: undefined,
        isLockedAgent: false,
      });
      expect(renamedResult.skillInstructions).toContain("`juice-design`");

      // Disabled skill suppresses injection.
      const skillDisabled = yield* juiceSkillTurnInput({
        serverSettings: settingsServiceOf({ ...withJuice, disabledSkills: [JUICE_SKILL_NAME] }),
        projectId,
        toolOverrides: undefined,
        lineage: undefined,
        isLockedAgent: false,
      });
      expect(skillDisabled).toEqual({});

      // Thread-level server override off suppresses injection.
      const serverOff = yield* juiceSkillTurnInput({
        serverSettings: settingsServiceOf(withJuice),
        projectId,
        toolOverrides: { mcpServers: { juice: false } },
        lineage: undefined,
        isLockedAgent: false,
      });
      expect(serverOff).toEqual({});

      // Locked agents (Inbox, Voice) never receive it.
      const locked = yield* juiceSkillTurnInput({
        serverSettings: settingsServiceOf(withJuice),
        projectId,
        toolOverrides: undefined,
        lineage: undefined,
        isLockedAgent: true,
      });
      expect(locked).toEqual({});
    }),
);

it("splits the full Juice skill into Codex application entries under the 4 KB cap", () => {
  expect(codexSkillContext(undefined)).toEqual({});
  const block = buildJuiceSkillInstructions();
  const entries = codexSkillContext(block);
  const keys = Object.keys(entries);
  expect(keys.length).toBeGreaterThan(1);
  expect(keys[0]).toBe("t3_skill_01");
  expect(keys).toEqual([...keys].toSorted());
  for (const entry of Object.values(entries)) {
    expect(entry.kind).toBe("application");
    expect(bytes(entry.value)).toBeLessThanOrEqual(CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
  }
  const joined = Object.values(entries)
    .map((entry) => entry.value)
    .join("");
  expect(joined.replaceAll("\n", "")).toBe(block.replaceAll("\n", ""));
});

it.effect("passes skillInstructions through Claude, Codex, and shared runtime instructions", () =>
  Effect.gen(function* () {
    const skillInstructions = buildJuiceSkillInstructions();

    const claudeOptions = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "native-juice",
      resume: false,
      cwd: "/workspace",
      environment: {},
      skillInstructions,
    });
    const append = (claudeOptions.systemPrompt as { readonly append?: string }).append ?? "";
    expect(append.endsWith(`\n\n${skillInstructions}`)).toBe(true);
    expect(combineClaudeContextBlocks("<memory>a</memory>", skillInstructions)).toBe(
      `<memory>a</memory>\n\n${skillInstructions}`,
    );

    const codexParams = yield* CodexAdapterV2.buildCodexTurnStartParams({
      nativeThreadId: "native-juice",
      codexInput: [{ type: "text", text: "Design a landing page" }],
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      hasT3Mcp: true,
      skillInstructions,
    });
    expect(codexParams.additionalContext?.t3_skill_01?.kind).toBe("application");
    expect(codexParams.additionalContext?.t3_skill_01?.value).toContain('<skill name="juice">');

    const runtime = buildRuntimeInstructions({
      harness: "Antigravity",
      skillInstructions,
    });
    expect(runtime.endsWith(`\n\n${skillInstructions}`)).toBe(true);
  }),
);

it("surfaces the bundled juice skill in listAgentTools when Juice MCP is enabled", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const provider = { instanceId: claude, enabled: true, skills: [] } as unknown as ServerProvider;
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { juice: juiceMcpServerConfig() },
  };
  const listed = listAgentTools({
    settings,
    projectId: null,
    overrides: undefined,
    providers: [provider],
  });
  expect(listed.skills).toEqual([
    expect.objectContaining({
      name: JUICE_SKILL_NAME,
      providers: [claude],
      settingsEnabled: true,
      enabled: true,
    }),
  ]);
  expect(listed.mcpServers).toEqual([
    expect.objectContaining({
      name: "juice",
      summary: JUICE_MCP_SERVER_URL,
      enabled: true,
    }),
  ]);
});

it.live(
  "completes OAuth 2.1 discovery, DCR, and token exchange against Juice's RFC 9728/8414 metadata shape",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{
                readonly url: string;
                readonly registeredBody: () => Record<string, unknown> | undefined;
                readonly close: () => void;
              }>((resolve) => {
                let lastRegistered: Record<string, unknown> | undefined;
                const server = NodeHttp.createServer((request, response) => {
                  let body = "";
                  request.on("data", (chunk) => (body += chunk));
                  request.on("end", () => {
                    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
                    const json = (status: number, value: unknown) => {
                      response.writeHead(status, { "content-type": "application/json" });
                      response.end(JSON.stringify(value));
                    };
                    const pathname = (request.url ?? "").split("?")[0] ?? "";
                    if (pathname === "/.well-known/oauth-protected-resource/mcp") {
                      return json(200, {
                        resource: `${base}/mcp`,
                        resource_name: "Juice MCP",
                        authorization_servers: [base],
                        scopes_supported: ["mcp:tools"],
                        bearer_methods_supported: ["header"],
                      });
                    }
                    if (pathname === "/.well-known/oauth-authorization-server") {
                      return json(200, {
                        issuer: base,
                        authorization_endpoint: `${base}/oauth/authorize`,
                        token_endpoint: `${base}/oauth/token`,
                        registration_endpoint: `${base}/oauth/register`,
                        response_types_supported: ["code"],
                        grant_types_supported: ["authorization_code", "refresh_token"],
                        token_endpoint_auth_methods_supported: [
                          "none",
                          "client_secret_post",
                          "client_secret_basic",
                        ],
                        code_challenge_methods_supported: ["S256"],
                        scopes_supported: ["mcp:tools"],
                      });
                    }
                    if (pathname === "/oauth/register") {
                      lastRegistered = JSON.parse(body) as Record<string, unknown>;
                      return json(201, { client_id: "juice-dcr-client" });
                    }
                    if (pathname === "/oauth/token") {
                      return json(200, {
                        access_token: "juice-access-token",
                        refresh_token: "juice-refresh-token",
                        expires_in: 3600,
                      });
                    }
                    response.writeHead(401, {
                      "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
                    });
                    response.end();
                  });
                });
                server.listen(0, "127.0.0.1", () => {
                  const { port } = server.address() as { port: number };
                  resolve({
                    url: `http://127.0.0.1:${port}/mcp`,
                    registeredBody: () => lastRegistered,
                    close: () => server.close(),
                  });
                });
              }),
          ),
          (server) => Effect.sync(server.close),
        );

        const layer = McpClientOAuth.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-juice-oauth-" })),
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
          ),
        );

        const resolved: ResolvedMcpServer = {
          name: "juice",
          transport: { type: "http", url: mockServer.url, headers: [] },
        };

        yield* Effect.gen(function* () {
          const oauth = yield* McpClientOAuth.McpClientOAuth;
          expect(yield* oauth.status(resolved)).toBe("signedOut");
          const { authorizationUrl } = yield* oauth.start(resolved);
          const parsed = new URL(authorizationUrl);
          expect(parsed.searchParams.get("scope")).toBe("mcp:tools");
          expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
          expect(parsed.searchParams.get("resource")).toBe(mockServer.url);
          expect(mockServer.registeredBody()?.token_endpoint_auth_method).toBe("none");

          const callback = new URL(parsed.searchParams.get("redirect_uri")!);
          callback.searchParams.set("code", "auth-code-1");
          callback.searchParams.set("state", parsed.searchParams.get("state")!);
          yield* oauth.complete(resolved, callback.toString());

          expect(yield* oauth.status(resolved)).toBe("signedIn");
          expect(yield* oauth.accessToken(resolved)).toBe("juice-access-token");
        }).pipe(Effect.provide(layer));
      }),
    ),
);
