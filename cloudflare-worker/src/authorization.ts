// --- コメント経由のレビュー起動認可 ---
// Webhook 署名は配送元が GitHub であることしか示さない。起動可否は、対象リポジトリに対する
// 投稿者の実効権限を GitHub API で確認して決める。判定できない場合はすべて拒否する。

export type DenialReason =
  | "insufficient_permission"
  | "permission_unknown"
  | "github_api_failure"
  | "invalid_input"
  | "unapproved_bot"
  | "identity_mismatch";

export type ReviewRequest = {
  readonly owner: string;
  readonly repo: string;
  readonly repositoryId: number;
  readonly prNumber: number;
  readonly commentId: number;
  readonly installationId: number;
  readonly actor: {
    readonly id: number;
    readonly login: string;
  };
};

type Denial = { readonly ok: false; readonly reason: DenialReason; readonly githubStatus?: number };

// permission は legacy base role。maintain は write、triage は read に丸められて返る。
const ALLOWED_PERMISSIONS = new Set(["admin", "write"]);
const DENIED_PERMISSIONS = new Set(["read", "none"]);
const PERMISSION_TIMEOUT_MS = 5_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// URL に埋め込む値なので、GitHub の命名規則外の文字は受け付けない。
function isLogin(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
}

function isRepositoryName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== "..";
}

function isSameRepositoryName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function readReviewRequest(payload: unknown): { readonly ok: true; readonly request: ReviewRequest } | Denial {
  const invalid: Denial = { ok: false, reason: "invalid_input" };
  const root = asRecord(payload);
  const repository = asRecord(root?.repository);
  const owner = asRecord(repository?.owner)?.login;
  const repo = repository?.name;
  const repositoryId = repository?.id;
  const fullName = repository?.full_name;
  const prNumber = asRecord(root?.issue)?.number;
  const comment = asRecord(root?.comment);
  const commentId = comment?.id;
  const author = asRecord(comment?.user);
  const sender = asRecord(root?.sender);
  const installationId = asRecord(root?.installation)?.id;

  if (
    !isLogin(owner) ||
    !isRepositoryName(repo) ||
    !isPositiveInteger(repositoryId) ||
    typeof fullName !== "string" ||
    !isPositiveInteger(prNumber) ||
    !isPositiveInteger(commentId) ||
    !isPositiveInteger(installationId) ||
    !author ||
    !isPositiveInteger(author.id) ||
    typeof author.login !== "string" ||
    !sender ||
    !isPositiveInteger(sender.id)
  ) {
    return invalid;
  }

  // 承認済みの Bot コメント起動経路は存在しないため、Bot はすべて拒否する。
  if (author.type === "Bot" || author.login.endsWith("[bot]")) {
    return { ok: false, reason: "unapproved_bot" };
  }
  if (author.type !== "User" || !isLogin(author.login)) {
    return invalid;
  }

  if (!isSameRepositoryName(fullName, `${owner}/${repo}`) || sender.id !== author.id) {
    return { ok: false, reason: "identity_mismatch" };
  }

  return {
    ok: true,
    request: {
      owner,
      repo,
      repositoryId,
      prNumber,
      commentId,
      installationId,
      actor: { id: author.id, login: author.login },
    },
  };
}

export async function checkReviewPermission(
  token: string,
  request: ReviewRequest,
): Promise<{ readonly ok: true; readonly permission: string } | Denial> {
  const abortController = new AbortController();
  // 本文の読み取りまでを制限時間に含める
  const timeout = setTimeout(() => abortController.abort(), PERMISSION_TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://api.github.com/repos/${request.owner}/${request.repo}/collaborators/${encodeURIComponent(request.actor.login)}/permission`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "Cloudflare-Worker-OCR-App",
        },
        signal: abortController.signal,
      },
    );
    if (!res.ok) {
      return {
        ok: false,
        reason: res.status === 404 ? "permission_unknown" : "github_api_failure",
        githubStatus: res.status,
      };
    }

    const data = asRecord(await res.json());
    const permission = data?.permission;
    const userId = asRecord(data?.user)?.id;
    if (typeof permission !== "string" || !isPositiveInteger(userId)) {
      return { ok: false, reason: "permission_unknown" };
    }
    // login は改名・再利用されうるため、数値 ID で同一人物であることを確認する
    if (userId !== request.actor.id) {
      return { ok: false, reason: "identity_mismatch" };
    }
    if (ALLOWED_PERMISSIONS.has(permission)) {
      return { ok: true, permission };
    }
    return { ok: false, reason: DENIED_PERMISSIONS.has(permission) ? "insufficient_permission" : "permission_unknown" };
  } catch {
    return { ok: false, reason: "github_api_failure" };
  } finally {
    clearTimeout(timeout);
  }
}

export function verifyPullRequestIdentity(
  pullRequest: unknown,
  request: ReviewRequest,
): { readonly ok: true } | Denial {
  const data = asRecord(pullRequest);
  const baseRepo = asRecord(asRecord(data?.base)?.repo);
  const number = data?.number;
  const baseRepoId = baseRepo?.id;
  const baseRepoName = baseRepo?.full_name;
  if (!isPositiveInteger(number) || !isPositiveInteger(baseRepoId) || typeof baseRepoName !== "string") {
    return { ok: false, reason: "github_api_failure" };
  }
  if (
    number !== request.prNumber ||
    baseRepoId !== request.repositoryId ||
    !isSameRepositoryName(baseRepoName, `${request.owner}/${request.repo}`)
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  return { ok: true };
}

/** 監査ログ。トークンやコメント本文は渡さないこと。 */
export function auditReviewAuthorization(
  decision: "allow" | "deny",
  reason: DenialReason | "authorized",
  request?: ReviewRequest,
  details: { readonly permission?: string; readonly githubStatus?: number } = {},
): void {
  console.log(
    JSON.stringify({
      event: "review_authorization",
      decision,
      reason,
      repository: request ? `${request.owner}/${request.repo}` : undefined,
      pr_number: request?.prNumber,
      comment_id: request?.commentId,
      actor_id: request?.actor.id,
      permission: details.permission,
      github_status: details.githubStatus,
    }),
  );
}

/**
 * 確定した拒否は 200 で受理し、再配送の対象にしない。
 * 判定不能（GitHub API 失敗）は 503 とし、配送履歴から手動で再配送できるようにする。
 */
export function denialResponse(reason: DenialReason): Response {
  if (reason === "invalid_input") {
    return new Response("Invalid payload", { status: 400 });
  }
  if (reason === "github_api_failure") {
    return new Response("Authorization unavailable", { status: 503 });
  }
  return new Response("OK", { status: 200 });
}
