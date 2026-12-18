import {
  isMemoryProposeToolName,
  measureMemoryBuckets,
  memoryBucketOf,
  type MemoryDecisionChoice,
  type MemoryDocument,
  type MemoryProposal,
  type MemoryProposalKind,
  type MemoryScope,
  VOICE_AGENT_MEMORY_CATEGORY,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

export interface MemoryProposalInput {
  /** The new line; for a removal, the line it removes, as the server stores it. */
  readonly text: string;
  readonly reason: string;
  /** The call is for the voice agent's own memories. */
  readonly voiceAgent: boolean;
  /** The memory it takes the place of or removes; null for a new one. */
  readonly replaces: string | null;
  /** A change or removal of a saved line; null for an addition or a voice agent memory. */
  readonly kind: MemoryProposalKind | null;
}

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

/** As the server names a saved line: without its list bullet. */
const lineText = (line: string) => line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();

export function memoryProposalInput(input: unknown): MemoryProposalInput | null {
  if (typeof input !== "object" || input === null) return null;
  const fields = input as Readonly<Record<string, unknown>>;
  const voiceAgent = fields.category === VOICE_AGENT_MEMORY_CATEGORY;
  const text = nonEmpty(fields.text);
  const replaces = nonEmpty(fields.replaces);
  const reason = nonEmpty(fields.reason) ?? "";
  if (voiceAgent) return text === null ? null : { text, reason, voiceAgent, replaces, kind: null };
  if (replaces === null) {
    return text === null ? null : { text, reason, voiceAgent, replaces: null, kind: null };
  }
  const old = lineText(replaces);
  return text === null
    ? { text: old, reason, voiceAgent, replaces: old, kind: "remove" }
    : { text: lineText(text), reason, voiceAgent, replaces: old, kind: "change" };
}

export interface MemoryProposalTarget {
  readonly voiceAgent: boolean;
  readonly replaces: string | null;
  readonly kind: MemoryProposalKind | null;
  /** Where the line a change or removal edits is; null until the proposal loads. */
  readonly scope: MemoryScope | null;
}

/** What the card and the panel show of a proposal, or of its call before the proposal loads. */
export function proposalTarget(
  proposal: Pick<MemoryProposal, "category" | "replaces" | "kind" | "scope"> | undefined,
  call: Pick<MemoryProposalInput, "voiceAgent" | "replaces" | "kind"> | null,
): MemoryProposalTarget {
  return proposal === undefined
    ? {
        voiceAgent: call?.voiceAgent ?? false,
        replaces: call?.replaces ?? null,
        kind: call?.kind ?? null,
        scope: null,
      }
    : {
        voiceAgent: proposal.category !== undefined,
        replaces: proposal.replaces ?? null,
        kind: proposal.kind ?? null,
        scope: proposal.scope ?? null,
      };
}

export function memoryScopeLabel(scope: MemoryScope): string {
  switch (scope) {
    case "team":
      return "Team memory";
    case "project":
      return "Project memory";
    case "personal":
      return "Your memory";
    case "personal-project":
      return "Your project memory";
  }
}

export function memoryAcceptedLabel(
  proposal: Pick<MemoryProposal, "category" | "kind">,
  choice: Exclude<MemoryDecisionChoice, "reject" | "withdrawn">,
  projectName: string | null,
): string {
  if (proposal.category !== undefined) return "Accepted for the voice agent";
  if (proposal.kind === "change") return "Change accepted";
  if (proposal.kind === "remove") return "Removal accepted";
  const where = projectName === null ? "" : ` in ${projectName}`;
  switch (choice) {
    case "me":
      return `Accepted for you${where}`;
    case "me-all":
      return "Accepted for you across all projects";
    case "team":
      return `Accepted for the team${where}`;
    case "team-all":
      return "Accepted for the team across all projects";
    case "accept":
      return "Accepted";
  }
}

/** A `memory_propose` call that recorded a proposal; a failed one stays an ordinary tool row. */
export function isMemoryProposalItem(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "dynamic_tool" &&
    item.status === "completed" &&
    isMemoryProposeToolName(item.toolName) &&
    memoryProposalInput(item.input) !== null &&
    compactDynamicToolOutput(item.output)?.isError !== true
  );
}

