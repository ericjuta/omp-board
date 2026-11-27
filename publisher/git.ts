import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { SHA, type Manifest } from "./approval.ts";
import type { Publisher, Revision } from "./publish.ts";

const exec = promisify(execFile);

interface Remote {
  url: string;
  protocol: "https" | "file";
  token?: string;
}

export function githubRevision(token: string): Publisher["withRevision"] {
  return (m, patch, run) => withScratchGit({ url: `https://github.com/${m.repository}.git`, protocol: "https", token }, m, patch, run);
}

// The file protocol is a seam for tests using a disposable bare remote. The CLI only uses githubRevision.
export async function withScratchGit<T>(remote: Remote, manifest: Manifest, patch: Buffer,
  run: (revision: Revision) => Promise<T>,
): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "omp-publisher-"));
  const m = manifest;
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    HOME: scratch,
    XDG_CONFIG_HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: remote.protocol,
    GIT_AUTHOR_NAME: "OMP Board Publisher",
    GIT_AUTHOR_EMAIL: "publisher@omp-board.invalid",
    GIT_AUTHOR_DATE: m.approvedAt,
    GIT_COMMITTER_NAME: "OMP Board Publisher",
    GIT_COMMITTER_EMAIL: "publisher@omp-board.invalid",
    GIT_COMMITTER_DATE: m.approvedAt,
  };
  // Only network Git commands receive a token; never put it in a URL, argv, or repo config file.
  const networkEnv = remote.token ? {
    ...env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${remote.token}`).toString("base64")}`,
  } : env;

  async function git(args: string[], input?: Buffer, network = false): Promise<string> {
    const command = exec("/usr/bin/git", [
      "-c", "core.hooksPath=/dev/null",
      "-c", "http.followRedirects=false",
      "-c", "fetch.fsckObjects=true",
      ...args,
    ], {
      cwd: scratch,
      env: network ? networkEnv : env,
      timeout: 60_000,
      killSignal: "SIGKILL",
      maxBuffer: 512 * 1024,
    });
    command.child.stdin?.on("error", () => {});
    command.child.stdin?.end(input);
    try {
      return (await command).stdout;
    } catch {
      // Don't surface child output: it can include artifact data or network credentials.
      throw new Error(`Git ${args[0]} failed`);
    }
  }

  async function oid(args: string[], input?: Buffer): Promise<string> {
    const value = (await git(args, input)).trim();
    if (!SHA.test(value)) throw new Error(`Invalid object ID from Git ${args[0]}`);
    return value;
  }

  try {
    await git(["init", "--bare", "--template=", "--object-format=sha1"]);
    await git(["fetch", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", remote.url, `refs/heads/${m.baseRef}`], undefined, true);
    const base = await oid(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (base !== m.baseSha) throw new Error("Fetched base differs from approved base; review and approve again");
    const baseTree = await oid(["rev-parse", "--verify", "FETCH_HEAD^{tree}"]);
    await git(["read-tree", base]);
    await git(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], patch);
    const tree = await oid(["write-tree"]);
    if (tree !== m.treeSha || tree === baseTree) throw new Error("Patch does not produce the approved nonempty change to the tree");
    const sha = await oid(["commit-tree", tree, "-p", base, "-m", "OMP Board: publish approved revision"]);
    return await run({
      sha,
      async push(previous) {
        const ref = `refs/heads/${m.headRef}`;
        const output = await git(["push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--porcelain",
          `--force-with-lease=${ref}:${previous ?? ""}`, "--", remote.url, `${sha}:${ref}`], undefined, true);
        // Even with --force-with-lease, Git can report "up to date" after a concurrent push of the same SHA.
        const receipt = output.split("\n").map(line => line.split("\t")).filter(([, refs]) => refs === `${sha}:${ref}`);
        if (receipt.length !== 1 || !(previous === null ? ["*"] : [" ", "+"]).includes(receipt[0][0])) {
          throw new Error("Git did not confirm an exact leased ref update");
        }
      },
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
