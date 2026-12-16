import type { PullRequestRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  ownPullRequestRepositories,
  pullRequestSyncKey,
} from "../pullRequest/pullRequestSyncKey.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { Candidate, VerificationError } from "./verification.ts";

const decodeCandidate = Schema.decodeUnknownEffect(Candidate);

export const Checkout = Schema.Struct({ path: Schema.String, commit: Schema.String });
export type Checkout = typeof Checkout.Type;

export class VerificationSource extends Context.Service<
  VerificationSource,
  Pick<PullRequestService.PullRequestService["Service"], "addressedProject" | "summary">
>()("t3/workflows/VerificationCheckout/VerificationSource") {}

export class VerificationCheckout extends Context.Service<
  VerificationCheckout,
  {
    readonly resolve: (
      ref: PullRequestRef,
      expectedHeadSha?: string,
    ) => Effect.Effect<Candidate, VerificationError>;
    readonly prepare: (
      candidate: Candidate,
      runId: string,
    ) => Effect.Effect<Checkout, VerificationError>;
    readonly validate: (checkout: Checkout) => Effect.Effect<void, VerificationError>;
    readonly remove: (runId: string) => Effect.Effect<void, VerificationError>;
  }
>()("t3/workflows/VerificationCheckout") {}

const failed = (problem: string) => (cause: unknown) => new VerificationError({ problem, cause });

export const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const pullRequests = yield* VerificationSource;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;

  const folder = (runId: string) =>
    path.join(worktreesDir, "verification", `run-${encodeURIComponent(runId)}`);
  const run = Effect.fn("VerificationCheckout.git")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    problem: string,
  ) {
    const result = yield* git
      .execute({ cwd, operation: "VerificationCheckout.git", args })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.mapError(failed(problem)),
      );
    return result.stdout.trim();
  });

  const remote = Effect.fn("VerificationCheckout.remote")(function* (ref: PullRequestRef) {
    const project = yield* pullRequests
      .addressedProject(ref.projectId)
      .pipe(Effect.mapError(failed("Could not resolve the project for verification.")));
    const key = pullRequestSyncKey(ref, project?.repositoryIdentity);
    const own = ownPullRequestRepositories(project?.repositoryIdentity).find(
      (entry) => entry.key.host === key?.host && entry.key.repository === key.repository,
    );
    if (!project || !own) {
      return yield* new VerificationError({
        problem: "Verification needs a Git remote for this PR in the current project.",
      });
    }
    return { cwd: project.workspaceRoot, name: own.locator.remoteName, ...own.key };
  });

  const resolve = Effect.fn("VerificationCheckout.resolve")(function* (
    ref: PullRequestRef,
    expectedHeadSha?: string,
  ) {
    const repo = yield* remote(ref);
    const pr = yield* pullRequests
      .summary({ ...ref, allowStale: false }, { bypassCache: true })
      .pipe(
        Effect.mapError(failed("Could not read the current PR head. Check the forge connection.")),
      );
    if (
      pr.state !== "open" ||
      !pr.headSha ||
      (expectedHeadSha !== undefined && !PullRequestService.isHeadSha(pr.headSha, expectedHeadSha))
    ) {
      return yield* new VerificationError({
        problem:
          "The PR is no longer open at the expected head. Read it again before verifying or merging.",
      });
    }
    const base = `refs/heads/${pr.baseBranch}`;
    const head = `refs/heads/${pr.headBranch}`;
    const refs = yield* run(
      repo.cwd,
      ["ls-remote", "--refs", "--exit-code", "--", repo.name, base, head],
      "Could not read the PR branches from the project's remote.",
    );
    const tip = (name: string) =>
      refs
        .split("\n")
        .find((line) => line.endsWith(`\t${name}`))
        ?.split("\t")[0];
    if (tip(head) !== pr.headSha) {
      return yield* new VerificationError({
        problem:
          "The PR head isn't published on this project's remote. Check for a newer push or ask a person to review a fork in isolation.",
      });
    }
    return yield* decodeCandidate({
      projectId: ref.projectId,
      host: repo.host,
      repository: repo.repository,
      number: ref.number,
      url: pr.url,
      headSha: pr.headSha,
      baseBranch: pr.baseBranch,
      baseSha: tip(base),
    }).pipe(
      Effect.mapError(
        failed("Could not pin both PR revisions. Check the base branch and try again."),
      ),
    );
  });

  const remove = Effect.fn("VerificationCheckout.remove")(function* (runId: string) {
    yield* fs
      .remove(folder(runId), { recursive: true, force: true })
      .pipe(
        Effect.mapError(
          failed(
            "Could not remove the verification checkout. Close anything using it and resume the run.",
          ),
        ),
      );
  });

  const prepare = Effect.fn("VerificationCheckout.prepare")(function* (
    candidate: Candidate,
    runId: string,
  ) {
    const repo = yield* remote(candidate);
    const cwd = folder(runId);
    // A replay can find a partial clone. Only this run owns this folder, never the owner's checkout.
    yield* remove(runId);
    yield* run(
      repo.cwd,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--refmap=",
        "--",
        repo.name,
        candidate.baseSha,
        candidate.headSha,
      ],
      "Could not fetch the pinned commits. Confirm the PR is still current.",
    );
    // Share immutable objects, never the index, refs, hooks or push remote.
    yield* run(
      repo.cwd,
      ["clone", "--shared", "--no-checkout", "--no-tags", "--", repo.cwd, cwd],
      "Could not make a disposable verification checkout.",
    );
    yield* run(
      cwd,
      ["remote", "remove", "origin"],
      "Could not detach the verification checkout from its source.",
    );
    const tree = yield* run(
      cwd,
      ["merge-tree", "--write-tree", candidate.baseSha, candidate.headSha],
      "Could not combine the PR with its base. Resolve conflicts and verify Git supports merge-tree --write-tree.",
    );
    // Changed-file checks need a base ref and a clean index. Only the clone owns this merge commit.
    yield* run(
      cwd,
      ["update-ref", `refs/remotes/origin/${candidate.baseBranch}`, candidate.baseSha],
      "Could not pin the base for changed-file checks.",
    );
    const commit = yield* run(
      cwd,
      [
        "-c",
        "user.name=Verification",
        "-c",
        "user.email=verification@example.invalid",
        "commit-tree",
        "--no-gpg-sign",
        tree,
        "-p",
        candidate.baseSha,
        "-p",
        candidate.headSha,
        "-m",
        "Verify the proposed merge",
      ],
      "Could not record the merged tree.",
    );
    yield* run(cwd, ["checkout", "--detach", commit], "Could not check out the merged tree.");
    return { path: cwd, commit };
  });

  const validate = Effect.fn("VerificationCheckout.validate")(function* (checkout: Checkout) {
    const changed =
      "The verifier changed the candidate. Run verification again on an unchanged checkout.";
    const head = yield* run(checkout.path, ["rev-parse", "HEAD"], changed);
    const changes = yield* run(
      checkout.path,
      ["status", "--porcelain", "--untracked-files=normal"],
      changed,
    );
    if (head !== checkout.commit || changes !== "") {
      return yield* new VerificationError({ problem: changed });
    }
  });

  return VerificationCheckout.of({ resolve, prepare, validate, remove });
});

export const layer = Layer.effect(VerificationCheckout, make).pipe(
  Layer.provide(Layer.effect(VerificationSource, PullRequestService.PullRequestService)),
);
