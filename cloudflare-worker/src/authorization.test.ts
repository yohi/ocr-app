import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createAppAuth } from "@octokit/auth-app";
import worker from "./index";

vi.mock("@octokit/auth-app", () => ({
  createAppAuth: vi.fn(() => vi.fn(() => Promise.resolve({ token: "test-token" }))),
}));

const env = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----",
  WEBHOOK_SECRET: "test-secret",
  GITHUB_APP_SLUG: "opencodereview-app",
};

const author = { id: 1001, login: "alice", type: "User" };
const body = "@opencodereview-app review PRIVATE-COMMENT-TEXT";

function commentPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: "created",
    issue: { number: 1, pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/1" } },
    comment: { id: 123, body, user: author },
    repository: { id: 777, full_name: "owner/repo", owner: { login: "owner" }, name: "repo" },
    sender: author,
    installation: { id: 456 },
    ...overrides,
  };
}

const actorPayload = (user: unknown) => commentPayload({ comment: { id: 123, body, user }, sender: user });

const pullRequest = {
  number: 1,
  head: { sha: "abc123", repo: { full_name: "owner/repo" } },
  base: { ref: "main", repo: { id: 777, full_name: "owner/repo" } },
};

function permission(value: string, roleName = value, user: unknown = { id: 1001, login: "alice" }) {
  return { permission: value, role_name: roleName, user };
}

function reply(status: number, data: unknown = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => "" };
}

const fetchMock = vi.fn();
let permissionReply: () => unknown;
let pullRequestReply: () => unknown;
let logs: string[];

beforeEach(() => {
  permissionReply = () => reply(200, permission("write"));
  pullRequestReply = () => reply(200, pullRequest);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/permission")) return permissionReply();
    if (url.endsWith("/pulls/1") && init?.method === undefined) return pullRequestReply();
    if (url.endsWith("/check-runs")) return reply(201, { id: 98765 });
    return reply(204);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  vi.mocked(createAppAuth).mockClear();
  logs = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function deliver(payload: unknown, event = "issue_comment", secret = env.WEBHOOK_SECRET) {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
  const signature = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return worker.fetch(
    new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": `sha256=${signature}` },
      body: raw,
    }),
    env,
  );
}

/** Every state-changing GitHub request: reaction, check run, repository dispatch. */
function writes(): string[] {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") !== "GET")
    .map(([url]) => String(url));
}

