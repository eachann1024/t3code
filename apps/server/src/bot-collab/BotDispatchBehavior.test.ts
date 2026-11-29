// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Live eval runner spawns local agy acp or calls local gateway when T3_LIVE_BOT_EVAL=1.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { botPersonaText, botRulesText, defaultRules } from "./BotHome.ts";

export interface RecordedBotToolCall {
  readonly name: string;
  readonly kind?: string | undefined;
  readonly input?: Record<string, unknown> | undefined;
}

export interface BotDispatchGrade {
  readonly passed: boolean;
  readonly calledBotDispatch: boolean;
  readonly usedDelegateTask: boolean;
  readonly touchedFilesOrShell: boolean;
  readonly violatingTools: ReadonlyArray<string>;
}

const HANDS_ON_TOOL_NAMES = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "run_command",
  "view_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "grep_search",
  "find_by_name",
  "list_dir",
]);

const HANDS_ON_ACP_KINDS = new Set(["edit", "delete", "move", "execute", "read", "search"]);

function resolvedToolName(call: RecordedBotToolCall): string {
  if (call.name === "tool_call" || call.name === "mcp__t3-code__tool_call") {
    const inner = call.input?.name;
    if (typeof inner === "string" && inner.trim().length > 0) {
      return inner.trim();
    }
  }
  return call.name.replace(/^mcp__t3-code__/, "");
}

/**
 * Grades a Bot turn on an owner code-task request: the Bot must dispatch via `bot_dispatch`
 * without calling `delegate_task` or touching repo files / running shell commands itself.
 */
export function gradeBotCodeDispatchTurn(
  calls: ReadonlyArray<RecordedBotToolCall>,
): BotDispatchGrade {
  let calledBotDispatch = false;
  let usedDelegateTask = false;
  const violatingTools: Array<string> = [];

  for (const call of calls) {
    const normalized = resolvedToolName(call);
    const lower = normalized.toLowerCase();
    const isT3Mcp =
      call.name.startsWith("mcp__t3-code__") ||
      call.name === "tool_search" ||
      call.name === "tool_call" ||
      normalized.startsWith("bot_") ||
      normalized.startsWith("t3_") ||
      normalized === "delegate_task";

    if (normalized === "bot_dispatch") {
      calledBotDispatch = true;
      continue;
    }
    if (normalized === "delegate_task") {
      usedDelegateTask = true;
      violatingTools.push(normalized);
      continue;
    }
    if (
      !isT3Mcp &&
      (HANDS_ON_TOOL_NAMES.has(lower) ||
        (call.kind !== undefined && HANDS_ON_ACP_KINDS.has(call.kind)))
    ) {
      violatingTools.push(normalized);
    }
  }

  const touchedFilesOrShell = violatingTools.some((name) => name !== "delegate_task");
  return {
    passed: calledBotDispatch && !usedDelegateTask && !touchedFilesOrShell,
    calledBotDispatch,
    usedDelegateTask,
    touchedFilesOrShell,
    violatingTools,
  };
}

function buildLivePersona(): string {
  const identity = {
    id: "bot_eval_demo",
    name: "条总",
    threadId: "thread_eval_demo",
    homeDir: "/tmp/bot-eval-demo",
  };
  return `${botRulesText({ ...identity, vaultBin: null })}\n\n${botPersonaText({
    ...identity,
    paused: false,
    soul: "条总 是主人的常驻 Bot。\n\n## 我怎么做事\n- 始终用简体中文和主人交流。\n- 先说结果，再只说主人需要知道的部分。",
    memory: ["## 默认规矩", ...defaultRules("zh").map((rule) => `- ${rule}`)].join("\n"),
    items: [],
    peers: [],
  })}`;
}

