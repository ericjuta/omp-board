import { SHA } from "./approval.ts";
import type { GitHub, PullRequest } from "./publish.ts";

export function checkToken(token: string | undefined): string {
  if (!token || token.length > 1024 || /[^a-zA-Z0-9_\-.]/.test(token)) {
    throw new Error("Set OMP_PUBLISH_GITHUB_TOKEN in the publisher environment");
  }
  return token;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected GitHub response");
  return value as Record<string, unknown>;
}

function ref(value: unknown): PullRequest["base"] {
  const { ref, sha, repo } = record(value);
  const fullName = repo === null ? null : record(repo).full_name;
  if (typeof ref !== "string" || typeof sha !== "string" || !SHA.test(sha)
    || (fullName !== null && typeof fullName !== "string")) throw new Error("Invalid GitHub PR ref");
  return { ref, sha, repository: typeof fullName === "string" ? fullName.toLowerCase() : null };
}

function prNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Invalid GitHub PR number");
  return value;
}

function pull(value: unknown): PullRequest {
  const { number, state, draft, base, head } = record(value);
  if (typeof state !== "string" || typeof draft !== "boolean") throw new Error("Invalid GitHub PR response");
  return { number: prNumber(number), state, draft, base: ref(base), head: ref(head) };
}

export function github(repository: string, token: string, request: typeof fetch = fetch): GitHub {
  const root = `https://api.github.com/repos/${repository}`;
  async function api(path: string, status: number, body?: object, allowMissing = false): Promise<unknown> {
    let response: Response;
    try {
      response = await request(`${root}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("GitHub request failed");
    }
    if (allowMissing && response.status === 404) return null;
    if (response.status !== status) throw new Error(`GitHub returned HTTP ${response.status}`);
    try {
      const result: unknown = await response.json();
      if (result === null) throw new Error();
      return result;
    } catch {
      throw new Error("GitHub returned invalid JSON");
    }
  }
  return {
    async branchSha(branch) {
      const path = branch.split("/").map(encodeURIComponent).join("/");
      const result = await api(`/git/ref/heads/${path}`, 200, undefined, true);
      if (result === null) return null;
      const value = record(result);
      const object = record(value.object);
      if (value.ref !== `refs/heads/${branch}` || object.type !== "commit"
        || typeof object.sha !== "string" || !SHA.test(object.sha)) throw new Error("Invalid GitHub branch response");
      return object.sha;
    },
    async pullNumbers(headRef, state) {
      // Two results are enough to reject a shared head branch.
      const query = new URLSearchParams({ state, head: `${repository.split("/")[0]}:${headRef}`, per_page: "2" });
      const result = await api(`/pulls?${query}`, 200);
      if (!Array.isArray(result)) throw new Error("Invalid GitHub pull request list");
      return result.map(entry => prNumber(record(entry).number));
    },
    async getPullRequest(number) {
      return pull(await api(`/pulls/${number}`, 200));
    },
    async openDraft(pr) {
      return pull(await api("/pulls", 201, { ...pr, draft: true, maintainer_can_modify: false }));
    },
  };
}
