import { describe, expect, it } from "@effect/vitest";

import {
  boardColumns,
  openBoardTasks,
  type LinearIssue,
  type LinearState,
  linearFailure,
  linearProject,
} from "./linearBoard.ts";

const states: ReadonlyArray<LinearState> = [
  { id: "done", name: "Done", type: "completed", color: "#5e6ad2", position: 0 },
  { id: "review", name: "In Review", type: "started", color: "#0f783c", position: 2 },
  { id: "todo", name: "Todo", type: "unstarted", color: "#e2e2e2", position: 0 },
  { id: "doing", name: "In Progress", type: "started", color: "#f2c94c", position: 1 },
  { id: "backlog", name: "Backlog", type: "backlog", color: "#bec2c8", position: 0 },
  { id: "triage", name: "Triage", type: "triage", color: "#fc7840", position: 0 },
  { id: "canceled", name: "Canceled", type: "canceled", color: "#95a2b3", position: 0 },
];

const issue = (overrides: Partial<LinearIssue> & Pick<LinearIssue, "id">): LinearIssue => ({
  identifier: `ENG-${overrides.id}`,
  title: `Issue ${overrides.id}`,
  url: `https://linear.app/acme/issue/ENG-${overrides.id}`,
  priority: 0,
  createdAt: "2026-11-13T10:00:00.000Z",
  startedAt: null,
  updatedAt: "2026-11-14T10:00:00.000Z",
  sortOrder: 0,
  state: { id: "todo" },
  assignee: null,
  labels: { nodes: [] },
  threadLinks: { nodes: [] },
  attachments: { nodes: [] },
  ...overrides,
});

it("pages large filtered boards without losing matches or overflowing tool results", () => {
  const issues = Array.from({ length: 500 }, (_, i) =>
    issue({ id: String(i + 1), title: "a".repeat(200), sortOrder: i }),
  );
  const board = {
    team: { id: "eng", key: "ENG", name: "Engineering" },
    project: null,
    fetchedAt: "2026-11-13T10:00:00.000Z",
    truncated: false,
    columns: boardColumns(states, issues),
  };
  const seen: string[] = [];
  while (seen.length < issues.length) {
    const page = openBoardTasks(board, { status: "Todo", offset: seen.length });
    expect(JSON.stringify(page, null, 2).length).toBeLessThan(16000);
    expect(page.tasks.length).toBeGreaterThan(0);
    seen.push(...page.tasks.map((task) => task.identifier));
    expect(page.truncated).toBe(seen.length < issues.length);
    expect(page.nextOffset).toBe(page.truncated ? seen.length : undefined);
  }
  expect(seen).toEqual(issues.map((task) => task.identifier));
  expect(openBoardTasks(board, { identifiers: ["ENG-500"] }).tasks[0]?.identifier).toBe("ENG-500");
});

describe("boardColumns", () => {
  it("orders columns as Linear's board does and issues by their manual order", () => {
    const columns = boardColumns(states, [
      issue({ id: "1", state: { id: "doing" }, sortOrder: 20 }),
      issue({ id: "2", state: { id: "doing" }, sortOrder: -5 }),
      issue({ id: "3", state: { id: "done" } }),
      issue({ id: "4", state: { id: "unknown-state" } }),
    ]);
    expect(columns.map((column) => column.state.name)).toEqual([
      "Triage",
      "Backlog",
      "Todo",
      "In Progress",
      "In Review",
      "Done",
      "Canceled",
    ]);
    expect(columns[3]?.issues.map((entry) => entry.identifier)).toEqual(["ENG-2", "ENG-1"]);
    expect(columns[5]?.issues.map((entry) => entry.identifier)).toEqual(["ENG-3"]);
    expect(columns.flatMap((column) => column.issues)).toHaveLength(3);
  });

  it("maps assignees, labels, priority, pull requests and thread links", () => {
    const dana = { id: "u1", name: "Dana Kim", displayName: "dana", avatarUrl: null, isMe: true };
    const ana = { id: "u2", name: "Ana Ruiz", displayName: "", avatarUrl: "a.png", isMe: false };
    const [todo] = boardColumns(
      [states[2]!],
      [
        issue({
          id: "7",
          priority: 2,
          startedAt: "2026-11-14T08:00:00.000Z",
          assignee: dana,
          labels: { nodes: [{ id: "l1", name: "Bug", color: "#eb5757" }] },
          threadLinks: {
            nodes: [
              {
                url: "t3-thread://v2/env-1/thread-9",
                createdAt: "2026-11-14T07:00:00.000Z",
                creator: dana,
              },
              {
                url: "https://app.t3.codes/threads/env-2/thread-3",
                createdAt: "2026-11-14T09:00:00.000Z",
                creator: ana,
              },
              {
                url: "https://app.t3.codes/threads/env-1/thread-9",
                createdAt: "2026-11-14T08:00:00.000Z",
                creator: null,
              },
              { url: "t3-thread://v2/env-1", createdAt: "2026-11-14T10:00:00.000Z", creator: null },
            ],
          },
          attachments: {
            nodes: [
              {
                url: "https://github.com/acme/web/pull/42",
                sourceType: "github",
                metadata: { status: "merged", number: 42 },
              },
              { url: "https://github.com/acme/web/issues/9", sourceType: "github", metadata: {} },
              { url: "https://example.com/acme/web/pull/3", sourceType: null, metadata: null },
            ],
          },
        }),
      ],
    );
    expect(todo?.issues[0]).toEqual({
      id: "7",
      identifier: "ENG-7",
      title: "Issue 7",
      url: "https://linear.app/acme/issue/ENG-7",
      stateId: "todo",
      assignee: { id: "u1", name: "Dana Kim", avatarUrl: null, isMe: true },
      labels: [{ id: "l1", name: "Bug", color: "#eb5757" }],
      priority: 2,
      createdAt: "2026-11-13T10:00:00.000Z",
      startedAt: "2026-11-14T08:00:00.000Z",
      updatedAt: "2026-11-14T10:00:00.000Z",
      pullRequests: [
        {
          url: "https://github.com/acme/web/pull/42",
          host: "github.com",
          repository: "acme/web",
          number: 42,
          linearStatus: "merged",
        },
      ],
      threads: [
        {
          environmentId: "env-2",
          threadId: "thread-3",
          linkedAt: "2026-11-14T09:00:00.000Z",
          linkedBy: { id: "u2", name: "Ana Ruiz", avatarUrl: "a.png", isMe: false },
        },
        {
          environmentId: "env-1",
          threadId: "thread-9",
          linkedAt: "2026-11-14T08:00:00.000Z",
          linkedBy: null,
        },
      ],
    });
  });
});

