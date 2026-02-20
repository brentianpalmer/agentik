import { describe, expect, it } from "bun:test";
import type { AgentToolDefinition } from "@jaredpalmer/agentik";
import { isDeniedPath, withPolicyGuards } from "../src/policy";
import type { AgentikSettings } from "../src/repo-scaffold";

const settings: AgentikSettings = {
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
    persist: false,
    dir: ".agentik/sessions",
    toolPayloadLogging: "metadata",
  },
  qualityGates: {
    requireTestsPassing: false,
  },
};

describe("policy guards", () => {
  it("blocks deny-listed .env paths", () => {
    expect(isDeniedPath(".env", settings.policy.denyPaths)).toBe(true);
    expect(isDeniedPath("config/.env.local", settings.policy.denyPaths)).toBe(true);
    expect(isDeniedPath("src/index.ts", settings.policy.denyPaths)).toBe(false);
  });

  it("throws for invalid deny patterns", () => {
    expect(() => isDeniedPath("src/index.ts", ["["])).toThrow("Invalid policy.denyPaths pattern");
  });

  it("blocks approval-required tools in tui mode with guidance", async () => {
    const writeTool: AgentToolDefinition<{ path: string; content: string }, string> = {
      name: "write",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      } as never,
      execute: async () => ({ output: "ok" }),
    };

    const [guarded] = withPolicyGuards({
      tools: [writeTool],
      settings,
      uiMode: "tui",
    });

    expect(guarded.execute).toBeDefined();

    try {
      await Promise.resolve(
        guarded.execute?.({ path: "README.md", content: "x" }, { toolCallId: "1", messages: [] })
      );
      throw new Error("Expected guarded tool execution to throw");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "Run with --print or disable this approval in .agentik/settings.json"
      );
    }
  });

  it("blocks denyPaths for list/glob/find/grep tool inputs", async () => {
    const listTool: AgentToolDefinition<{ path: string }, string> = {
      name: "list",
      inputSchema: { type: "object", properties: { path: { type: "string" } } } as never,
      execute: async () => ({ output: "ok" }),
    };

    const globTool: AgentToolDefinition<{ pattern: string }, string> = {
      name: "glob",
      inputSchema: { type: "object", properties: { pattern: { type: "string" } } } as never,
      execute: async () => ({ output: "ok" }),
    };

    const [guardedList, guardedGlob] = withPolicyGuards({
      tools: [listTool, globTool],
      settings,
      uiMode: "print",
    });

    try {
      await Promise.resolve(
        guardedList.execute?.({ path: ".env" }, { toolCallId: "1", messages: [] })
      );
      throw new Error("Expected list tool to be denied");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "Access denied by policy"
      );
    }

    try {
      await Promise.resolve(
        guardedGlob.execute?.({ pattern: "**/*.pem" }, { toolCallId: "2", messages: [] })
      );
      throw new Error("Expected glob tool to be denied");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "Access denied by policy"
      );
    }
  });
});