function auditEntries(): Array<Record<string, unknown>> {
  return logs
    .filter((line) => line.startsWith('{"event":"review_authorization"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function expectAudit(decision: "allow" | "deny", reason: string) {
  expect(auditEntries()).toEqual([expect.objectContaining({ decision, reason })]);
  expect(logs.join("\n")).not.toContain("PRIVATE-COMMENT-TEXT");
  expect(logs.join("\n")).not.toContain("test-token");
}

describe("comment review authorization: effective repository permission", () => {
  it.each([
    ["admin", permission("admin")],
    ["maintain (reported as write)", permission("write", "maintain")],
    ["write", permission("write")],
    ["custom role based on write", permission("write", "release-manager")],
  ])("allows %s", async (_label, data) => {
    permissionReply = () => reply(200, data);

    expect((await deliver(commentPayload())).status).toBe(200);

    expect(writes()).toEqual([
      "https://api.github.com/repos/owner/repo/issues/comments/123/reactions",
      "https://api.github.com/repos/owner/repo/check-runs",
      "https://api.github.com/repos/yohi/ocr-app/dispatches",
    ]);
    expectAudit("allow", "authorized");
  });

  it.each([
    ["triage (reported as read)", permission("read", "triage"), {}],
    ["read", permission("read"), {}],
    ["no permission", permission("none"), {}],
    ["pull request author without write access", permission("read"), {
      issue: { number: 1, user: author, pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/1" } },
    }],
    ["organization member without repository permission", permission("none"), {
      comment: { id: 123, body, user: author, author_association: "MEMBER" },
    }],
    ["OWNER author_association without repository permission", permission("read"), {
      comment: { id: 123, body, user: author, author_association: "OWNER" },
    }],
  ])("denies %s", async (_label, data, overrides) => {
    permissionReply = () => reply(200, data);

    expect((await deliver(commentPayload(overrides))).status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([]);
    expectAudit("deny", "insufficient_permission");
  });

  it.each([
    ["an unrecognised permission value", permission("owner")],
    ["a missing permission", { role_name: "admin", user: { id: 1001 } }],
    ["a null user", permission("admin", "admin", null)],
    ["a non-object body", "admin"],
  ])("denies %s", async (_label, data) => {
    permissionReply = () => reply(200, data);

    expect((await deliver(commentPayload())).status).toBe(200);

    expect(writes()).toEqual([]);
    expectAudit("deny", "permission_unknown");
  });

  it("denies a permission answer that describes a different account", async () => {
    permissionReply = () => reply(200, permission("admin", "admin", { id: 2002, login: "alice" }));

    expect((await deliver(commentPayload())).status).toBe(200);

    expect(writes()).toEqual([]);
    expectAudit("deny", "identity_mismatch");
  });
});

describe("comment review authorization: permission lookup failure", () => {
  it.each([
    [403, 503, "github_api_failure"],
    [404, 200, "permission_unknown"],
    [429, 503, "github_api_failure"],
    [500, 503, "github_api_failure"],
    [502, 503, "github_api_failure"],
    [503, 503, "github_api_failure"],
  ])("denies on HTTP %i", async (githubStatus, responseStatus, reason) => {
    permissionReply = () => reply(githubStatus);

    expect((await deliver(commentPayload())).status).toBe(responseStatus);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([]);
    expectAudit("deny", reason);
    expect(auditEntries()[0]?.github_status).toBe(githubStatus);
  });

  it.each([
    ["a network error", () => Promise.reject(new TypeError("network"))],
    ["invalid JSON", () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad"); } })],
  ])("denies on %s", async (_label, failure) => {
    permissionReply = failure;

    expect((await deliver(commentPayload())).status).toBe(503);

    expect(writes()).toEqual([]);
    expectAudit("deny", "github_api_failure");
  });

  it("denies when the permission lookup times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started: () => void = () => {};
    const lookupStarted = new Promise<void>((resolve) => { started = resolve; });
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      started();
    }));

    const pending = deliver(commentPayload());
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await pending).status).toBe(503);
    expect(writes()).toEqual([]);
    expectAudit("deny", "github_api_failure");
  });

  it("denies when the installation token cannot be issued", async () => {
    vi.mocked(createAppAuth).mockImplementationOnce(
      () => vi.fn(() => Promise.reject(new Error("no token"))) as unknown as ReturnType<typeof createAppAuth>,
    );

    expect((await deliver(commentPayload())).status).toBe(503);

    expect(fetchMock).not.toHaveBeenCalled();
    expectAudit("deny", "github_api_failure");
  });
});

describe("comment review authorization: rejected before any GitHub access", () => {
  it.each([
    ["a missing comment author", actorPayload(undefined)],
    ["a null comment author", actorPayload(null)],
    ["a non-numeric author id", actorPayload({ ...author, id: "1001" })],
    ["a login that is not a GitHub login", actorPayload({ ...author, login: "../../../user" })],
    ["a non-user account type", actorPayload({ ...author, type: "Organization" })],
    ["a missing sender", commentPayload({ sender: undefined })],
    ["a missing repository id", commentPayload({ repository: { full_name: "owner/repo", owner: { login: "owner" }, name: "repo" } })],
    ["a path-like repository name", commentPayload({ repository: { id: 777, full_name: "owner/..", owner: { login: "owner" }, name: ".." } })],
    ["an invalid installation id", commentPayload({ installation: { id: 0 } })],
  ])("rejects %s", async (_label, payload) => {
    expect((await deliver(payload)).status).toBe(400);

    expect(createAppAuth).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expectAudit("deny", "invalid_input");
  });

  it.each([
    ["a Bot account", { id: 41898282, login: "github-actions[bot]", type: "Bot" }],
    ["a [bot] login", { id: 1001, login: "helper[bot]", type: "User" }],
    ["this App itself", { id: 5, login: "opencodereview-app[bot]", type: "Bot" }],
  ])("denies %s", async (_label, user) => {
    expect((await deliver(actorPayload(user))).status).toBe(200);

    expect(createAppAuth).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expectAudit("deny", "unapproved_bot");
  });

  it.each([
    ["repository full_name disagrees with owner/name", commentPayload({
      repository: { id: 777, full_name: "other/repo", owner: { login: "owner" }, name: "repo" },
    })],
    ["sender is not the comment author", commentPayload({ sender: { id: 2002, login: "mallory", type: "User" } })],
  ])("denies when %s", async (_label, payload) => {
    expect((await deliver(payload)).status).toBe(200);

    expect(fetchMock).not.toHaveBeenCalled();
    expectAudit("deny", "identity_mismatch");
  });

  it("rejects an invalid webhook signature even for an authorized author", async () => {
    expect((await deliver(commentPayload(), "issue_comment", "wrong-secret")).status).toBe(401);

    expect(createAppAuth).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores comments that do not request a review", async () => {
    const payload = commentPayload({ comment: { id: 123, body: "looks good", user: author } });

    expect((await deliver(payload)).status).toBe(200);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(auditEntries()).toEqual([]);
  });
});