/**
 * The proposal a tool call made. The wire drops the tool's output, so the call is matched by thread,
 * text and kind: the first proposal made at or after the call, else the latest earlier one, which a
 * repeated call returned instead of making another.
 */
export function proposalForCall(
  proposals: ReadonlyArray<MemoryProposal>,
  call: {
    readonly threadId: string;
    readonly text: string;
    readonly startedAt: string;
    /** The call was for the voice agent's memories; it never matches a general proposal. */
    readonly voiceAgent: boolean;
    readonly kind: MemoryProposalKind | null;
  },
): MemoryProposal | undefined {
  const matches = proposals
    .filter(
      (proposal) =>
        proposal.threadId === call.threadId &&
        proposal.text === call.text &&
        (proposal.category !== undefined) === call.voiceAgent &&
        (proposal.kind ?? null) === call.kind,
    )
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  return matches.find((proposal) => proposal.createdAt >= call.startedAt) ?? matches.at(-1);
}

const encoder = new TextEncoder();
const formatKb = (bytes: number) => (bytes / 1024).toFixed(1);

/** Warns when accepting a memory proposal would truncate or add to an already-full 4 KB bucket. */
export function proposalBudgetWarning(
  documents: ReadonlyArray<Pick<MemoryDocument, "scope" | "file" | "label" | "text">>,
  text: string,
  target: {
    readonly voiceAgent: boolean;
    readonly kind: MemoryProposalKind | null;
    readonly scope: MemoryScope | null;
  },
): string | null {
  if (target.voiceAgent || target.kind === "remove") return null;
  const trimmed = text.trim();
  const addedBytes = trimmed === "" ? 0 : encoder.encode(`\n- ${trimmed}`).length;
  const usage = measureMemoryBuckets(documents);

  if (target.kind === "change" && target.scope !== null) {
    const isShared = memoryBucketOf(target.scope) === "shared";
    const bucket = isShared ? usage.shared : usage.personal;
    const nextBytes = bucket.bytes + addedBytes;
    if (nextBytes <= bucket.maxBytes) return null;
    const limitKb = bucket.maxBytes / 1024;
    const label = isShared ? "Shared memory (Team + Project)" : "Personal memory";
    return bucket.truncated
      ? `${label} is already over its ${limitKb} KB limit (${formatKb(bucket.bytes)} / ${limitKb} KB), so this change may be truncated.`
      : `Accepting this change will put ${label.toLowerCase()} over its ${limitKb} KB limit (${formatKb(nextBytes)} / ${limitKb} KB) and truncate it.`;
  }

  const sharedNext = usage.shared.bytes + addedBytes;
  const personalNext = usage.personal.bytes + addedBytes;
  const sharedOver = sharedNext > usage.shared.maxBytes;
  const personalOver = personalNext > usage.personal.maxBytes;
  if (!sharedOver && !personalOver) return null;

  const sharedLimit = usage.shared.maxBytes / 1024;
  const personalLimit = usage.personal.maxBytes / 1024;
  if (sharedOver && personalOver) {
    return `Both shared (${formatKb(sharedNext)} / ${sharedLimit} KB) and personal (${formatKb(personalNext)} / ${personalLimit} KB) memory exceed their ${sharedLimit} KB limits, so accepting this rule will be truncated.`;
  }
  if (sharedOver) {
    return usage.shared.truncated
      ? `Shared memory (Team + Project) is already over its ${sharedLimit} KB limit (${formatKb(usage.shared.bytes)} / ${sharedLimit} KB); accepting for team will be truncated.`
      : `Accepting for team will put shared memory over its ${sharedLimit} KB limit (${formatKb(sharedNext)} / ${sharedLimit} KB) and truncate it.`;
  }
  return usage.personal.truncated
    ? `Personal memory is already over its ${personalLimit} KB limit (${formatKb(usage.personal.bytes)} / ${personalLimit} KB); accepting for me will be truncated.`
    : `Accepting for me will put personal memory over its ${personalLimit} KB limit (${formatKb(personalNext)} / ${personalLimit} KB) and truncate it.`;
}
