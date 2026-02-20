import { appendFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { minimatch } from "minimatch";
import type { AgentToolDefinition } from "@jaredpalmer/agentik";
import type { AgentikSettings } from "./repo-scaffold";

export type UiMode = "tui" | "print";

const MAX_LOG_STRING_LENGTH = 2000;
const MAX_LOG_OBJECT_KEYS = 40;
const MAX_LOG_ARRAY_LENGTH = 40;

const FILESYSTEM_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "update",
  "list",
  "glob",
  "find",
  "grep",
]);

const CONTENT_FIELDS = new Set(["content", "oldText", "newText", "patch", "output"]);

const TOOL_PATH_FIELDS: Record<string, string[]> = {
  read: ["path"],
  write: ["path"],
  edit: ["path"],
  update: ["path"],
  list: ["path"],
  glob: ["path", "pattern"],
  find: ["path", "pattern"],
  grep: ["path", "glob"],
};

export function normalizePathLike(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isDeniedPath(path: string, denyPatterns: string[]): boolean {
  const normalized = normalizePathLike(path);

  for (const pattern of denyPatterns) {
    validateDenyPattern(pattern);

    try {
      if (minimatch(normalized, pattern, { dot: true })) {
        return true;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid policy.denyPaths pattern '${pattern}': ${message}`);
    }
  }

  return false;
}

export type SessionLogger = {
  log: (event: unknown) => Promise<void>;
  path: string;
};

export async function createSessionLogger(options: {
  cwd: string;
  settings: AgentikSettings;
}): Promise<SessionLogger | undefined> {
  if (!options.settings.sessions.persist) {
    return undefined;
  }

  const sessionDir = resolve(options.cwd, options.settings.sessions.dir);
  await mkdir(sessionDir, { recursive: true });
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const path = resolve(sessionDir, `${timestamp}.jsonl`);

  return {
    path,
    log: async (event) => {
      const payload = sanitizeForLog(event, options.settings.sessions.toolPayloadLogging);
      await appendFile(path, `${JSON.stringify(payload)}\n`, "utf8");
    },
  };
}

export function withPolicyGuards(options: {
  tools: AgentToolDefinition[];
  settings: AgentikSettings;
  uiMode: UiMode;
  sessionLogger?: SessionLogger;
}): AgentToolDefinition[] {
  return options.tools.map((tool) => {
    if (!tool.execute) {
      return tool;
    }

    const wrapped: AgentToolDefinition = {
      ...tool,
      execute: async (input, runtimeOptions) => {
        const inputRecord = asRecord(input);

        await options.sessionLogger?.log({
          type: "tool_call_start",
          toolName: tool.name,
          input: summarizeToolInput(tool.name, inputRecord),
          timestamp: new Date().toISOString(),
        });

        for (const candidate of getPathCandidatesFromToolInput(tool.name, inputRecord)) {
          if (isDeniedPath(candidate, options.settings.policy.denyPaths)) {
            const message = `Access denied by policy for path/pattern: ${candidate}`;
            await options.sessionLogger?.log({
              type: "tool_call_end",
              toolName: tool.name,
              isError: true,
              error: message,
              timestamp: new Date().toISOString(),
            });
            throw new Error(message);
          }
        }

        if (requiresApproval(tool.name, options.settings)) {
          if (options.uiMode === "tui") {
            const message =
              `Tool '${tool.name}' requires approval, but approvals cannot be prompted in TUI mode. ` +
              `Run with --print or disable this approval in .agentik/settings.json ` +
              `(policy.requireApproval.${tool.name}=false).`;
            await options.sessionLogger?.log({
              type: "tool_call_end",
              toolName: tool.name,
              isError: true,
              error: message,
              timestamp: new Date().toISOString(),
            });
            throw new Error(message);
          }

          const approved = await askForApproval(tool.name, input);
          if (!approved) {
            const message = `Tool '${tool.name}' denied by user.`;
            await options.sessionLogger?.log({
              type: "tool_call_end",
              toolName: tool.name,
              isError: true,
              error: message,
              timestamp: new Date().toISOString(),
            });
            throw new Error(message);
          }
        }

        try {
          const result = tool.execute(input, runtimeOptions);
          if (isAsyncIterable(result)) {
            throw new Error(
              `Tool '${tool.name}' streaming output is not supported with policy guards.`
            );
          }

          const resolved = await result;
          await options.sessionLogger?.log({
            type: "tool_call_end",
            toolName: tool.name,
            isError: false,
            result: summarizeToolResult(tool.name, resolved),
            timestamp: new Date().toISOString(),
          });
          return resolved;
        } catch (error) {
          await options.sessionLogger?.log({
            type: "tool_call_end",
            toolName: tool.name,
            isError: true,
            error: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString(),
          });
          throw error;
        }
      },
    };

    return wrapped;
  });
}

function getPathCandidatesFromToolInput(
  toolName: string,
  input: Record<string, unknown>
): string[] {
  const fields = TOOL_PATH_FIELDS[toolName] ?? [];
  const values: string[] = [];

  for (const field of fields) {
    const value = input[field];
    if (typeof value === "string" && value.trim().length > 0) {
      values.push(value);
    }
  }

  return values;
}

function requiresApproval(toolName: string, settings: AgentikSettings): boolean {
  if (toolName === "write") {
    return settings.policy.requireApproval.write;
  }
  if (toolName === "edit") {
    return settings.policy.requireApproval.edit;
  }
  if (toolName === "bash") {
    return settings.policy.requireApproval.bash;
  }
  return false;
}

async function askForApproval(toolName: string, input: unknown): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      `Tool '${toolName}' requires approval, but no interactive TTY is available. ` +
        "Disable approval in .agentik/settings.json or run in an interactive terminal."
    );
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await rl.question(
      `Approve tool '${toolName}' with input ${JSON.stringify(input)}? [y/N]: `
    );
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in (value as Record<PropertyKey, unknown>)
  );
}

function summarizeToolInput(toolName: string, input: Record<string, unknown>): unknown {
  if (FILESYSTEM_TOOLS.has(toolName)) {
    return summarizeFilesystemPayload(input);
  }
  return truncateUnknown(input);
}

function summarizeToolResult(toolName: string, result: unknown): unknown {
  if (!FILESYSTEM_TOOLS.has(toolName)) {
    return truncateUnknown(result);
  }

  const record = asRecord(result);
  const output = record.output;
  const truncated = truncateUnknown(record);
  const summary = asRecord(truncated);
  return {
    ...summary,
    outputLength: typeof output === "string" ? output.length : undefined,
    output: undefined,
  };
}

function summarizeFilesystemPayload(input: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (CONTENT_FIELDS.has(key)) {
      if (typeof value === "string") {
        summary[`${key}Length`] = value.length;
      }
      continue;
    }

    summary[key] = truncateUnknown(value);
  }

  return summary;
}

function validateDenyPattern(pattern: string): void {
  const pairs: Array<[string, string]> = [
    ["[", "]"],
    ["{", "}"],
    ["(", ")"],
  ];

  for (const [open, close] of pairs) {
    if (countChar(pattern, open) !== countChar(pattern, close)) {
      throw new Error(
        `Invalid policy.denyPaths pattern '${pattern}': unbalanced '${open}${close}'`
      );
    }
  }
}

function countChar(value: string, char: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === char) {
      count += 1;
    }
  }
  return count;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return {};
}

function sanitizeForLog(
  event: unknown,
  level: AgentikSettings["sessions"]["toolPayloadLogging"]
): unknown {
  if (level === "full") {
    return truncateUnknown(event);
  }

  if (level === "none") {
    const record = asRecord(event);
    return {
      type: record.type,
      toolName: record.toolName,
      timestamp: record.timestamp,
      isError: record.isError,
      error: typeof record.error === "string" ? truncateString(record.error) : undefined,
    };
  }

  return truncateUnknown(event);
}

function truncateUnknown(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return truncateString(value);
  }

  if (typeof value !== "object" || value == null) {
    return value;
  }

  if (depth >= 5) {
    return "[truncated]";
  }

  if (Array.isArray(value)) {
    return value.slice(0, MAX_LOG_ARRAY_LENGTH).map((item) => truncateUnknown(item, depth + 1));
  }

  const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_LOG_OBJECT_KEYS);
  return Object.fromEntries(entries.map(([key, item]) => [key, truncateUnknown(item, depth + 1)]));
}

function truncateString(value: string): string {
  if (value.length <= MAX_LOG_STRING_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_LOG_STRING_LENGTH)}… [truncated ${value.length - MAX_LOG_STRING_LENGTH} chars]`;
}
