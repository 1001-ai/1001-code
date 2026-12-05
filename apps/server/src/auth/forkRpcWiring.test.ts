import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  FORK_DESKTOP,
  WS_METHODS,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";

import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import { RPC_REQUIRED_SCOPES, requiredScopeForRpcMethod } from "./RpcAuthorization.ts";

/**
 * Every fork WebSocket RPC method, its required server authorization scope, and whether it is a
 * client-guarded mutation. Catches silent drops or scope drift across `rpc.ts`,
 * `RpcAuthorization.ts`, and `clientRpcPermissions.ts` during upstream syncs.
 */
const FORK_RPC_MATRIX: ReadonlyArray<{
  readonly method: string;
  readonly scope: AuthEnvironmentScope;
  readonly clientGuarded: boolean;
}> = [
  {
    method: WS_METHODS.serverGetThreadCost,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  {
    method: WS_METHODS.teamCatalogSubscribe,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  {
    method: WS_METHODS.teamCatalogRefresh,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.teamCatalogSetSource, scope: AuthSettingsWriteScope, clientGuarded: true },
  {
    method: WS_METHODS.teamCatalogPropose,
    scope: AuthSourceControlWriteScope,
    clientGuarded: true,
  },
  { method: WS_METHODS.boardSubscribe, scope: AuthOrchestrationReadScope, clientGuarded: false },
  { method: WS_METHODS.boardRefresh, scope: AuthOrchestrationReadScope, clientGuarded: false },
  { method: WS_METHODS.boardIssueDetail, scope: AuthOrchestrationReadScope, clientGuarded: false },
  { method: WS_METHODS.boardComment, scope: AuthOrchestrationOperateScope, clientGuarded: true },
  {
    method: WS_METHODS.boardSubscribeConnection,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.boardConnect, scope: AuthSettingsWriteScope, clientGuarded: true },
  { method: WS_METHODS.boardDisconnect, scope: AuthSettingsWriteScope, clientGuarded: true },
  { method: WS_METHODS.memorySubscribe, scope: AuthOrchestrationReadScope, clientGuarded: false },
  {
    method: WS_METHODS.memorySubscribePending,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.memoryPropose, scope: AuthSourceControlWriteScope, clientGuarded: true },
  { method: WS_METHODS.memoryDecide, scope: AuthSourceControlWriteScope, clientGuarded: true },
  { method: WS_METHODS.memoryUndo, scope: AuthSourceControlWriteScope, clientGuarded: true },
  {
    method: WS_METHODS.agentsBoardSubscribe,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  {
    method: WS_METHODS.agentsBoardRefresh,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.agentsBoardSetBranch, scope: AuthSettingsWriteScope, clientGuarded: true },
  { method: WS_METHODS.agentsBoardMedia, scope: AuthOrchestrationReadScope, clientGuarded: false },
  {
    method: WS_METHODS.projectMomentsSubscribe,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  {
    method: WS_METHODS.voiceAgentSubscribe,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.voiceAgentOpen, scope: AuthOrchestrationOperateScope, clientGuarded: true },
  { method: WS_METHODS.voiceAgentSay, scope: AuthOrchestrationOperateScope, clientGuarded: true },
  { method: WS_METHODS.voiceAgentClose, scope: AuthOrchestrationOperateScope, clientGuarded: true },
  {
    method: WS_METHODS.voiceAgentMediaStep,
    scope: AuthOrchestrationOperateScope,
    clientGuarded: true,
  },
  {
    method: WS_METHODS.voiceAgentTranscript,
    scope: AuthOrchestrationReadScope,
    clientGuarded: false,
  },
  { method: WS_METHODS.inboxAgentReset, scope: AuthOrchestrationOperateScope, clientGuarded: true },
];

it("keeps every fork WS RPC wired consistently across authorization and client permissions", () => {
  for (const entry of FORK_RPC_MATRIX) {
    expect(
      RPC_REQUIRED_SCOPES[entry.method as keyof typeof RPC_REQUIRED_SCOPES],
      entry.method,
    ).toBe(entry.scope);
    expect(requiredScopeForRpcMethod(entry.method), entry.method).toBe(entry.scope);
    if (entry.clientGuarded) {
      expect(
        CLIENT_GUARDED_RPC_SCOPES[entry.method as keyof typeof CLIENT_GUARDED_RPC_SCOPES],
        entry.method,
      ).toBe(entry.scope);
    }
  }
});

it("keeps the 1001 Code desktop renderer origin in DESKTOP_RENDERER_ORIGINS", () => {
  expect(DESKTOP_RENDERER_ORIGINS).toContain(`${FORK_DESKTOP.scheme}://app`);
});
