import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type ContentBlock,
  type PermissionOption,
  type RequestPermissionRequest,
  type SessionNotification,
  type ToolCall,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";

type PromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

type StartRequest = {
  workPermission: string;
  terminal: boolean;
  executable: string;
  cwd: string;
  mcpConfig: string | null;
  sessionId: string | null;
  prompt: PromptBlock[];
  handshakeTimeoutMs: number;
};

type WorkerEvent =
  | { type: "terminal"; id: string; name: string; terminalId?: string; command?: string; args?: string[]; limit?: number }
  | { type: "workspace"; id: string; name: string; path: string; content?: string }
  | { type: "ready"; sessionId: string; loaded: boolean }
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | {
      type: "tool";
      id: string;
      name: string;
      title: string;
      target: string;
      kind: string;
      status: string;
    }
  | { type: "complete"; stopReason: string; sessionId: string }
  | { type: "error"; code: string; message: string };

type StoredTool = {
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawToolName?: string;
};

const READ_ONLY_TOOLS: Record<string, { label: string; kind: string }> = {
  get_current_document: { label: "读取当前文档", kind: "read" },
  get_document_outline: { label: "读取文档目录", kind: "read" },
  search_document: { label: "搜索文档", kind: "search" },
  read_document_pages: { label: "读取文档原文", kind: "read" },
  get_page_image: { label: "查看页面图像", kind: "read" },
  get_current_selection: { label: "读取当前选区", kind: "read" },
  get_annotations: { label: "读取文档批注", kind: "read" },
};
const TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
const TOOL_STATUSES = new Set([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function redact(message: string): string {
  let out = message;
  for (const secret of [
    process.env.NEOREAD_MCP_TOKEN,
    process.env.NEOREAD_MCP_URL,
    process.env.NEOREAD_MCP_DOCUMENT_ID,
  ]) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  out = out.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return out.length > 240 ? `${out.slice(0, 237)}...` : out;
}

function writeEvent(event: WorkerEvent): void {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function parseStart(raw: unknown): StartRequest {
  const data = record(raw);
  if (!data) throw new RequestError(-32602, "invalid request");
  const executable = data.executable;
  const cwd = data.cwd;
  const mcpConfig =
    data.mcpConfig === undefined || data.mcpConfig === null
      ? null
      : data.mcpConfig;
  const sessionId =
    data.sessionId === undefined || data.sessionId === null
      ? null
      : data.sessionId;
  const handshakeTimeoutMs =
    typeof data.handshakeTimeoutMs === "number" &&
    Number.isFinite(data.handshakeTimeoutMs) &&
    data.handshakeTimeoutMs >= 100 &&
    data.handshakeTimeoutMs <= 120_000
      ? Math.floor(data.handshakeTimeoutMs)
      : 30_000;
  if (
    typeof executable !== "string" ||
    !executable ||
    executable.length > 4096 ||
    /[\u0000\r\n]/.test(executable) ||
    !isAbsolute(executable)
  )
    throw new RequestError(-32602, "invalid executable");
  if (
    typeof cwd !== "string" ||
    !cwd ||
    cwd.length > 4096 ||
    /[\u0000\r\n]/.test(cwd) ||
    !isAbsolute(cwd)
  )
    throw new RequestError(-32602, "invalid cwd");
  if (
    mcpConfig !== null &&
    (typeof mcpConfig !== "string" ||
      !mcpConfig ||
      mcpConfig.length > 4096 ||
      /[\u0000\r\n]/.test(mcpConfig) ||
      !isAbsolute(mcpConfig))
  )
    throw new RequestError(-32602, "invalid mcpConfig");
  if (
    sessionId !== null &&
    (typeof sessionId !== "string" ||
      !sessionId ||
      sessionId.length > 1024 ||
      /[\u0000\r\n]/.test(sessionId))
  )
    throw new RequestError(-32602, "invalid sessionId");
  if (!Array.isArray(data.prompt) || data.prompt.length === 0 || data.prompt.length > 64)
    throw new RequestError(-32602, "invalid prompt");
  let size = 0;
  const prompt: PromptBlock[] = [];
  for (const item of data.prompt) {
    const block = record(item);
    if (!block) throw new RequestError(-32602, "invalid prompt block");
    if (block.type === "text" && typeof block.text === "string") {
      size += block.text.length;
      prompt.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string" &&
      /^image\/(?:png|jpeg|webp|gif)$/.test(block.mimeType) &&
      /^[A-Za-z0-9+/=\s]+$/.test(block.data)
    ) {
      size += block.data.length;
      prompt.push({
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
      });
    } else {
      throw new RequestError(-32602, "invalid prompt block");
    }
    if (size > 24 * 1024 * 1024)
      throw new RequestError(-32602, "prompt too large");
  }
  return {
    terminal: data.terminal === true,
    workPermission: typeof data.workPermission === "string" ? data.workPermission : "",
    executable,
    cwd,
    mcpConfig,
    sessionId,
    prompt,
    handshakeTimeoutMs,
  };
}

function quoteCmdArg(value: string): string {
  if (/["%\r\n\u0000]/.test(value)) {
    throw new RequestError(-32602, "unsupported command argument");
  }
  return `"${value}"`;
}

function isBatchFile(executable: string): boolean {
  return (
    process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)
  );
}

function spawnAgent(
  executable: string,
  args: string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  const stdio: ["pipe", "pipe", "pipe"] = ["pipe", "pipe", "pipe"];
  const options = {
    cwd,
    env: process.env,
    stdio,
    windowsHide: true,
  };
  if (isBatchFile(executable)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const line = `"${[executable, ...args].map(quoteCmdArg).join(" ")}"`;
    return spawn(comspec, ["/d", "/s", "/c", line], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(executable, args, { ...options, shell: false });
}

function acpStream(child: ChildProcessWithoutNullStreams) {
  let closed = false;
  const input = new WritableStream<Uint8Array>({
    write(chunk) {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        if (child.stdin.destroyed || child.stdin.writableEnded) {
          resolve();
          return;
        }
        child.stdin.write(chunk, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    close() {
      if (!closed && !child.stdin.destroyed) child.stdin.end();
    },
    abort() {
      closed = true;
      child.stdin.destroy();
    },
  });
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout.on("data", (chunk: Buffer) => {
        if (!closed) {
          try {
            controller.enqueue(new Uint8Array(chunk));
          } catch {
            closed = true;
          }
        }
      });
      child.stdout.on("end", () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      });
      child.stdout.on("error", () => {
        if (!closed) {
          closed = true;
          try {
            controller.error(new Error("stdout error"));
          } catch {
            // already closed
          }
        }
      });
    },
    cancel() {
      closed = true;
    },
  });
  return ndJsonStream(input, output);
}

function normalizeToolName(value: string): string {
  return value.trim().toLowerCase().replace(/-/g, "_");
}

function matchesReadOnlyTool(
  value: string | null | undefined,
): { tool: string; label: string; kind: string } | null {
  if (!value) return null;
  const normalized = normalizeToolName(value);
  if (normalized.length > 200) return null;
  for (const [tool, info] of Object.entries(READ_ONLY_TOOLS)) {
    const escaped = tool.replace(/_/g, "[_-]");
    const pattern = new RegExp(
      `(?:^|[^a-z0-9])neoread[_-]pdf_+${escaped}$`,
    );
    if (pattern.test(normalized)) return { tool, ...info };
  }
  return null;
}

function storedToolFromCall(call: ToolCall | ToolCallUpdate): StoredTool {
  const stored: StoredTool = {};
  if (typeof call.name === "string") stored.name = call.name;
  if (typeof call.title === "string") stored.title = call.title;
  if (typeof call.kind === "string") stored.kind = call.kind;
  if (typeof call.status === "string") stored.status = call.status;
  const raw = record(call.rawInput);
  if (raw) {
    for (const key of ["toolName", "tool_name", "name"]) {
      const value = raw[key];
      if (typeof value === "string") {
        stored.rawToolName = value;
        break;
      }
    }
  }
  return stored;
}

async function main(): Promise<void> {
  const app = client({ name: "neoread" });
  let child: ChildProcessWithoutNullStreams | undefined;
  let conn: ClientConnection | undefined;
  let request: StartRequest | undefined;
  let sessionId = "";
  let sessionActive = false;
  let collecting = false;
  let cancelled = false;
  let finished = false;
  let started = false;
  let childExited = false;
  let childStdoutClosed = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let exitWaiters: (() => void)[] = [];
  let spawnFailure = "";
  const toolCalls = new Map<string, StoredTool>();

  const mergeTool = (
    id: string,
    patch: StoredTool,
  ): StoredTool => {
    const previous = toolCalls.get(id) ?? {};
    const next = { ...previous, ...patch };
    toolCalls.set(id, next);
    return next;
  };

  const toolUpdate = (call: ToolCall | ToolCallUpdate): void => {
    if (!collecting) {
      mergeTool(call.toolCallId, storedToolFromCall(call));
      return;
    }
    const stored = mergeTool(call.toolCallId, storedToolFromCall(call));
    const allowed = matchesReadOnlyTool(stored.rawToolName);
    const status =
      typeof call.status === "string" && TOOL_STATUSES.has(call.status)
        ? call.status
        : stored.status && TOOL_STATUSES.has(stored.status)
          ? stored.status
          : "in_progress";
    if (allowed) {
      writeEvent({
        type: "tool",
        id: call.toolCallId,
        name: allowed.tool,
        title: allowed.label,
        target: `neoread-pdf.${allowed.tool}`,
        kind: allowed.kind,
        status,
      });
      return;
    }
    const rawName = stored.name ?? stored.rawToolName ?? "";
    const safeName = /^[A-Za-z0-9_.:-]{1,80}$/.test(rawName) ? rawName : "";
    const kind =
      stored.kind && TOOL_KINDS.has(stored.kind) ? stored.kind : "other";
    writeEvent({
      type: "tool",
      id: call.toolCallId,
      name: safeName || "tool",
      title: "Qoder CLI 工具",
      target: safeName,
      kind,
      status,
    });
  };

  const deny = (): never => {
    throw new RequestError(
      -32601,
      "NeoRead ACP 客户端未授权文件系统、终端或交互请求",
    );
  };
  let sequence = 0;
  const pending = new Map<string, (content?: string) => void>();
  const writable = (mode?: string) =>
    ["workspace-write", "workspace-native", "full-access"].includes(mode ?? "");
  const workspaceFile = (session: string, path: string, content?: string) => {
    const mode = request?.workPermission;
    if (!collecting || session !== sessionId || !isAbsolute(path) ||
        !(writable(mode) || (content === undefined && mode === "read-only"))) return deny();
    return hostRequest({ type: "workspace", path, content,
      name: content === undefined ? "workspace_read" : "workspace_write" });
  };
  const hostRequest = (event: Omit<Extract<WorkerEvent, { type: "workspace" }>, "id"> |
    Omit<Extract<WorkerEvent, { type: "terminal" }>, "id">) => {
    const id = String(++sequence);
    return new Promise<string>((resolve, reject) => {
      pending.set(id, (value) => {
        pending.delete(id);
        if (value === undefined) reject(new RequestError(-32000, "工作区请求失败或未授权"));
        else resolve(value);
      });
      writeEvent({ ...event, id });
    });
  };
  const terminal = (session: string, name: string, terminalId: string) => {
    if (!collecting || !request?.terminal || session !== sessionId) return deny();
    return hostRequest({ type: "terminal", name, terminalId });
  };
  const output = async (session: string, id: string) => {
    const data = record(JSON.parse(await terminal(session, "output", id)));
    if (!data || typeof data.output !== "string") return deny();
    const status = record(data.exitStatus);
    return { output: data.output, truncated: data.truncated === true,
      exitStatus: typeof status?.exitCode === "number" ? { exitCode: status.exitCode } : null };
  };

  const permission = (
    params: RequestPermissionRequest,
  ): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } => {
    const call = params.toolCall;
    const toolName = record(call.rawInput)?.toolName;
    if (collecting && params.sessionId === sessionId) {
      mergeTool(call.toolCallId, storedToolFromCall(call));
    }
    if (
      !collecting ||
      params.sessionId !== sessionId ||
      !Object.keys(READ_ONLY_TOOLS).some(
        (tool) => toolName === `mcp__neoread-pdf__${tool}`,
      )
    ) {
      return { outcome: { outcome: "cancelled" } };
    }
    const option = params.options.find(
      (item: PermissionOption) => item.kind === "allow_once",
    );
    if (!option) return { outcome: { outcome: "cancelled" } };
    return {
      outcome: { outcome: "selected", optionId: option.optionId },
    };
  };

  app
    .onNotification(methods.client.session.update, ({ params }) => {
      if (params.sessionId !== sessionId) return;
      const update: SessionNotification["update"] = params.update;
      if (update.sessionUpdate === "tool_call") toolUpdate(update);
      else if (update.sessionUpdate === "tool_call_update") toolUpdate(update);
      if (!collecting) return;
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      ) {
        writeEvent({ type: "text", delta: update.content.text });
      } else if (
        update.sessionUpdate === "agent_thought_chunk" &&
        update.content.type === "text"
      ) {
        writeEvent({ type: "reasoning", delta: update.content.text });
      }
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) =>
      permission(params),
    )
    .onRequest(methods.client.fs.readTextFile, async ({ params }) => {
      const content = await workspaceFile(params.sessionId, params.path);
      const start = (params.line ?? 1) - 1;
      return { content: content.split("\n").slice(start,
        params.limit == null ? undefined : start + params.limit).join("\n") };
    })
    .onRequest(methods.client.fs.writeTextFile, async ({ params }) => {
      await workspaceFile(params.sessionId, params.path, params.content);
      return {};
    })
    .onRequest(methods.client.terminal.create, async ({ params }) => {
      if (!collecting || !request?.terminal || params.sessionId !== sessionId ||
          params.env?.length || (params.cwd && params.cwd !== request.cwd)) return deny();
      const terminalId = await hostRequest({ type: "terminal", name: "create",
        command: params.command, args: params.args, limit: params.outputByteLimit ?? 98304 });
      return { terminalId };
    })
    .onRequest(methods.client.terminal.output, ({ params }) => output(params.sessionId, params.terminalId))
    .onRequest(methods.client.terminal.release, async ({ params }) => {
      await terminal(params.sessionId, "release", params.terminalId);
      return {};
    })
    .onRequest(methods.client.terminal.waitForExit, async ({ params }) => {
      while (collecting) {
        const { exitStatus } = await output(params.sessionId, params.terminalId);
        if (exitStatus) return exitStatus;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return deny();
    })
    .onRequest(methods.client.terminal.kill, async ({ params }) => {
      await terminal(params.sessionId, "kill", params.terminalId);
      return {};
    })
    .onRequest(methods.client.elicitation.create, deny)
    .onNotification(methods.client.elicitation.complete, () => {})
    .onNotification(methods.client.auth.statusUpdate, () => {});

  const waitForExit = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (childExited) {
        resolve();
        return;
      }
      let settled = false;
      const finishWait = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finishWait, ms);
      exitWaiters.push(finishWait);
    });

  const cleanup = async (): Promise<void> => {
    clearTimeout(handshakeTimer);
    clearTimeout(cancelTimer);
    try {
      inputLines.close();
      process.stdin.pause();
      process.stdin.destroy();
    } catch {
      // stdin already closed
    }
    try {
      await (async () => {
        conn?.close();
      })();
    } catch {
      // connection already closed
    }
    if (child && !childExited) {
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      await waitForExit(250);
      if (!childExited) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
        await waitForExit(250);
      }
      if (!childExited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
        await waitForExit(150);
      }
    }
  };

  const finish = async (event: WorkerEvent, code: number): Promise<void> => {
    if (finished) return;
    finished = true;
    collecting = false;
    writeEvent(event);
    await cleanup();
    await new Promise<void>((resolve) => {
      if (process.stdout.destroyed || process.stdout.writableEnded) resolve();
      else process.stdout.write("", () => resolve());
    });
    process.exit(code);
  };

  const classify = (error: unknown): { code: string; message: string } => {
    if (cancelled) return { code: "cancelled", message: "已取消 Qoder CN CLI 运行" };
    if (spawnFailure) {
      if (/ENOENT/.test(spawnFailure))
        return {
          code: "not_installed",
          message: "未找到 Qoder CN CLI 可执行文件，请检查安装路径",
        };
      if (/EACCES|EPERM/.test(spawnFailure))
        return {
          code: "spawn_failed",
          message: "无法执行 Qoder CN CLI，请检查文件权限或路径",
        };
      return { code: "spawn_failed", message: "无法启动 Qoder CN CLI" };
    }
    const raw =
      error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const message = redact(raw);
    const lower = message.toLowerCase();
    if (
      error instanceof RequestError &&
      error.code === -32000 ||
      /login|log in|sign in|authenticat|unauthori[sz]ed|\b401\b|未登录|登录/.test(
        lower,
      )
    ) {
      return {
        code: "auth_required",
        message: "Qoder CN CLI 尚未登录，请在终端运行 qodercn login 后重试",
      };
    }
    if (/timeout|timed out|超时/.test(lower))
      return { code: "timeout", message: "Qoder CN CLI 响应超时" };
    if (error instanceof RequestError) {
      const code =
        /load|session/i.test(raw) && /not found|unknown|unsupported|not supported/i.test(raw)
          ? "load_failed"
          : "agent_error";
      return {
        code,
        message:
          code === "load_failed"
            ? "无法恢复 Qoder 会话，将使用 NeoRead 对话记录新建会话"
            : message || "Qoder CN CLI 返回错误",
      };
    }
    if (childExited || childStdoutClosed)
      return {
        code: "crashed",
        message: "Qoder CN CLI 意外退出，请重试",
      };
    return {
      code: "protocol_error",
      message: message ? `Qoder CN CLI 协议错误：${message}` : "Qoder CN CLI 协议错误",
    };
  };

  const fail = (error: unknown, explicit?: { code: string; message: string }): void => {
    void finish(
      {
        type: "error",
        code: explicit?.code ?? classify(error).code,
        message: explicit?.message ?? classify(error).message,
      },
      1,
    );
  };

  const requestCancel = (): void => {
    if (cancelled || finished) return;
    cancelled = true;
    if (conn && sessionId && collecting) {
      void conn.agent
        .notify(methods.agent.session.cancel, { sessionId })
        .catch(() => {});
      cancelTimer = setTimeout(() => {
        if (!finished) fail(null, { code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
      }, 5000);
    } else if (!collecting) {
      fail(null, { code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
    }
  };

  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (!started) {
        started = true;
        fail(null, { code: "invalid_request", message: "无效的启动请求" });
      }
      return;
    }
    if (!started) {
      started = true;
      try {
        request = parseStart(parsed);
      } catch (error) {
        fail(error, { code: "invalid_request", message: "无效的启动请求" });
        return;
      }
      void run(request);
      return;
    }
    const control = record(parsed);
    if (control?.type === "workspace" && typeof control.id === "string") {
      pending.get(control.id)?.(control.ok === true && typeof control.content === "string" ? control.content : undefined);
    }
    if (control?.type === "cancel") requestCancel();
  };

  const inputLines = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  inputLines.on("line", handleLine);
  inputLines.on("close", () => {
    if (!started) {
      started = true;
      fail(null, { code: "invalid_request", message: "缺少启动请求" });
      return;
    }
    if (!finished) requestCancel();
  });

  const run = async (start: StartRequest): Promise<void> => {
    try {
      const args = ["--acp"];
      if (start.mcpConfig) {
        args.push("--mcp-config", start.mcpConfig, "--strict-mcp-config");
      }
      try {
        child = spawnAgent(start.executable, args, start.cwd);
      } catch (error) {
        spawnFailure = error instanceof Error ? error.message : String(error);
        fail(error);
        return;
      }
      child.stdout.once("end", () => {
        childStdoutClosed = true;
      });
      child.stderr.on("data", () => {
        // Diagnostics stay out of stdout and are never forwarded.
      });
      child.stderr.on("error", () => {});
      child.stdin.on("error", () => {});
      child.once("error", (error) => {
        spawnFailure = error.message;
        if (!finished) fail(error);
      });
      child.once("exit", () => {
        childExited = true;
        for (const resolve of exitWaiters.splice(0)) resolve();
        if (!finished && !cancelled) {
          void finish(
            {
              type: "error",
              code: "crashed",
              message: "Qoder CN CLI 意外退出，请重试",
            },
            1,
          );
        }
      });
      handshakeTimer = setTimeout(() => {
        if (!collecting) {
          fail(null, {
            code: "handshake_timeout",
            message: "连接 Qoder CN CLI 超时，请检查安装、登录状态或网络",
          });
        }
      }, start.handshakeTimeoutMs);

      conn = app.connect(acpStream(child));
      const initialized = await conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: start.workPermission === "read-only" || writable(start.workPermission),
            writeTextFile: writable(start.workPermission),
          },
          terminal: start.terminal,
        },
        clientInfo: { name: "neoread", version: "0.14.1" },
      });
      if (
        typeof initialized.protocolVersion !== "number" ||
        initialized.protocolVersion !== PROTOCOL_VERSION
      ) {
        fail(null, {
          code: "protocol_error",
          message: "Qoder CN CLI 返回了不受支持的 ACP 协议版本",
        });
        return;
      }

      let loaded = false;
      if (start.sessionId) {
        if (initialized.agentCapabilities?.loadSession === false) {
          fail(null, {
            code: "load_failed",
            message: "Qoder CN CLI 不支持恢复历史会话，将使用 NeoRead 对话记录新建会话",
          });
          return;
        }
        try {
          await conn.agent.request(methods.agent.session.load, {
            sessionId: start.sessionId,
            cwd: start.cwd,
            mcpServers: [],
          });
          sessionId = start.sessionId;
          loaded = true;
        } catch (error) {
          fail(error, {
            code: "load_failed",
            message: "无法恢复 Qoder 会话，将使用 NeoRead 对话记录新建会话",
          });
          return;
        }
      } else {
        const created = await conn.agent.request(methods.agent.session.new, {
          cwd: start.cwd,
          mcpServers: [],
        });
        if (!created.sessionId || created.sessionId.length > 1024) {
          fail(null, {
            code: "protocol_error",
            message: "Qoder CN CLI 未返回有效会话编号",
          });
          return;
        }
        sessionId = created.sessionId;
      }
      sessionActive = true;
      clearTimeout(handshakeTimer);
      if (cancelled) {
        fail(null, { code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
        return;
      }
      writeEvent({ type: "ready", sessionId, loaded });
      collecting = true;
      const blocks: ContentBlock[] = start.prompt.map((block) =>
        block.type === "text"
          ? { type: "text", text: block.text }
          : { type: "image", data: block.data, mimeType: block.mimeType },
      );
      const response = await conn.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      });
      collecting = false;
      if (cancelled || response.stopReason === "cancelled") {
        fail(null, { code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
        return;
      }
      if (response.stopReason === "refusal") {
        fail(null, { code: "refused", message: "Qoder CN CLI 拒绝了此请求" });
        return;
      }
      if (response.stopReason !== "end_turn") {
        fail(null, {
          code: "incomplete",
          message: "Qoder CN CLI 未完成回答，请重试或缩小问题范围",
        });
        return;
      }
      try {
        await conn.agent.request(methods.agent.session.close, { sessionId });
      } catch {
        // Closing is best effort; the process is stopped below.
      }
      sessionActive = false;
      void finish(
        { type: "complete", stopReason: response.stopReason, sessionId },
        0,
      );
    } catch (error) {
      collecting = false;
      fail(error);
    }
  };

  const signalExit = (): void => {
    clearTimeout(handshakeTimer);
    try {
      child?.kill("SIGTERM");
    } catch {
      // already exited
    }
    setTimeout(() => process.exit(1), 300).unref();
    if (!finished) {
      finished = true;
      writeEvent({ type: "error", code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
      process.exit(1);
    }
  };
  process.once("SIGTERM", signalExit);
  process.once("SIGINT", signalExit);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Qoder ACP worker 失败";
  writeEvent({ type: "error", code: "internal", message });
  process.exit(1);
});
