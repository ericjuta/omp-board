import { mkdirSync, rmdirSync } from "node:fs";
import { MANIFEST_LIMIT, PATCH_LIMIT, parsePolicy, prepare, readBounded } from "./approval.ts";
import { githubRevision } from "./git.ts";
import { checkToken, github } from "./github.ts";
import { publish } from "./publish.ts";

const usage = `Usage:
  node publisher/cli.ts prepare INTENT.json PATCH > APPROVAL.json
  node publisher/cli.ts publish POLICY.json APPROVER.pem APPROVAL.json PATCH SIGNATURE`;

async function main([command, ...args]: string[]): Promise<void> {
  if (command === "--help" && !args.length) {
    console.log(usage);
    return;
  }
  if (command === "prepare" && args.length === 2) {
    process.stdout.write(prepare(readBounded(args[0], MANIFEST_LIMIT), readBounded(args[1], PATCH_LIMIT)));
    return;
  }
  if (command !== "publish" || args.length !== 5) throw new Error(usage);

  const [policyPath, keyPath, approvalPath, patchPath, signaturePath] = args;
  const policy = parsePolicy(readBounded(policyPath, MANIFEST_LIMIT));
  const publicKey = readBounded(keyPath, 4096);
  const token = checkToken(process.env.OMP_PUBLISH_GITHUB_TOKEN);
  const lock = `${policyPath}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Publisher policy is locked; check for an in-flight or interrupted publish");
    throw error;
  }
  try {
    const result = await publish({
      policy,
      publicKey,
      manifest: readBounded(approvalPath, MANIFEST_LIMIT),
      patch: readBounded(patchPath, PATCH_LIMIT),
      signature: readBounded(signaturePath, 64),
    }, {
      connect: repository => github(repository, token),
      withRevision: githubRevision(token),
      now: Date.now,
    });
    console.log(JSON.stringify(result));
  } finally {
    rmdirSync(lock);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  // Print only the top-level diagnostic (and one sanitized internal cause), without stacks or child responses.
  const info = (error instanceof Error && error.cause instanceof Error) ? ` (${error.cause.message})` : "";
  console.error("Publisher:", JSON.stringify((error instanceof Error ? error.message : "unexpected error") + info));
  process.exitCode = 1;
}