describe("linearFailure", () => {
  it.each([
    ["data without errors", 200, { data: { viewer: {} } }, undefined, null],
    ["HTTP 429", 429, { errors: [] }, "120", { reason: "rate-limited", retryAfterSeconds: 120 }],
    [
      "a RATELIMITED error",
      400,
      { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] },
      undefined,
      { reason: "rate-limited" },
    ],
    [
      "an authentication error",
      400,
      {
        errors: [
          {
            message: "Authentication required, not authenticated",
            extensions: { type: "authentication error", code: "AUTHENTICATION_ERROR" },
          },
        ],
      },
      undefined,
      { reason: "unauthorized" },
    ],
    ["HTTP 401", 401, null, undefined, { reason: "unauthorized" }],
    ["HTTP 503", 503, null, undefined, { reason: "unreachable" }],
    [
      "a lookup of an issue that does not exist",
      200,
      {
        data: null,
        errors: [
          {
            message: "Entity not found: Issue",
            extensions: { type: "invalid input", code: "INPUT_ERROR" },
          },
        ],
      },
      undefined,
      { reason: "issue-not-found" },
    ],
    [
      "a query error",
      400,
      { errors: [{ message: "Field 'x' does not exist" }] },
      undefined,
      {
        reason: "invalid-response",
        detail: "Linear refused the request: Field 'x' does not exist",
      },
    ],
  ] as const)("classifies %s", (_name, status, body, retryAfter, expected) => {
    const failure = linearFailure({ status, body, retryAfter });
    if (expected === null) {
      expect(failure).toBeNull();
    } else {
      expect(failure).toMatchObject(expected);
    }
  });

  it("leaves out a retry delay Linear did not give", () => {
    expect(linearFailure({ status: 429, body: null, retryAfter: "soon" })).not.toHaveProperty(
      "retryAfterSeconds",
    );
  });
});

describe("linearProject", () => {
  const checkout = {
    id: "p1",
    slugId: "a1b2c3d4e5f6",
    name: "Checkout",
    url: "https://linear.app/acme/project/checkout-a1b2c3d4e5f6",
  };
  const otherCheckout = { ...checkout, id: "p2", slugId: "0f9e8d7c6b5a" };
  const namedLikeSlug = { ...checkout, id: "p3", slugId: "112233445566", name: "a1b2c3d4e5f6" };

  it.each([
    ["one project by name", [checkout], "checkout", "p1"],
    ["one project by URL id", [checkout], "a1b2c3d4e5f6", "p1"],
    ["the URL id over a name match", [namedLikeSlug, checkout], "a1b2c3d4e5f6", "p1"],
    ["two projects with the name", [checkout, otherCheckout], "Checkout", "ambiguous"],
    ["no match", [], "Checkout", null],
  ] as const)("finds %s", (_name, candidates, wanted, expected) => {
    const found = linearProject(candidates, wanted);
    expect(typeof found === "object" && found !== null ? found.id : found).toBe(expected);
  });
});