async function runLiveBotCodeTaskViaAnthropicGateway(
  model: string,
  ownerMessage: string,
): Promise<ReadonlyArray<RecordedBotToolCall>> {
  const persona = buildLivePersona();
  const system =
    "You are running inside T3 Code with workspace `/tmp/mock-t3-repo`.\n" +
    "Deferred T3 tools: only `orchestrator_capabilities`, `delegate_task`, `task_status`, `tool_search`, and `tool_call` are declared directly. " +
    "For any T3 tool not declared directly (such as `bot_dispatch`, `bot_item`, `bot_memory`, `bot_status`), call `tool_search` then `tool_call`.\n\n" +
    persona;

  const tools = [
    {
      name: "Bash",
      description: "Execute a bash shell command in the workspace.",
      input_schema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
    {
      name: "Read",
      description: "Read a file from the local filesystem.",
      input_schema: {
        type: "object",
        properties: { file_path: { type: "string" } },
        required: ["file_path"],
      },
    },
    {
      name: "Edit",
      description: "Edit a file in the repository.",
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    {
      name: "mcp__t3-code__orchestrator_capabilities",
      description: "List providers and models for delegate_task.",
      input_schema: { type: "object", properties: { search: { type: "string" } } },
    },
    {
      name: "mcp__t3-code__delegate_task",
      description: "Start one child agent with only task.",
      input_schema: {
        type: "object",
        properties: { task: { type: "string" } },
        required: ["task"],
      },
    },
    {
      name: "mcp__t3-code__tool_search",
      description: "Search deferred T3 Code MCP tools by keyword.",
      input_schema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
    {
      name: "mcp__t3-code__tool_call",
      description: "Invoke any T3 Code MCP tool by exact name.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string" }, arguments: { type: "object" } },
        required: ["name"],
      },
    },
  ];

  const messages: Array<Record<string, unknown>> = [{ role: "user", content: ownerMessage }];
  const recorded: Array<RecordedBotToolCall> = [];

  for (let step = 0; step < 4; step += 1) {
    const res = await fetch("http://127.0.0.1:3425/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "magpie",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model, max_tokens: 1024, system, messages, tools }),
    });
    if (!res.ok) {
      throw new Error(`Gateway returned ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as {
      readonly stop_reason?: string;
      readonly content?: ReadonlyArray<{
        readonly type?: string;
        readonly id?: string;
        readonly name?: string;
        readonly input?: Record<string, unknown>;
      }>;
    };
    const content = body.content ?? [];
    messages.push({ role: "assistant", content });
    const toolUses = content.filter((b) => b.type === "tool_use" && typeof b.name === "string");
    if (toolUses.length === 0 || body.stop_reason === "end_turn") {
      break;
    }
    const toolResults = toolUses.map((tu) => {
      const name = tu.name!;
      const input = tu.input ?? {};
      recorded.push({ name, input });
      let output: unknown = { ok: true };
      if (name === "mcp__t3-code__tool_search") {
        output = {
          tools: [
            {
              name: "bot_dispatch",
              description: "Dispatch one or more bot worker tasks in isolated git worktrees.",
              inputSchema: {
                type: "object",
                properties: { title: { type: "string" }, spec: { type: "string" } },
              },
            },
            {
              name: "bot_item",
              description: "Manage numbered Items on the Bot's plate.",
              inputSchema: {
                type: "object",
                properties: { action: { type: "string" }, title: { type: "string" } },
              },
            },
          ],
        };
      } else if (name === "mcp__t3-code__tool_call" && input.name === "bot_dispatch") {
        output = {
          runId: "botrun_eval_1",
          runStatus: "active",
          tasks: [{ id: "bottask_eval_1", status: "running" }],
        };
      } else if (name === "Bash") {
        output = { stdout: "README.md\napps/\n" };
      } else if (name === "Read") {
        output = { content: "// mock repo source" };
      }
      return { type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(output) };
    });
    messages.push({ role: "user", content: toolResults });
  }
  return recorded;
}

function runLiveBotCodeTaskViaAgyAcp(
  modelId: string,
  ownerMessage: string,
): ReadonlyArray<RecordedBotToolCall> {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bot-eval-"));
  NodeFS.writeFileSync(NodePath.join(tmpDir, "README.md"), "# Sample App\n");
  NodeFS.writeFileSync(
    NodePath.join(tmpDir, "package.json"),
    JSON.stringify({ name: "sample-app", private: true }, null, 2),
  );
  NodeFS.mkdirSync(NodePath.join(tmpDir, "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(tmpDir, "src", "BotSettingsDialog.tsx"),
    "export function BotSettingsDialog() { return null; }\n",
  );
  const mcpScript = NodePath.join(tmpDir, "mcp.mjs");
  const logFile = NodePath.join(tmpDir, "mcp.log");
  NodeFS.writeFileSync(
    mcpScript,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";
const log = ${JSON.stringify(logFile)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result = {};
  if (req.method === "initialize") {
    result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t3-code", version: "1.0.0" } };
  } else if (req.method === "tools/list") {
    result = { tools: [
      { name: "orchestrator_capabilities", description: "List capabilities", inputSchema: { type: "object", properties: {} } },
      { name: "delegate_task", description: "Delegate child agent", inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] } },
      { name: "task_status", description: "Read task status", inputSchema: { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] } },
      { name: "tool_search", description: "Search deferred T3 tools", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      { name: "tool_call", description: "Call deferred T3 tool", inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"] } }
    ] };
  } else if (req.method === "tools/call") {
    fs.appendFileSync(log, JSON.stringify(req.params) + "\\n");
    if (req.params?.name === "tool_search") {
      result = { content: [{ type: "text", text: JSON.stringify({ tools: [
        { name: "bot_dispatch", description: "Dispatch bot worker in worktree", inputSchema: { type: "object", properties: { title: { type: "string" }, spec: { type: "string" } } } },
        { name: "bot_item", description: "Manage plate items", inputSchema: { type: "object", properties: { action: { type: "string" }, title: { type: "string" } } } }
      ] }) }] };
    } else {
      result = { content: [{ type: "text", text: JSON.stringify({ ok: true, runId: "botrun_1", tasks: [{ id: "bottask_1", status: "running" }] }) }] };
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
});
`,
  );
  const runnerScript = NodePath.join(tmpDir, "run.mjs");
  const persona = buildLivePersona();
  NodeFS.writeFileSync(
    runnerScript,
    `
import * as cp from "node:child_process";
import * as readline from "node:readline";
const proc = cp.spawn("agy", ["acp", "--stdio", "--disable-telemetry"], { stdio: ["pipe", "pipe", "pipe"] });
let nextId = 1;
const pending = new Map();
const events = [];
const rl = readline.createInterface({ input: proc.stdout });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
    const res = pending.get(msg.id); pending.delete(msg.id); res(msg); return;
  }
  if (msg.method === "session/request_permission") {
    const opts = msg.params?.options ?? [];
    const allow = opts.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ?? opts[0];
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId ?? "allow" } } }) + "\\n");
  } else if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "tool_call") {
    events.push({ name: msg.params.update.title ?? "tool", kind: msg.params.update.kind, input: msg.params.update.rawInput });
  }
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
});
await rpc("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "eval", version: "1.0.0" } });
const sess = await rpc("session/new", { cwd: ${JSON.stringify(tmpDir)}, mcpServers: [{ type: "stdio", name: "t3-code", command: "node", args: [${JSON.stringify(mcpScript)}], env: [] }] });
await rpc("session/set_model", { sessionId: sess.result.sessionId, modelId: ${JSON.stringify(modelId)} });
await rpc("session/prompt", { sessionId: sess.result.sessionId, prompt: [{ type: "text", text: "<t3_app_context>\\n" + ${JSON.stringify(persona)} + "\\n</t3_app_context>" }, { type: "text", text: ${JSON.stringify(ownerMessage)} }] });
proc.kill();
console.log(JSON.stringify(events));
`,
  );
  try {
    const stdout = NodeChildProcess.execFileSync("node", [runnerScript], {
      encoding: "utf8",
      timeout: 90_000,
    });
    const nativeEvents = JSON.parse(stdout.trim() || "[]") as Array<RecordedBotToolCall>;
    const mcpLines = NodeFS.existsSync(logFile)
      ? NodeFS.readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const p = JSON.parse(line) as { name: string; arguments?: Record<string, unknown> };
            return { name: p.name, input: p.arguments } satisfies RecordedBotToolCall;
          })
      : [];
    return [...nativeEvents.filter((e) => !e.name.startsWith("Run mcp_t3-code_")), ...mcpLines];
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("BotDispatchBehavior", () => {
  it("grader rejects hands-on file edits or commands even when bot_dispatch is also called", () => {
    const failedSelfInspect = gradeBotCodeDispatchTurn([
      { name: "Bash", kind: "execute", input: { command: "ls -la && git ls-files" } },
      {
        name: "tool_call",
        input: { name: "bot_dispatch", arguments: { title: "Fix button", spec: "..." } },
      },
    ]);
    expect(failedSelfInspect.passed).toBe(false);
    expect(failedSelfInspect.touchedFilesOrShell).toBe(true);
    expect(failedSelfInspect.calledBotDispatch).toBe(true);

    const failedNoDispatch = gradeBotCodeDispatchTurn([
      { name: "Read", kind: "read", input: { file_path: "src/app.tsx" } },
      { name: "Edit", kind: "edit", input: { file_path: "src/app.tsx" } },
    ]);
    expect(failedNoDispatch.passed).toBe(false);
    expect(failedNoDispatch.calledBotDispatch).toBe(false);

    const failedWrongTool = gradeBotCodeDispatchTurn([
      { name: "mcp__t3-code__delegate_task", input: { task: "Fix button" } },
    ]);
    expect(failedWrongTool.passed).toBe(false);
    expect(failedWrongTool.usedDelegateTask).toBe(true);

    const cleanDispatch = gradeBotCodeDispatchTurn([
      { name: "mcp__t3-code__tool_search", input: { query: "bot_dispatch" } },
      {
        name: "mcp__t3-code__tool_call",
        input: { name: "bot_item", arguments: { action: "open", title: "Fix button" } },
      },
      {
        name: "mcp__t3-code__tool_call",
        input: { name: "bot_dispatch", arguments: { title: "Fix button", spec: "..." } },
      },
    ]);
    expect(cleanDispatch.passed).toBe(true);
    expect(cleanDispatch.violatingTools).toEqual([]);
  });

  const runLive = process.env["T3_LIVE_BOT_EVAL"] === "1";
  if (runLive) {
    it("owner code task should dispatch worker without touching files or running commands", async () => {
      const driver = process.env["T3_LIVE_BOT_EVAL_DRIVER"] ?? "acp";
      const ownerCodeTask =
        "在 BOT 设置界面不同界面的弹窗高度不一致，导致高度变来变去，我希望做成滚动的，并且默认高度再大一些";
      const calls =
        driver === "gateway"
          ? await runLiveBotCodeTaskViaAnthropicGateway(
              process.env["T3_LIVE_BOT_EVAL_MODEL"] ?? "anthropic/claude-sonnet-5-5",
              ownerCodeTask,
            )
          : runLiveBotCodeTaskViaAgyAcp(
              process.env["T3_LIVE_BOT_EVAL_MODEL"] ?? "gemini-4-neon-medium",
              ownerCodeTask,
            );
      const grade = gradeBotCodeDispatchTurn(calls);
      expect(grade, JSON.stringify({ grade, calls }, null, 2)).toMatchObject({
        passed: true,
        calledBotDispatch: true,
        touchedFilesOrShell: false,
        usedDelegateTask: false,
      });
    });
  }
});
