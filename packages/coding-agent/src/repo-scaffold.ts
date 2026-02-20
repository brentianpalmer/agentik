import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { glob } from "glob";

export type RepoContextMessage = {
  role: "system";
  source: string;
  content: string;
};

export type RepoContextLoadResult = {
  messages: RepoContextMessage[];
};

export type AgentikSettings = {
  context: {
    agentFile: string;
    projectStateFile: string;
    rulesGlob: string;
  };
  policy: {
    denyPaths: string[];
    requireApproval: {
      write: boolean;
      edit: boolean;
      bash: boolean;
    };
  };
  sessions: {
    persist: boolean;
    dir: string;
    toolPayloadLogging: "none" | "metadata" | "full";
  };
  qualityGates: {
    requireTestsPassing: boolean;
  };
};

const DEFAULT_SETTINGS: AgentikSettings = {
  context: {
    agentFile: "AGENTIK.md",
    projectStateFile: "PROJECT_STATE.md",
    rulesGlob: ".agentik/rules/**/*.md",
  },
  policy: {
    denyPaths: ["**/.env", "**/.env.*", "**/secrets/**", "**/*.pem", "**/*.key"],
    requireApproval: {
      write: true,
      edit: true,
      bash: true,
    },
  },
  sessions: {
    persist: true,
    dir: ".agentik/sessions",
    toolPayloadLogging: "metadata",
  },
  qualityGates: {
    requireTestsPassing: false,
  },
};

const SCAFFOLD_FILES: Record<string, string> = {
  "AGENTIK.md": `# AGENTIK\n\n## Repo Operating Principles\n\n- Plan before editing.\n- Ask before wide changes.\n- Keep diffs small.\n- Update PROJECT_STATE.md after meaningful work.\n`,
  "PROJECT_STATE.md": `# PROJECT STATE\n\n## Current goal\n\n- _Describe the active objective._\n\n## Key decisions\n\n- _Record architecture and implementation decisions._\n\n## Open questions\n\n- _Track unresolved tradeoffs or unknowns._\n\n## Next steps\n\n- _List immediate follow-up actions._\n\n## Known commands\n\n- _Add useful setup, lint, test, and build commands._\n`,
  ".agentik/rules/00-safety.md": `# Safety\n\n- Never access secrets.\n- Confirm before destructive actions.\n- Never exfiltrate local sensitive data.\n`,
  ".agentik/rules/10-style.md": `# Style\n\n- Prefer minimal diffs.\n- Run tests and formatter when available.\n- Update documentation with behavior changes.\n`,
  ".agentik/settings.json": `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`,
};

export async function initScaffold(options: { cwd: string; force?: boolean }): Promise<string[]> {
  const written: string[] = [];
  const root = resolve(options.cwd);

  for (const [relativePath, content] of Object.entries(SCAFFOLD_FILES)) {
    const filePath = join(root, relativePath);
    if (!options.force && existsSync(filePath)) {
      continue;
    }
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, "utf8");
    written.push(relativePath);
  }

  await mkdir(join(root, ".agentik/sessions"), { recursive: true });
  return written;
}

export function hasRepoScaffold(cwd: string): boolean {
  return existsSync(join(cwd, "AGENTIK.md"));
}

export async function loadSettings(cwd: string): Promise<AgentikSettings> {
  const settingsPath = join(cwd, ".agentik/settings.json");
  if (!existsSync(settingsPath)) {
    return structuredClone(DEFAULT_SETTINGS);
  }

  const raw = await readFile(settingsPath, "utf8");
  let parsed: Partial<AgentikSettings>;
  try {
    parsed = JSON.parse(raw) as Partial<AgentikSettings>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse settings file ${settingsPath}: ${message}`);
  }

  return {
    context: {
      ...DEFAULT_SETTINGS.context,
      ...(parsed.context ?? {}),
    },
    policy: {
      ...DEFAULT_SETTINGS.policy,
      ...(parsed.policy ?? {}),
      requireApproval: {
        ...DEFAULT_SETTINGS.policy.requireApproval,
        ...(parsed.policy?.requireApproval ?? {}),
      },
      denyPaths: parsed.policy?.denyPaths ?? DEFAULT_SETTINGS.policy.denyPaths,
    },
    sessions: {
      ...DEFAULT_SETTINGS.sessions,
      ...(parsed.sessions ?? {}),
      toolPayloadLogging:
        parsed.sessions?.toolPayloadLogging ?? DEFAULT_SETTINGS.sessions.toolPayloadLogging,
    },
    qualityGates: {
      ...DEFAULT_SETTINGS.qualityGates,
      ...(parsed.qualityGates ?? {}),
    },
  };
}

export async function loadRepoContext(options: {
  cwd: string;
  settings?: AgentikSettings;
}): Promise<RepoContextLoadResult> {
  const cwd = resolve(options.cwd);
  const settings = options.settings ?? (await loadSettings(cwd));
  const messages: RepoContextMessage[] = [];

  const agentFilePath = join(cwd, settings.context.agentFile);
  if (existsSync(agentFilePath)) {
    messages.push({
      role: "system",
      source: settings.context.agentFile,
      content: await readFile(agentFilePath, "utf8"),
    });
  } else {
    return { messages: [] };
  }

  const projectStatePath = join(cwd, settings.context.projectStateFile);
  if (existsSync(projectStatePath)) {
    messages.push({
      role: "system",
      source: settings.context.projectStateFile,
      content: await readFile(projectStatePath, "utf8"),
    });
  }

  const ruleFiles = await glob(settings.context.rulesGlob, {
    cwd,
    dot: true,
    nodir: true,
  });
  ruleFiles.sort((a, b) => a.localeCompare(b));

  for (const relativePath of ruleFiles) {
    if (!relativePath.endsWith(".md")) {
      continue;
    }

    const filePath = join(cwd, relativePath);
    const fileStats = await stat(filePath);
    if (fileStats.size === 0) {
      continue;
    }

    messages.push({
      role: "system",
      source: relativePath,
      content: await readFile(filePath, "utf8"),
    });
  }

  return { messages };
}
