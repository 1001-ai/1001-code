import {
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  type PullRequestRef,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { WorkflowDefinition } from "./workflow.ts";
import type { Workflows } from "./Workflows.ts";

export const VERIFICATION_WORKFLOW = "pre-merge-verification";
export const MAX_ATTEMPTS = 3;
export const VERIFIER_MODES = {
  runtimeMode: "approval-required",
  interactionMode: "default",
} as const;
export const VERIFICATION_QUESTION = "Rethink the implementation";
export const VERIFICATION_REQUIRED =
  "After implementation run targeted checks. Before merging, call pull_request_verify with the final expectedHeadSha and checks (exact successful commands from this turn and observed results). Follow next. Fix findings, verify again and leave any override to a person. Do not bypass with a forge CLI.";
export const AUTO_MERGE_REFUSAL =
  "Auto-merge can include later pushes. Watch the PR and merge the verified revision when checks pass.";
export const IMPLEMENTER = { driver: "codex", model: "gpt-6.3-astra" } as const;
export const COUNCIL = { driver: "antigravity", model: "gemini-4-neon" } as const;

export const isVerifier = (threadId: string) => threadId.startsWith("workflow:verify:");

const verifierTools = new Set([
  "t3_submit_output",
  "pull_request_read",
  "ci_logs",
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_act",
  "preview_wait_for",
  "t3_preview_close",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
]);

export const verifierTool = (name: string) => verifierTools.has(name);

const Sha = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const Note = TrimmedNonEmptyString.check(Schema.isMaxLength(1000));

export const Candidate = Schema.Struct({
  projectId: ProjectId,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  headSha: Sha,
  baseBranch: TrimmedNonEmptyString,
  baseSha: Sha,
});
export type Candidate = typeof Candidate.Type;

export const sameRevision = (left: Candidate, right: Candidate) =>
  left.projectId === right.projectId &&
  left.host === right.host &&
  left.repository === right.repository &&
  left.number === right.number &&
  left.headSha === right.headSha &&
  left.baseBranch === right.baseBranch &&
  left.baseSha === right.baseSha;

export const OwnerChecks = Schema.Array(Schema.Struct({ command: Note, observed: Note })).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(12),
);

export const VerificationInput = Schema.Struct({
  candidate: Candidate,
  owner: ThreadId,
  verifier: ProviderInstanceId,
  checks: OwnerChecks,
  attempt: PositiveInt,
});
export type VerificationInput = typeof VerificationInput.Type;

const Finding = Schema.Struct({
  severity: Schema.Literals(["critical", "high", "medium", "low"]),
  location: Note,
  reproduction: Note,
  impact: Note,
  suggestedFix: Note,
});

export const Review = Schema.Struct({
  verdict: Schema.Literals(["pass", "changes_requested"]),
  checks: Schema.Array(Schema.Struct({ command: Note, observed: Note })).check(
    Schema.isMaxLength(20),
  ),
  inspection: Note,
  optimizations: Schema.Array(Note).check(Schema.isMaxLength(6)),
  findings: Schema.Array(Finding).check(Schema.isMaxLength(12)),
}).check(
  Schema.makeFilter((review) =>
    review.verdict === "pass"
      ? (review.checks.length > 0 && review.findings.length === 0) ||
        "A pass needs executed checks and no findings."
      : review.findings.length > 0 ||
        "Give at least one reproducible finding with a suggested fix.",
  ),
);
export type Review = typeof Review.Type;

export const Report = Schema.Union([
  Review,
  Schema.Struct({ verdict: Schema.Literal("blocked"), reason: Schema.String }),
]);
export type Report = typeof Report.Type;

export const VerificationResult = Schema.Struct({
  verdict: Schema.Literals(["pass", "changes_requested", "blocked", "superseded"]),
  summary: Schema.String,
  report: Schema.optional(Report),
  steering: Schema.optional(Schema.String),
});

export const VerificationStatus = Schema.Struct({
  status: Schema.Literals([
    "required",
    "running",
    "passed",
    "failed",
    "escalated",
    "paused",
    "cancelled",
  ]),
  runId: Schema.optional(Schema.String),
  attempt: Schema.Number,
  headSha: Sha,
  baseSha: Sha,
  report: Schema.optional(Report),
  steering: Schema.optional(Schema.String),
  next: Schema.String,
});
export type VerificationStatus = typeof VerificationStatus.Type;

export class VerificationError extends Schema.TaggedError<
  VerificationError,
  { readonly brand: unique symbol }
>()("VerificationError", {
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.problem;
  }
}

export interface VerificationRequest {
  readonly ref: PullRequestRef;
  readonly owner: ThreadId;
  readonly caller: ProviderInstanceId;
  readonly expectedHeadSha: string;
  readonly checks?: typeof OwnerChecks.Type | undefined;
  readonly retryOf?: string | undefined;
}

export class PreMergeVerification extends Context.Service<
  PreMergeVerification,
  {
    readonly definition: Effect.Effect<WorkflowDefinition>;
    readonly verify: (
      request: VerificationRequest,
    ) => Effect.Effect<VerificationStatus, VerificationError, Workflows>;
    readonly requirePass: (
      ref: PullRequestRef,
      expectedHeadSha?: string,
    ) => Effect.Effect<string, VerificationError>;
  }
>()("t3/workflows/verification/PreMergeVerification") {}
