import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, SourceControlProviderKind, type PullRequestSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VerificationCheckout from "./VerificationCheckout.ts";

const services = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "verification-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "tests the combined revisions in a disposable clone and refuses changed work or a moving base",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs.makeTempDirectoryScoped();
      const git = (cwd: string, ...args: string[]) =>
        driver
          .execute({ operation: "test.git", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const commit = Effect.fn("test.commit")(function* (file: string) {
        yield* fs.writeFileString(path.join(root, file), file);
        yield* git(root, "add", file);
        yield* git(
          root,
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=test@acme.test",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          file,
        );
        return yield* git(root, "rev-parse", "HEAD");
      });
      yield* git(root, "init", "-b", "main");
      yield* git(root, "remote", "add", "origin", root);
      yield* commit("initial");
      yield* git(root, "checkout", "-b", "topic");
      const headSha = yield* commit("change");
      yield* git(root, "checkout", "main");
      const baseSha = yield* commit("base");
      yield* fs.writeFileString(path.join(root, "initial"), "owner edit");
      const projectId = ProjectId.make("project");
      const provider = SourceControlProviderKind.make("github");
      const ref = { projectId, host: "github.com", repository: "acme/example", number: 7 };
      const summary: PullRequestSummary = {
        ...ref,
        provider,
        url: "https://github.com/acme/example/pull/7",
        title: "Test",
        state: "open",
        headBranch: "topic",
        headSha,
        baseBranch: "main",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const forge = Layer.mock(PullRequestService.PullRequestService)({
        summary: () => Effect.succeed(summary),
        addressedProject: () =>
          Effect.succeed({
            id: projectId,
            title: "Test",
            workspaceRoot: root,
            scripts: [],
            defaultModelSelection: null,
            createdAt: summary.updatedAt,
            updatedAt: summary.updatedAt,
            repositoryIdentity: {
              canonicalKey: "github.com/acme/example",
              provider,
              owner: "acme",
              name: "example",
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: root },
            },
          }),
      });
      const checkouts = yield* VerificationCheckout.VerificationCheckout.pipe(
        Effect.provide(VerificationCheckout.layer.pipe(Layer.provide(forge))),
      );
      const candidate = yield* checkouts.resolve(ref, headSha);
      assert.equal(candidate.baseSha, baseSha);
      const checkout = yield* checkouts.prepare(candidate, "run");
      yield* checkouts.validate(checkout);
      assert.equal(yield* git(checkout.path, "rev-parse", "HEAD^1"), baseSha);
      assert.equal(yield* git(checkout.path, "rev-parse", "HEAD^2"), headSha);
      assert.equal(yield* git(checkout.path, "rev-parse", "origin/main"), baseSha);
      assert.equal(yield* git(checkout.path, "status", "--porcelain"), "");
      assert.equal(yield* git(checkout.path, "remote"), "");
      for (const file of ["initial", "change", "base"]) {
        assert.equal(yield* fs.readFileString(path.join(checkout.path, file)), file);
      }
      yield* fs.writeFileString(path.join(checkout.path, "change"), "verifier edit");
      assert.match((yield* Effect.flip(checkouts.validate(checkout))).message, /changed/);
      yield* git(checkout.path, "restore", "change");
      yield* fs.writeFileString(path.join(checkout.path, "unexpected.ts"), "untracked");
      assert.match((yield* Effect.flip(checkouts.validate(checkout))).message, /changed/);
      const later = yield* commit("later");
      assert.equal((yield* checkouts.resolve(ref, headSha)).baseSha, later);
      yield* checkouts.remove("run");
      yield* checkouts.remove("run");
      assert.isFalse(yield* fs.exists(checkout.path));
      assert.equal(yield* fs.readFileString(path.join(root, "initial")), "owner edit");
      assert.equal(yield* git(root, "rev-parse", "topic"), headSha);
    }).pipe(Effect.scoped, Effect.provide(services)),
);
