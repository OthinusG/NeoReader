import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type WorkerEvent = Record<string, unknown> & { type: string };
type TraceEntry = Record<string, unknown>;

type StartRequest = {
  executable: string;
  cwd: string;
  mcpConfig: string | null;
  sessionId: string | null;
  prompt: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  handshakeTimeoutMs: number;
};

const FAKE_ACP_SCRIPT = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const mode = process.env.FAKE_ACP_MODE || "text";
const tracePath = process.env.FAKE_ACP_TRACE || "";
const trace = (entry) => { if (tracePath) fs.appendFileSync(tracePath, JSON.stringify(entry) + "\n"); };
const send = (message) => { process.stdout.write(JSON.stringify(message) + "\n"); };
process.stderr.write("FAKE_STDERR_SECRET\n");
trace({ event: "start", argv: process.argv.slice(2) });
let sessionId = "sess-1";
let pendingPrompt = null;
let cancelPending = false;
const expected = new Set();
const sendUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const sendClientRequest = (id, method, params) => {
  expected.add(id);
  send({ jsonrpc: "2.0", id, method, params });
};
const finishPrompt = () => {
  if (pendingPrompt === null) return;
  if (mode === "permissions") {
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "completed" });
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "完成" } });
  } else if (mode === "deny") {
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "拒绝" } });
  }
  const id = pendingPrompt;
  pendingPrompt = null;
  expected.clear();
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
};
const handlePrompt = (message) => {
  trace({ event: "request", id: message.id, method: message.method, params: message.params });
  if (mode === "crash") { process.exit(3); }
  if (mode === "cancel") {
    pendingPrompt = message.id;
    cancelPending = true;
    return;
  }
  if (mode === "refusal" || mode === "cancelled" || mode === "max_tokens") {
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: mode } });
    return;
  }
  pendingPrompt = message.id;
  if (mode === "workspace") {
    sendClientRequest("read", "fs/read_text_file", {sessionId, path: process.cwd() + "/notes.txt", line: 2, limit: 1});
    sendClientRequest("write", "fs/write_text_file", {sessionId, path: process.cwd() + "/notes.txt", content: "edit"});
    return;
  }
  if (mode === "permissions") {
    sendClientRequest("perm-1", "session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc-1",
        title: "Allow MCP tool neoread-pdf/search_document?",
        kind: "other",
        status: "pending",
        rawInput: { toolName: "mcp__neoread-pdf__search_document", arguments: { query: "cobalt" } },
      },
      options: [
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      ],
    });
    sendClientRequest("perm-2", "session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc-2",
        title: "mcp__neoread-pdf__search_document",
        kind: "execute",
        status: "pending",
        rawInput: { toolName: "mcp__neoread-pdf__delete_document" },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    sendClientRequest("foreign", "session/request_permission", {
      sessionId: "other",
      toolCall: {
        toolCallId: "other",
        title: "Search",
        rawInput: { toolName: "mcp__neoread-pdf__search_document" },
      },
      options: [{ optionId: "once", name: "Allow", kind: "allow_once" }],
    });
    sendClientRequest("perm-3", "session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc-3",
        title: "Allow MCP tool neoread-pdf/get_annotations?",
        kind: "other",
        status: "pending",
        rawInput: { toolName: "mcp__neoread-pdf__get_annotations" },
      },
      options: [{ optionId: "reject_once", name: "Reject", kind: "reject_once" }],
    });
    return;
  }
  if (mode === "deny") {
    sendClientRequest("fs-1", "fs/read_text_file", { sessionId, path: "/etc/passwd" });
    sendClientRequest("fs-2", "fs/write_text_file", { sessionId, path: "/tmp/out", content: "x" });
    sendClientRequest("term-1", "terminal/create", { sessionId, command: "sh", args: ["-c", "id"] });
    sendClientRequest("el-1", "elicitation/create", {
      sessionId,
      mode: "url",
      elicitationId: "el-1",
      url: "https://example.com/ask",
      message: "Open",
    });
    return;
  }
  sendUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } });
  sendUpdate({ sessionUpdate: "tool_call", toolCallId: "other-1", title: "Run shell", kind: "execute", status: "pending" });
  sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "other-1", status: "completed" });
  sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "答" } });
  sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "案" } });
  finishPrompt();
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === undefined && message.id !== undefined) {
    trace({ event: "response", id: message.id, result: message.result, error: message.error });
    expected.delete(message.id);
    if (expected.size === 0 && pendingPrompt !== null) finishPrompt();
    return;
  }
  if (message.method === "initialize") {
    trace({ event: "request", id: message.id, method: message.method, params: message.params });
    if (mode === "hang-handshake") return;
    if (mode === "auth") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Please login" } });
      return;
    }
    if (mode === "secret-error") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "failure " + (process.env.NEOREAD_MCP_TOKEN || "") } });
      return;
    }
    if (mode === "protocol-mismatch") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 2, agentCapabilities: { loadSession: true } } });
      return;
    }
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: mode !== "no-load" } } });
    return;
  }
  if (message.method === "session/new") {
    trace({ event: "request", id: message.id, method: message.method, params: message.params });
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: mode === "empty-session" ? "" : sessionId } });
    return;
  }
  if (message.method === "session/load") {
    sessionId = message.params.sessionId;
    trace({ event: "request", id: message.id, method: message.method, params: message.params });
    if (mode === "load-error") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "session not found" } });
    } else {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
    return;
  }
  if (message.method === "session/close") {
    trace({ event: "request", id: message.id, method: message.method, params: message.params });
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  if (message.method === "session/cancel") {
    trace({ event: "notification", method: message.method, params: message.params });
    if (cancelPending && pendingPrompt !== null) {
      cancelPending = false;
      const id = pendingPrompt;
      pendingPrompt = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (message.method === "session/prompt") { handlePrompt(message); return; }
  if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
rl.on("close", () => process.exit(0));
`;

let tempRoot = "";
let workerScript = "";
let fakeACP = "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
}

function startRequest(
  executable: string,
  cwd: string,
  extra: Partial<StartRequest> = {},
): StartRequest {
  return {
    executable,
    cwd,
    mcpConfig: null,
    sessionId: null,
    prompt: [{ type: "text", text: "你好" }],
    handshakeTimeoutMs: 3000,
    ...extra,
  };
}

function makeCwd(): string {
  return mkdtempSync(join(tempRoot, "cwd-"));
}

function readTrace(path: string): TraceEntry[] {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) throw new Error("invalid trace line");
      return parsed;
    });
}

type WorkerSession = {
  child: ChildProcessWithoutNullStreams;
  events: WorkerEvent[];
  exit: Promise<number | null>;
  stdout: () => string;
  stderr: () => string;
  waitFor: (type: string, timeoutMs?: number) => Promise<WorkerEvent>;
};

const activeChildren = new Set<ChildProcessWithoutNullStreams>();

function spawnWorker(mode: string, trace: string): WorkerSession {
  const child = spawn(process.execPath, [workerScript], {
    cwd: tempRoot,
    env: {
      ...process.env,
      FAKE_ACP_MODE: mode,
      FAKE_ACP_TRACE: trace,
      NEOREAD_MCP_TOKEN: "mcp-secret",
      NEOREAD_MCP_URL: "http://127.0.0.1:17840",
      NEOREAD_MCP_DOCUMENT_ID: "doc",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  activeChildren.add(child);
  const events: WorkerEvent[] = [];
  const listeners = new Set<() => void>();
  let out = "";
  let err = "";
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed) && typeof parsed.type === "string") {
          if (parsed.type === "workspace" && parsed.name === "workspace_read") {
            child.stdin.write(JSON.stringify({ type: "workspace", id: parsed.id, ok: true, content: "first\nsecond" }) + "\n");
          }
          events.push(parsed as WorkerEvent);
        }
      } catch {
        // Ignore non-JSON stdout while asserting in tests.
      }
    }
    for (const listener of listeners) listener();
  });
  child.stderr.on("data", (chunk: string) => {
    err += chunk;
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once("close", (code) => {
      activeChildren.delete(child);
      resolve(code);
    });
  });
  return {
    child,
    events,
    exit,
    stdout: () => out,
    stderr: () => err,
    waitFor: (type, timeoutMs = 4000) =>
      new Promise<WorkerEvent>((resolve, reject) => {
        const check = () => {
          const event = events.find((item) => item.type === type);
          if (event) {
            cleanup();
            resolve(event);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`timed out waiting for ${type}`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          listeners.delete(check);
        };
        listeners.add(check);
        check();
      }),
  };
}

async function runWorker(
  raw: string,
  mode: string,
  trace: string,
  timeoutMs = 6000,
): Promise<{
  events: WorkerEvent[];
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  const session = spawnWorker(mode, trace);
  session.child.stdin.write(`${raw}\n`);
  const timer = setTimeout(() => {
    session.child.kill("SIGKILL");
  }, timeoutMs);
  const code = await session.exit;
  clearTimeout(timer);
  return {
    events: session.events,
    code,
    stdout: session.stdout(),
    stderr: session.stderr(),
  };
}

function lastEvent(events: WorkerEvent[]): WorkerEvent {
  const event = events.at(-1);
  if (!event) throw new Error("worker emitted no events");
  return event;
}

function requestMethods(trace: TraceEntry[]): string[] {
  return trace
    .filter((entry) => entry.event === "request")
    .map((entry) => String(entry.method));
}

function traceRequest(
  trace: TraceEntry[],
  method: string,
): TraceEntry {
  const entry = trace.find(
    (item) => item.event === "request" && item.method === method,
  );
  if (!entry) throw new Error(`missing trace request ${method}`);
  return entry;
}

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "neoread-qoder-acp-test-"));
  workerScript = join(tempRoot, "qoder-acp.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./qoder-acp.ts", import.meta.url))],
    outfile: workerScript,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  fakeACP = join(tempRoot, "fake-acp.mjs");
  writeFileSync(fakeACP, FAKE_ACP_SCRIPT);
  chmodSync(fakeACP, 0o700);
});

afterAll(() => {
  for (const child of activeChildren) child.kill("SIGKILL");
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("qoder-acp worker", () => {
  it("loads a session with per-session MCP config and streams ACP updates", async () => {
    const cwd = makeCwd();
    const mcpConfig = join(cwd, "mcp.json");
    writeFileSync(mcpConfig, "{}", { mode: 0o600 });
    const trace = join(tempRoot, "load-trace.jsonl");
    const request = startRequest(fakeACP, cwd, {
      mcpConfig,
      sessionId: "existing-1",
      prompt: [
        { type: "text", text: "你好" },
        {
          type: "image",
          data: Buffer.from([1, 2, 3]).toString("base64"),
          mimeType: "image/png",
        },
      ],
    });
    const result = await runWorker(JSON.stringify(request), "text", trace);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("FAKE_STDERR_SECRET");
    expect(result.stdout).not.toContain("mcp-secret");
    expect(result.stderr).not.toContain("FAKE_STDERR_SECRET");

    const ready = result.events.find((event) => event.type === "ready");
    expect(ready).toMatchObject({
      sessionId: "existing-1",
      loaded: true,
    });
    const reasoning = result.events
      .filter((event) => event.type === "reasoning")
      .map((event) => event.delta)
      .join("");
    const text = result.events
      .filter((event) => event.type === "text")
      .map((event) => event.delta)
      .join("");
    expect(reasoning).toBe("思考");
    expect(text).toBe("答案");

    const tools = result.events.filter((event) => event.type === "tool");
    expect(tools).toEqual([
      expect.objectContaining({
        id: "other-1",
        name: "tool",
        title: "Qoder CLI 工具",
        kind: "execute",
        status: "pending",
      }),
      expect.objectContaining({
        id: "other-1",
        name: "tool",
        title: "Qoder CLI 工具",
        kind: "execute",
        status: "completed",
      }),
    ]);
    expect(lastEvent(result.events)).toMatchObject({
      type: "complete",
      stopReason: "end_turn",
      sessionId: "existing-1",
    });

    const entries = readTrace(trace);
    expect(entries[0]).toEqual({
      event: "start",
      argv: ["--acp", "--mcp-config", mcpConfig, "--strict-mcp-config"],
    });
    const initialize = traceRequest(entries, "initialize");
    expect(initialize.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "neoread" },
    });
    expect(traceRequest(entries, "session/load").params).toEqual({
      sessionId: "existing-1",
      cwd,
      mcpServers: [],
    });
    expect(traceRequest(entries, "session/prompt").params).toEqual({
      sessionId: "existing-1",
      prompt: [
        { type: "text", text: "你好" },
        { type: "image", data: "AQID", mimeType: "image/png" },
      ],
    });
    expect(traceRequest(entries, "session/close").params).toEqual({
      sessionId: "existing-1",
    });
  });

  it("creates a new session without MCP flags when no session exists", async () => {
    const cwd = makeCwd();
    const trace = join(tempRoot, "new-trace.jsonl");
    const result = await runWorker(
      JSON.stringify(startRequest(fakeACP, cwd)),
      "text",
      trace,
    );
    expect(result.code).toBe(0);
    expect(result.events.find((event) => event.type === "ready")).toMatchObject({
      sessionId: "sess-1",
      loaded: false,
    });
    const entries = readTrace(trace);
    expect(entries[0]).toEqual({ event: "start", argv: ["--acp"] });
    expect(traceRequest(entries, "session/new").params).toEqual({
      cwd,
      mcpServers: [],
    });
    expect(requestMethods(entries)).not.toContain("session/load");
  });

  it("maps load failures and unsupported load to load_failed", async () => {
    const cwd = makeCwd();
    const failedTrace = join(tempRoot, "load-error.jsonl");
    const failed = await runWorker(
      JSON.stringify(
        startRequest(fakeACP, cwd, { sessionId: "missing-session" }),
      ),
      "load-error",
      failedTrace,
    );
    expect(failed.code).toBe(1);
    expect(lastEvent(failed.events)).toMatchObject({
      type: "error",
      code: "load_failed",
    });
    expect(String(lastEvent(failed.events).message)).toContain("无法恢复 Qoder 会话");
    expect(requestMethods(readTrace(failedTrace))).not.toContain("session/prompt");

    const unsupportedTrace = join(tempRoot, "no-load.jsonl");
    const unsupported = await runWorker(
      JSON.stringify(
        startRequest(fakeACP, cwd, { sessionId: "missing-session" }),
      ),
      "no-load",
      unsupportedTrace,
    );
    expect(unsupported.code).toBe(1);
    expect(lastEvent(unsupported.events)).toMatchObject({
      type: "error",
      code: "load_failed",
    });
    expect(String(lastEvent(unsupported.events).message)).toContain(
      "不支持恢复历史会话",
    );
    expect(requestMethods(readTrace(unsupportedTrace))).not.toContain(
      "session/load",
    );
  });

  it("routes scoped reads to the host and denies read-only writes", async () => {
    const trace = join(tempRoot, "workspace.jsonl");
    const result = await runWorker(
      JSON.stringify({ ...startRequest(fakeACP, makeCwd()), workPermission: "read-only" }),
      "workspace",
      trace,
    );
    expect(result.code).toBe(0);
    const entries = readTrace(trace);
    expect(entries.find((e) => e.id === "read")?.result).toEqual({ content: "second" });
    expect(entries.find((e) => e.id === "write")?.error).toMatchObject({ code: -32601 });
  });

  it("allows only READ_ONLY PDF MCP permissions with allow_once", async () => {
    const cwd = makeCwd();
    const trace = join(tempRoot, "permissions-trace.jsonl");
    const result = await runWorker(
      JSON.stringify(startRequest(fakeACP, cwd)),
      "permissions",
      trace,
    );
    expect(result.code).toBe(0);
    const entries = readTrace(trace);
    const responses = new Map(
      entries
        .filter((entry) => entry.event === "response")
        .map((entry) => [String(entry.id), entry]),
    );
    expect(responses.get("perm-1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(responses.get("perm-2")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(responses.get("foreign")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(responses.get("perm-3")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });

    const tools = result.events.filter((event) => event.type === "tool");
    expect(tools).toEqual([
      expect.objectContaining({
        id: "tc-1",
        name: "search_document",
        title: "搜索文档",
        target: "neoread-pdf.search_document",
        kind: "search",
        status: "completed",
      }),
      expect.objectContaining({
        id: "tc-2",
        name: "mcp__neoread-pdf__delete_document",
        title: "Qoder CLI 工具",
        target: "mcp__neoread-pdf__delete_document",
        kind: "execute",
        status: "completed",
      }),
    ]);
    expect(
      result.events
        .filter((event) => event.type === "text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("完成");
    expect(lastEvent(result.events)).toMatchObject({
      type: "complete",
      stopReason: "end_turn",
    });
  });

  it("denies filesystem, terminal, and elicitation requests", async () => {
    const cwd = makeCwd();
    const trace = join(tempRoot, "deny-trace.jsonl");
    const result = await runWorker(
      JSON.stringify(startRequest(fakeACP, cwd)),
      "deny",
      trace,
    );
    expect(result.code).toBe(0);
    const responses = readTrace(trace).filter(
      (entry) => entry.event === "response",
    );
    expect(responses.map((entry) => entry.id)).toEqual([
      "fs-1",
      "fs-2",
      "term-1",
      "el-1",
    ]);
    for (const response of responses) {
      expect(response.result).toBeUndefined();
      expect(response.error).toMatchObject({ code: -32601 });
      expect(String((response.error as Record<string, unknown>).message)).toContain(
        "未授权",
      );
    }
    expect(lastEvent(result.events)).toMatchObject({
      type: "complete",
      stopReason: "end_turn",
    });
  });

  it("classifies stop reasons, protocol failures, and redacts secrets", async () => {
    const cwd = makeCwd();
    const cases: Array<{
      mode: string;
      code: string;
      message?: string;
      extra?: Partial<StartRequest>;
    }> = [
      { mode: "auth", code: "auth_required", message: "qodercn login" },
      {
        mode: "secret-error",
        code: "agent_error",
        message: "[redacted]",
      },
      {
        mode: "protocol-mismatch",
        code: "protocol_error",
        message: "协议版本",
      },
      {
        mode: "empty-session",
        code: "protocol_error",
        message: "会话编号",
      },
      { mode: "refusal", code: "refused" },
      { mode: "cancelled", code: "cancelled" },
      { mode: "max_tokens", code: "incomplete" },
      { mode: "crash", code: "crashed" },
      {
        mode: "hang-handshake",
        code: "handshake_timeout",
        extra: { handshakeTimeoutMs: 100 },
      },
    ];
    for (const testCase of cases) {
      const trace = join(tempRoot, `error-${testCase.mode}.jsonl`);
      const result = await runWorker(
        JSON.stringify(
          startRequest(fakeACP, cwd, testCase.extra ?? {}),
        ),
        testCase.mode,
        trace,
      );
      expect(result.code).toBe(1);
      const event = lastEvent(result.events);
      expect(event).toMatchObject({
        type: "error",
        code: testCase.code,
      });
      if (testCase.message) {
        expect(String(event.message)).toContain(testCase.message);
      }
      expect(result.stdout).not.toContain("mcp-secret");
    }
  });

  it("reports missing and non-executable binaries separately", async () => {
    if (process.platform === "win32") return;
    const cwd = makeCwd();
    const missing = join(tempRoot, "missing-qodercn");
    const missingResult = await runWorker(
      JSON.stringify(startRequest(missing, cwd)),
      "text",
      join(tempRoot, "missing-trace.jsonl"),
    );
    expect(missingResult.code).toBe(1);
    expect(lastEvent(missingResult.events)).toMatchObject({
      type: "error",
      code: "not_installed",
      message: "未找到 Qoder CN CLI 可执行文件，请检查安装路径",
    });

    const blocked = join(tempRoot, "blocked-qodercn");
    writeFileSync(blocked, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    chmodSync(blocked, 0o600);
    const blockedResult = await runWorker(
      JSON.stringify(startRequest(blocked, cwd)),
      "text",
      join(tempRoot, "blocked-trace.jsonl"),
    );
    expect(blockedResult.code).toBe(1);
    expect(lastEvent(blockedResult.events)).toMatchObject({
      type: "error",
      code: "spawn_failed",
    });
  });

  it("cancels an active prompt through the control line", async () => {
    const cwd = makeCwd();
    const trace = join(tempRoot, "cancel-trace.jsonl");
    const session = spawnWorker("cancel", trace);
    session.child.stdin.write(
      `${JSON.stringify(startRequest(fakeACP, cwd))}\n`,
    );
    await session.waitFor("ready");
    session.child.stdin.write('{"type":"cancel"}\n');
    const timer = setTimeout(() => session.child.kill("SIGKILL"), 5000);
    const code = await session.exit;
    clearTimeout(timer);
    expect(code).toBe(1);
    expect(lastEvent(session.events)).toMatchObject({
      type: "error",
      code: "cancelled",
    });
    const entries = readTrace(trace);
    expect(
      entries.find((entry) => entry.event === "notification"),
    ).toMatchObject({
      method: "session/cancel",
      params: { sessionId: "sess-1" },
    });
  });

  it("rejects invalid start requests before spawning Qoder", async () => {
    const cwd = makeCwd();
    const badCases: Array<{ raw: string; trace: string }> = [
      { raw: "not json", trace: join(tempRoot, "invalid-json.jsonl") },
      {
        raw: JSON.stringify(startRequest("relative/qodercn", cwd)),
        trace: join(tempRoot, "invalid-exe.jsonl"),
      },
      {
        raw: JSON.stringify(
          startRequest(fakeACP, cwd, {
            prompt: [{ type: "image", data: "AAAA", mimeType: "image/svg+xml" }],
          }),
        ),
        trace: join(tempRoot, "invalid-image.jsonl"),
      },
      {
        raw: JSON.stringify(startRequest(fakeACP, cwd, { prompt: [] })),
        trace: join(tempRoot, "invalid-prompt.jsonl"),
      },
    ];
    for (const testCase of badCases) {
      const result = await runWorker(testCase.raw, "text", testCase.trace);
      expect(result.code).toBe(1);
      expect(lastEvent(result.events)).toMatchObject({
        type: "error",
        code: "invalid_request",
        message: "无效的启动请求",
      });
      expect(readTrace(testCase.trace)).toEqual([]);
    }
  });
});
