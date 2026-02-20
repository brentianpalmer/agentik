import { describe, expect, it } from "bun:test";

const LOCKFILE_REGEX = /(bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|package-lock\.json)$/;

describe("lockfile guard", () => {
  it("ensures no committed lockfile changes", () => {
    const base = resolveBaseRef();
    const result = Bun.spawnSync(["bash", "-lc", `git diff --name-only ${base}...HEAD`]);
    const output = Buffer.from(result.stdout).toString("utf8");
    const changedLockfiles = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((line) => LOCKFILE_REGEX.test(line));

    expect(changedLockfiles).toEqual([]);
  });
});

function resolveBaseRef(): string {
  const remoteMain = Bun.spawnSync([
    "bash",
    "-lc",
    "git rev-parse --verify origin/main >/dev/null 2>&1",
  ]);

  if (remoteMain.exitCode === 0) {
    const mergeBase = Bun.spawnSync(["bash", "-lc", "git merge-base HEAD origin/main"]);
    if (mergeBase.exitCode === 0) {
      const sha = Buffer.from(mergeBase.stdout).toString("utf8").trim();
      if (sha.length > 0) {
        return sha;
      }
    }
  }

  const previousHead = Bun.spawnSync([
    "bash",
    "-lc",
    "git rev-parse --verify HEAD~1 >/dev/null 2>&1",
  ]);
  if (previousHead.exitCode === 0) {
    return "HEAD~1";
  }

  return "HEAD";
}
