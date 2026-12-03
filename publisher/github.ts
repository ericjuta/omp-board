import { Array as Arr, Effect, Option, Record as Rec, Schema, String as Str } from 'effect';
import { refused, Refused } from './errors.ts';
import { SHA } from './approval.ts';
import type { GitHub, PullRequest } from './publish.ts';

/** A token from the environment, or the exact "missing token" sentence. */
export function checkToken(token: string | undefined): string {
  if (token === undefined || token.length > 1024 || /[^a-zA-Z0-9_\-.]/.test(token)) {
    throw refused('Set OMP_PUBLISH_GITHUB_TOKEN in the publisher environment');
  }
  return token;
}

function record(value: unknown): Record<string, unknown> {
  if (value instanceof Array || value === null || typeof value !== 'object') throw refused('Unexpected GitHub response');
  return value as Record<string, unknown>;
}

function ref(value: unknown): PullRequest['base'] {
  const { ref, sha, repo } = record(value);
  const fullName = repo === null ? null : record(repo).full_name;
  if (typeof ref !== 'string' || typeof sha !== 'string' || !SHA.test(sha)
    || !(fullName === null || typeof fullName === 'string')) throw refused('Invalid GitHub PR ref');
  return { ref, sha, repository: typeof fullName === 'string' ? Str.toLowerCase(fullName) : null };
}

function prNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw refused('Invalid GitHub PR number');
  return value;
}

function pull(value: unknown): PullRequest {
  const { number, state, draft, base, head } = record(value);
  if (typeof state !== 'string' || typeof draft !== 'boolean') throw refused('Invalid GitHub PR response');
  return { number: prNumber(number), state, draft, base: ref(base), head: ref(head) };
}

const encodeBody = (body: Record<string, unknown>): string =>
  Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body));

const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, Refused> =>
  Effect.tryPromise({ try: run, catch: error => (Schema.is(Refused)(error) ? error : refused(error instanceof Error ? error.message : 'GitHub request failed')) });

interface Api {
  (path: string, status: number, body?: Record<string, unknown>, allowMissing?: boolean): Effect.Effect<unknown, Refused>;
}

/** A request function, as the tests inject one. Calling it is not a global fetch. */
export type Request = (input: string, init: RequestInit) => Promise<Response>;

export function github(repository: string, token: string, request: Request): GitHub;
export function github(repository: string, token: string): (request: Request) => GitHub;
export function github(...args: unknown[]): GitHub | ((request: Request) => GitHub) {
  const [repository, token, request = fetch] = args as [string, string, Request | undefined];
  const root = `https://api.github.com/repos/${repository}`;

  const decode = (response: Response): Effect.Effect<unknown, Refused> =>
    attempt(() => response.json()).pipe(
      Effect.mapError(() => refused('GitHub returned invalid JSON')),
      Effect.filterOrFail(result => result !== null, () => refused('GitHub returned invalid JSON')),
    );

  const api: Api = (path, status, body, allowMissing = false) => Effect.gen(function*() {
    const response = yield* attempt(() => request(`${root}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : encodeBody(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })).pipe(Effect.mapError(() => refused('GitHub request failed')));
    if (allowMissing === true && response.status === 404) return null;
    if (response.status !== status) return yield* refused(`GitHub returned HTTP ${response.status}`);
    return yield* decode(response);
  });

  const legacy = <A>(program: Effect.Effect<A, Refused, never>): Promise<A> =>
    Effect.runPromise(program).catch((error: unknown) => {
      throw Schema.is(Refused)(error) ? new Error(error.message) : error;
    });

  return {
    branchSha: (branch) => {
      const path = Arr.join('/')(Arr.map(Str.split('/')(branch), encodeURIComponent));
      const program = api(`/git/ref/heads/${path}`, 200, undefined, true).pipe(Effect.flatMap(result => {
        if (result === null) return Effect.succeed<string | null>(null);
        const value = record(result);
        const object = record(value.object);
        const sha = object.sha;
        if (value.ref !== `refs/heads/${branch}` || object.type !== 'commit'
          || typeof sha !== 'string' || !SHA.test(sha)) return Effect.fail(refused('Invalid GitHub branch response'));
        return Effect.succeed<string | null>(sha);
      }));
      return legacy(program);
    },
    pullNumbers: (headRef, state) => {
      // Two results are enough to reject a shared head branch.
      const query = new URLSearchParams({ state, head: `${Arr.headNonEmpty(Str.split('/')(repository))}:${headRef}`, per_page: '2' });
      return legacy(api(`/pulls?${query}`, 200).pipe(Effect.flatMap(result => {
        if (!Arr.isArray(result)) return Effect.fail(refused('Invalid GitHub pull request list'));
        return Effect.try({
          try: () => Arr.map(result, entry => prNumber(record(entry).number)),
          catch: () => refused('Invalid GitHub PR number'),
        });
      })));
    },
    getPullRequest: (number) => legacy(api(`/pulls/${number}`, 200).pipe(Effect.map(pull))),
    openDraft: (pr) => legacy(api('/pulls', 201, { ...pr, draft: true, maintainer_can_modify: false }).pipe(Effect.map(pull))),
  };
}

/** Re-exported for the CLI edge: `checkToken` throws, this returns an Effect. */
export const tokenEffect = (token: string | undefined): Effect.Effect<string, Refused> =>
  Effect.try({ try: () => checkToken(token), catch: () => refused('Set OMP_PUBLISH_GITHUB_TOKEN in the publisher environment') });