describe("comment review authorization: pull request binding", () => {
  const base = pullRequest.base;

  it.each([
    ["a different base repository id", { ...pullRequest, base: { ...base, repo: { ...base.repo, id: 888 } } }],
    ["a different base repository name", { ...pullRequest, base: { ...base, repo: { ...base.repo, full_name: "other/repo" } } }],
    ["a different pull request number", { ...pullRequest, number: 2 }],
  ])("denies %s without side effects", async (_label, data) => {
    pullRequestReply = () => reply(200, data);

    expect((await deliver(commentPayload())).status).toBe(200);

    expect(writes()).toEqual([]);
    expectAudit("deny", "identity_mismatch");
  });

  it.each([
    ["no base repository", { ...pullRequest, base: { ref: "main" } }],
    ["no number", { head: pullRequest.head, base }],
  ])("rejects a pull request response with %s", async (_label, data) => {
    pullRequestReply = () => reply(200, data);

    expect((await deliver(commentPayload())).status).toBe(502);

    expect(writes()).toEqual([]);
    expectAudit("deny", "github_api_failure");
  });

  it("keeps the upstream status and has no side effects when the lookup fails", async () => {
    pullRequestReply = () => reply(404);

    expect((await deliver(commentPayload())).status).toBe(404);

    expect(writes()).toEqual([]);
    expectAudit("deny", "github_api_failure");
  });
});

describe("label-based automatic review keeps its existing contract", () => {
  const labeled = {
    action: "labeled",
    number: 1,
    label: { name: "review" },
    pull_request: {
      head: { sha: "abc123", repo: { full_name: "contributor/repo" } },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
      labels: [{ name: "review" }],
    },
    repository: { id: 777, full_name: "owner/repo", owner: { login: "owner" }, name: "repo" },
    sender: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
    installation: { id: 456 },
  };

  it.each(["opened", "synchronize", "reopened", "labeled"])(
    "dispatches a labeled external-contributor PR on %s without a user permission lookup",
    async (action) => {
      expect((await deliver({ ...labeled, action }, "pull_request")).status).toBe(200);

      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "https://api.github.com/repos/owner/repo/check-runs",
        "https://api.github.com/repos/yohi/ocr-app/dispatches",
      ]);
      const dispatch = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
      expect(dispatch.client_payload.head_repo).toBe("contributor/repo");
    },
  );
});

describe("head repository identity in the dispatch payload", () => {
  // The engine treats a PR as internal only when head_repo equals target_repo.
  const unknownHeads: Array<[string, Record<string, unknown>]> = [
    ["a deleted fork (repo: null)", { repo: null }],
    ["no head repository", {}],
    ["no full_name", { repo: {} }],
    ["an empty full_name", { repo: { full_name: "" } }],
    ["a blank full_name", { repo: { full_name: "   " } }],
    ["a non-string full_name", { repo: { full_name: 5 } }],
  ];
  const knownHeads: Array<[string, Record<string, unknown>, string]> = [
    ["an internal pull request", { repo: { full_name: "owner/repo" } }, "owner/repo"],
    ["an external fork", { repo: { full_name: "contributor/repo" } }, "contributor/repo"],
  ];
  const cases: Array<[string, Record<string, unknown>, string | null]> = [
    ...knownHeads,
    ...unknownHeads.map(([label, head]): [string, Record<string, unknown>, null] => [label, head, null]),
  ];

  function dispatched(): Record<string, unknown> {
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/dispatches"));
    return JSON.parse((call?.[1] as RequestInit).body as string).client_payload;
  }

  it.each(cases)("label path: %s", async (_label, head, expected) => {
    const payload = {
      action: "synchronize",
      number: 1,
      pull_request: {
        head: { sha: "abc123", ...head },
        base: { ref: "main", repo: { full_name: "owner/repo" } },
        labels: [{ name: "review" }],
      },
      repository: { id: 777, full_name: "owner/repo", owner: { login: "owner" }, name: "repo" },
      installation: { id: 456 },
    };

    expect((await deliver(payload, "pull_request")).status).toBe(200);

    expect(dispatched()).toMatchObject({ target_repo: "owner/repo", head_repo: expected });
  });

  it.each(cases)("comment path: %s", async (_label, head, expected) => {
    pullRequestReply = () => reply(200, { ...pullRequest, head: { sha: "abc123", ...head } });

    expect((await deliver(commentPayload())).status).toBe(200);

    expect(dispatched()).toMatchObject({ target_repo: "owner/repo", head_repo: expected });
  });
});
