import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initScaffold, loadRepoContext, loadSettings } from "../src/repo-scaffold";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0, dirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agentik-coding-agent-"));
  dirs.push(dir);
  return dir;
}

describe("initScaffold", () => {
  it("creates the expected scaffold files", async () => {
    const cwd = await makeTempDir();
    await initScaffold({ cwd });

    const agentik = await readFile(join(cwd, "AGENTIK.md"), "utf8");
    const projectState = await readFile(join(cwd, "PROJECT_STATE.md"), "utf8");
    const safety = await readFile(join(cwd, ".agentik/rules/00-safety.md"), "utf8");
    const style = await readFile(join(cwd, ".agentik/rules/10-style.md"), "utf8");
    const settings = await readFile(join(cwd, ".agentik/settings.json"), "utf8");

    expect(agentik).toContain("Repo Operating Principles");
    expect(projectState).toContain("Current goal");
    expect(safety).toContain("Never access secrets");
    expect(style).toContain("Prefer minimal diffs");
    expect(settings).toContain('"rulesGlob": ".agentik/rules/**/*.md"');
  });

  it("respects --force semantics by not overwriting existing files unless requested", async () => {
    const cwd = await makeTempDir();
    await initScaffold({ cwd });

    const agentikFile = join(cwd, "AGENTIK.md");
    await writeFile(agentikFile, "custom", "utf8");

    await initScaffold({ cwd });
    expect(await readFile(agentikFile, "utf8")).toBe("custom");

    await initScaffold({ cwd, force: true });
    expect(await readFile(agentikFile, "utf8")).toContain("Repo Operating Principles");
  });
});

describe("loadRepoContext", () => {
  it("loads context in deterministic order", async () => {
    const cwd = await makeTempDir();
    await initScaffold({ cwd });
    await writeFile(join(cwd, ".agentik/rules/20-extra.md"), "# extra", "utf8");

    const context = await loadRepoContext({ cwd });
    expect(context.messages.map((message) => message.source)).toEqual([
      "AGENTIK.md",
      "PROJECT_STATE.md",
      ".agentik/rules/00-safety.md",
      ".agentik/rules/10-style.md",
      ".agentik/rules/20-extra.md",
    ]);
  });

  it("respects glob patterns and ignores non-markdown and empty files", async () => {
    const cwd = await makeTempDir();
    await initScaffold({ cwd });

    await mkdir(join(cwd, ".agentik/rules/nested"), { recursive: true });
    await writeFile(join(cwd, ".agentik/rules/nested/30-nested.md"), "# nested", "utf8");
    await writeFile(join(cwd, ".agentik/rules/40-empty.md"), "", "utf8");
    await writeFile(join(cwd, ".agentik/rules/50-notes.txt"), "ignore", "utf8");

    const settings = await loadSettings(cwd);
    settings.context.rulesGlob = ".agentik/rules/*.md";

    const context = await loadRepoContext({ cwd, settings });
    expect(context.messages.map((message) => message.source)).toEqual([
      "AGENTIK.md",
      "PROJECT_STATE.md",
      ".agentik/rules/00-safety.md",
      ".agentik/rules/10-style.md",
    ]);
  });
});

describe("loadSettings", () => {
  it("includes the settings path in parse errors", async () => {
    const cwd = await makeTempDir();
    await initScaffold({ cwd });
    const settingsPath = join(cwd, ".agentik/settings.json");
    await writeFile(settingsPath, "{ invalid", "utf8");

    try {
      await loadSettings(cwd);
      throw new Error("Expected settings parsing to fail");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toContain(settingsPath);
    }
  });
});
