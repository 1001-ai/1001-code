import type {
  OrchestrationV2AppThreadLineage,
  ProjectId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import { buildJuiceSkillInstructions } from "@t3tools/provider-core/server/juiceSkill";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { findEnabledJuiceMcpServerName, JUICE_SKILL_NAME } from "@t3tools/shared/juiceConnector";
import * as Effect from "effect/Effect";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

/**
 * Bundled skill instructions for a turn when the thread has an enabled Juice MCP server
 * and the `juice` skill has not been disabled. Locked agents (voice, Inbox) never get it.
 */
export const juiceSkillTurnInput = (input: {
  readonly serverSettings: ServerSettingsService["Service"];
  readonly projectId: ProjectId | null;
  readonly toolOverrides: ThreadToolOverrides | undefined;
  readonly lineage: OrchestrationV2AppThreadLineage | undefined;
  readonly isLockedAgent: boolean;
}): Effect.Effect<{ readonly skillInstructions?: string }> => {
  if (input.isLockedAgent || input.lineage?.voiceAgent === true) {
    return Effect.succeed({});
  }
  return input.serverSettings.getSettings.pipe(
    Effect.map((settings) => {
      const tools = resolveAgentTools(settings, input.projectId, input.toolOverrides);
      const serverName = findEnabledJuiceMcpServerName(tools.servers);
      if (serverName === undefined || isSkillDisabled(tools.disabledSkills, JUICE_SKILL_NAME)) {
        return {};
      }
      return { skillInstructions: buildJuiceSkillInstructions(serverName) };
    }),
    Effect.orElseSucceed(() => ({})),
  );
};

const encoder = new TextEncoder();

/** Splits bundled skill instructions into Codex `additionalContext` entries under the 4 KB cap. */
export function codexSkillContext(
  block: string | undefined,
): Record<string, { readonly kind: "application"; readonly value: string }> {
  if (block === undefined) return {};
  const chunks: Array<string> = [];
  let current = "";
  for (const line of block.split("\n")) {
    const next = current === "" ? line : `${current}\n${line}`;
    if (encoder.encode(next).length <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      current = next;
      continue;
    }
    if (current !== "") chunks.push(current);
    current = line;
    if (encoder.encode(current).length > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
      let piece = "";
      let pieceBytes = 0;
      for (const char of current) {
        const bytes = encoder.encode(char).length;
        if (pieceBytes + bytes > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
          chunks.push(piece);
          piece = "";
          pieceBytes = 0;
        }
        piece += char;
        pieceBytes += bytes;
      }
      current = piece;
    }
  }
  if (current !== "") chunks.push(current);
  return Object.fromEntries(
    chunks.map((value, index) => [
      `t3_skill_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}

/**
 * Joins memory and bundled skill blocks for Claude's appended system prompt and live query key.
 * Undefined when neither is set so upstream's default prompt and context budget stay unchanged.
 */
export function combineClaudeContextBlocks(
  memory: string | undefined,
  skillInstructions: string | undefined,
): string | undefined {
  if (memory === undefined) return skillInstructions;
  if (skillInstructions === undefined) return memory;
  return `${memory}\n\n${skillInstructions}`;
}
