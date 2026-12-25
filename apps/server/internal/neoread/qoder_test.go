package neoread

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const fakeQoderWorkerScript = `
import fs from "node:fs";
import readline from "node:readline";
const mode = process.env.FAKE_QODER_MODE || "text";
let started = false;
let finished = false;
const emit = (value) => {
  if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(value) + "\n");
};
const finish = (code) => {
  if (finished) return;
  finished = true;
  setTimeout(() => process.exit(code), 20);
};
const record = (request) => {
  let mcp = null;
  let mcpMode = null;
  if (request.mcpConfig) {
    try {
      mcp = JSON.parse(fs.readFileSync(request.mcpConfig, "utf8"));
      mcpMode = fs.statSync(request.mcpConfig).mode & 0o777;
    } catch (error) {
      mcp = String(error);
    }
  }
  let cwdMode = null;
  try {
    cwdMode = fs.statSync(request.cwd).mode & 0o777;
  } catch {}
  fs.appendFileSync(
    process.env.FAKE_QODER_TRACE,
    JSON.stringify({
      req: request,
      mcp,
      mcpMode,
      cwdMode,
      env: {
        token: process.env.NEOREAD_MCP_TOKEN ?? null,
        url: process.env.NEOREAD_MCP_URL ?? null,
        document: process.env.NEOREAD_MCP_DOCUMENT_ID ?? null,
        server: process.env.NEOREAD_TOKEN ?? null,
        qoderToken: process.env.QODERCN_PERSONAL_ACCESS_TOKEN ?? null,
        cli: process.env.NEOREAD_CLI ?? null,
      },
    }) + "\n",
  );
};
const handle = (request) => {
  if (mode === "auth") {
    emit({ type: "error", code: "auth_required", message: "Qoder CN CLI 尚未登录，请在终端运行 qodercn login 后重试" });
    finish(0);
    return;
  }
  if (mode === "protocol") {
    process.stdout.write("not-json\n");
    finish(0);
    return;
  }
  if (mode === "exit") {
    process.exit(3);
  }
  if (mode === "long") {
    process.stdout.write("x".repeat(4 * 1024 * 1024 + 10) + "\n");
    finish(0);
    return;
  }
  if (mode === "load_failed" && request.sessionId) {
    emit({ type: "error", code: "load_failed", message: "无法恢复 Qoder 会话" });
    finish(0);
    return;
  }
  if (mode === "truncated") {
    emit({ type: "ready", sessionId: "sess-new", loaded: false });
    emit({ type: "text", delta: "partial" });
    emit({ type: "complete", stopReason: "max_tokens", sessionId: "sess-new" });
    finish(0);
    return;
  }
  if (mode === "empty") {
    emit({ type: "ready", sessionId: "sess-new", loaded: false });
    emit({ type: "complete", stopReason: "end_turn", sessionId: "sess-new" });
    finish(0);
    return;
  }
  if (mode === "hang") {
    return;
  }
  const sessionId = request.sessionId || (mode === "load_failed" ? "sess-retry" : "sess-new");
  emit({ type: "ready", sessionId, loaded: Boolean(request.sessionId) });
  if (mode === "tools") {
    emit({ type: "tool", id: "t1", name: "search_document", title: "搜索文档", target: "neoread-pdf.search_document", kind: "search", status: "in_progress" });
    emit({ type: "tool", id: "t1", name: "search_document", title: "搜索文档", target: "neoread-pdf.search_document", kind: "search", status: "completed" });
  }
  emit({ type: "reasoning", delta: "思考" });
  emit({ type: "text", delta: "答案" });
  emit({ type: "complete", stopReason: "end_turn", sessionId });
  finish(0);
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!started) {
    started = true;
    const request = JSON.parse(line);
    record(request);
    handle(request);
    return;
  }
  let control;
  try {
    control = JSON.parse(line);
  } catch {
    return;
  }
  if (control.type === "cancel" && mode === "hang") {
    emit({ type: "error", code: "cancelled", message: "已取消 Qoder CN CLI 运行" });
    finish(0);
  }
});
`

type fakeQoderTraceEntry struct {
	Req     qoderWorkerRequest `json:"req"`
	MCP     map[string]any     `json:"mcp"`
	MCPMode int                `json:"mcpMode"`
	CwdMode int                `json:"cwdMode"`
	Env     map[string]*string `json:"env"`
}

func fakeQoderWorker(t *testing.T, mode string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake Qoder worker uses POSIX shell fixtures")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is unavailable")
	}
	dir := t.TempDir()
	worker := filepath.Join(dir, "qoder-acp.mjs")
	if err := os.WriteFile(worker, []byte(fakeQoderWorkerScript), 0600); err != nil {
		t.Fatal(err)
	}
	trace := filepath.Join(dir, "trace.jsonl")
	t.Setenv("NEOREAD_NODE", node)
	t.Setenv("NEOREAD_QODER_WORKER", worker)
	t.Setenv("FAKE_QODER_MODE", mode)
	t.Setenv("FAKE_QODER_TRACE", trace)
	t.Setenv("NEOREAD_TOKEN", "server-secret")
	t.Setenv("NEOREAD_MCP_TOKEN", "bridge-secret")
	t.Setenv("NEOREAD_MCP_URL", "http://127.0.0.1:17840")
	t.Setenv("NEOREAD_MCP_DOCUMENT_ID", "doc")
	t.Setenv("QODERCN_PERSONAL_ACCESS_TOKEN", "qoder-secret")
	return trace
}

func fakeQoderCLI(t *testing.T) (string, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake Qoder CLI uses a POSIX shell script")
	}
	dir := t.TempDir()
	log := filepath.Join(dir, "args.log")
	t.Setenv("FAKE_QODER_CLI_LOG", log)
	path := filepath.Join(dir, "qodercn")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$FAKE_QODER_CLI_LOG\"\nif [ \"$1\" = \"--version\" ]; then printf '1.2.1\\n'; fi\n"
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return path, log
}

func readFakeQoderTrace(t *testing.T, path string) []fakeQoderTraceEntry {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	entries := []fakeQoderTraceEntry{}
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry fakeQoderTraceEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("invalid trace line %q: %v", line, err)
		}
		entries = append(entries, entry)
	}
	return entries
}

func TestQoderWorkerEnvironmentStripsCredentials(t *testing.T) {
	t.Setenv("NEOREAD_TOKEN", "server-secret")
	t.Setenv("NEOREAD_MCP_TOKEN", "bridge-secret")
	t.Setenv("NEOREAD_MCP_URL", "http://127.0.0.1:17840")
	t.Setenv("NEOREAD_MCP_DOCUMENT_ID", "doc")
	t.Setenv("QODERCN_PERSONAL_ACCESS_TOKEN", "qoder-secret")
	t.Setenv("NEOREAD_CLI", "/opt/neoread")
	env := qoderWorkerEnv()
	joined := strings.Join(env, "\n")
	for _, secret := range []string{"server-secret", "bridge-secret", "http://127.0.0.1:17840", "qoder-secret"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("worker environment leaked %q", secret)
		}
	}
	for _, want := range []string{"ELECTRON_RUN_AS_NODE=1", "NEOREAD_CLI=/opt/neoread", "NO_PROXY=", "no_proxy="} {
		if !strings.Contains(joined, want) {
			t.Fatalf("worker environment missing %q", want)
		}
	}
	if strings.Contains(joined, "NEOREAD_MCP_TOKEN=") || strings.Contains(joined, "NEOREAD_MCP_URL=") || strings.Contains(joined, "NEOREAD_MCP_DOCUMENT_ID=") {
		t.Fatal("worker environment retained MCP bridge variables")
	}
}

func TestQoderWorkerProtocolAndErrors(t *testing.T) {
	trace := fakeQoderWorker(t, "text")
	cli, _ := fakeQoderCLI(t)
	workspace := t.TempDir()
	request := qoderWorkerRequest{
		Executable:         cli,
		Cwd:                workspace,
		Prompt:             []qoderPromptBlock{{Type: "text", Text: "hello"}},
		HandshakeTimeoutMs: 1000,
	}
	terminal, err := runQoderWorker(t.Context(), workspace, "run-1", request, nil)
	if err != nil || terminal.Type != "complete" || terminal.StopReason != "end_turn" || terminal.SessionID != "sess-new" {
		t.Fatalf("unexpected worker result: %+v %v", terminal, err)
	}
	entries := readFakeQoderTrace(t, trace)
	if len(entries) != 1 || entries[0].Req.Prompt[0].Text != "hello" || entries[0].Req.Executable != cli {
		t.Fatalf("worker request not received: %+v", entries)
	}
	if entries[0].Env["token"] != nil || entries[0].Env["server"] != nil || entries[0].Env["qoderToken"] != nil {
		t.Fatalf("credentials reached worker: %+v", entries[0].Env)
	}

	_, err = runQoderWorker(t.Context(), workspace, "run-2", qoderWorkerRequest{Executable: cli, Cwd: workspace, Prompt: []qoderPromptBlock{{Type: "text", Text: "hi"}}, HandshakeTimeoutMs: 1000}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_QODER_MODE", "auth")
	_, err = runQoderWorker(t.Context(), workspace, "run-3", request, nil)
	var generation *GenerationError
	if !errors.As(err, &generation) || generation.Kind != ErrorAuthentication {
		t.Fatalf("worker auth error mapping: %v", err)
	}
	t.Setenv("FAKE_QODER_MODE", "protocol")
	if _, err = runQoderWorker(t.Context(), workspace, "run-4", request, nil); !errors.Is(err, errQoderWorkerProtocol) {
		t.Fatalf("worker protocol error mapping: %v", err)
	}
	t.Setenv("FAKE_QODER_MODE", "exit")
	if _, err = runQoderWorker(t.Context(), workspace, "run-5", request, nil); !errors.As(err, &generation) || generation.Kind != ErrorUpstream {
		t.Fatalf("worker exit error mapping: %v", err)
	}
	t.Setenv("FAKE_QODER_MODE", "long")
	if _, err = runQoderWorker(t.Context(), workspace, "run-6", request, nil); !errors.Is(err, errQoderWorkerLineTooLong) {
		t.Fatalf("worker line limit error mapping: %v", err)
	}

	t.Setenv("FAKE_QODER_MODE", "hang")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := runQoderWorker(ctx, workspace, "run-7", request, nil)
		done <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(trace); err == nil {
			data, _ := os.ReadFile(trace)
			if strings.Count(string(data), "\n") >= 7 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("worker did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled worker returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not stop after cancel")
	}
}

func TestQoderProviderAdapterPlainStreaming(t *testing.T) {
	trace := fakeQoderWorker(t, "text")
	cli, _ := fakeQoderCLI(t)
	s := testServer(t)
	config := AIConfig{Primary: "qoder", QoderCLIPath: cli}
	adapter := qoderProviderAdapter{s, config, taskChat}
	imageData, _, err := visionProbe()
	if err != nil {
		t.Fatal(err)
	}
	var events []ProviderEvent
	result, err := adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Prompt: "你好", SystemPrompt: " 系统 ", Image: imageData}}, func(event ProviderEvent) error {
		events = append(events, event)
		return nil
	})
	if err != nil || result.FinishReason != "stop" || result.Text != "答案" || result.Reasoning != "思考" {
		t.Fatalf("plain stream failed: %+v %v", result, err)
	}
	joined := ""
	for _, event := range events {
		joined += event.Text + event.Reasoning
	}
	if joined != "思考答案" {
		t.Fatalf("stream events lost: %+v", events)
	}
	entries := readFakeQoderTrace(t, trace)
	if len(entries) != 1 {
		t.Fatalf("worker calls: %d", len(entries))
	}
	entry := entries[0]
	if entry.Req.MCPConfig != nil || len(entry.Req.Prompt) != 2 || entry.Req.Prompt[0].Text != "系统\n\n你好" || entry.Req.Prompt[1].Type != "image" || entry.Req.Prompt[1].MimeType != "image/png" {
		t.Fatalf("unexpected plain request: %+v", entry.Req)
	}
	raw, _ := base64.StdEncoding.DecodeString(entry.Req.Prompt[1].Data)
	if string(raw) != string(imageData) {
		t.Fatal("image payload changed")
	}
	if !strings.HasPrefix(entry.Req.Cwd, filepath.Join(s.Store.Root, "ai-work", "qoder-")) {
		t.Fatalf("workspace outside private root: %s", entry.Req.Cwd)
	}
	if _, err := os.Stat(entry.Req.Cwd); !os.IsNotExist(err) {
		t.Fatalf("workspace not cleaned: %v", err)
	}
	if entry.Req.SessionID != nil || entry.Req.HandshakeTimeoutMs != qoderHandshakeTimeoutMs {
		t.Fatalf("unexpected request metadata: %+v", entry.Req)
	}

	for _, mode := range []string{"auth", "protocol", "exit", "truncated", "empty"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("FAKE_QODER_MODE", mode)
			_, err := adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Prompt: "你好"}}, nil)
			kind := errorKind(err)
			want := map[string]ErrorKind{"auth": ErrorAuthentication, "protocol": ErrorProtocol, "exit": ErrorUpstream, "truncated": ErrorIncomplete, "empty": ErrorIncomplete}[mode]
			if kind != want {
				t.Fatalf("mode %s returned %v (%v), want %v", mode, err, kind, want)
			}
		})
	}
	t.Run("missing-cli", func(t *testing.T) {
		_, err := (qoderProviderAdapter{s, AIConfig{QoderCLIPath: filepath.Join(t.TempDir(), "missing")}, taskChat}).Stream(t.Context(), GenerateRequest{Input: AIInput{Prompt: "hi"}}, nil)
		if errorKind(err) != ErrorConfiguration {
			t.Fatalf("missing CLI error: %v", err)
		}
	})
	t.Run("invalid-image", func(t *testing.T) {
		_, err := adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Prompt: "hi", Image: []byte("not an image")}}, nil)
		if errorKind(err) != ErrorCapability {
			t.Fatalf("invalid image error: %v", err)
		}
	})
}

func TestQoderChatGuardUnsupportedModes(t *testing.T) {
	cli, _ := fakeQoderCLI(t)
	adapter := qoderProviderAdapter{testServer(t), AIConfig{QoderCLIPath: cli}, taskChat}
	for _, chat := range []*chatInput{
		{DocumentID: "doc", WebSearch: true},
		{DocumentID: "doc", WorkDirectory: "/tmp/work"},
		{DocumentID: "doc", AutomationID: "auto"},
		{},
		{DocumentID: "doc", Libraries: []string{"papers"}},
		{DocumentID: "doc", DocumentIDs: []string{"other"}},
	} {
		_, err := adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Prompt: "hi", Chat: chat}}, nil)
		if errorKind(err) != ErrorCapability {
			t.Fatalf("unsupported chat %+v returned %v", chat, err)
		}
	}
}

func TestQoderDocumentAgentSessionLifecycle(t *testing.T) {
	trace := fakeQoderWorker(t, "tools")
	cli, _ := fakeQoderCLI(t)
	t.Setenv("NEOREAD_CLI", cli)
	s, a := originalDocumentFixture(t)
	s.SetBaseURL("http://127.0.0.1:17840")
	config := AIConfig{Primary: "qoder", QoderCLIPath: cli}
	config.Capabilities = map[string]Capability{"qoder": {Fingerprint: configPrint(config, "qoder"), Text: true, Vision: true, CheckedAt: now()}}
	adapter := qoderProviderAdapter{s, config, taskChat}
	chat := &chatInput{DocumentID: "doc", Title: "文档标题", Question: "需要工具吗", CurrentText: "选中原文", Agent: a}
	var events []ProviderEvent
	result, err := adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Chat: chat, Prompt: "需要工具吗"}}, func(event ProviderEvent) error {
		events = append(events, event)
		return nil
	})
	if err != nil || !strings.Contains(result.Text, "答案") {
		t.Fatalf("document agent stream failed: %q %v", result.Text, err)
	}
	joined := ""
	for _, event := range events {
		joined += event.Text + event.Reasoning
	}
	if !strings.Contains(joined, "思考") || !strings.Contains(joined, "答案") {
		t.Fatalf("stream events missing: %+v", events)
	}
	if a.conversation == nil || a.conversation.ACPSessionID != "sess-new" {
		t.Fatalf("ACP session not stored: %+v", a.conversation)
	}
	if len(chat.Tools) != 1 || chat.Tools[0].Tool != "search_document" || chat.Tools[0].Title != "搜索文档" || chat.Tools[0].Target != "neoread-pdf.search_document" || chat.Tools[0].Status != "completed" {
		t.Fatalf("tool activity not recorded: %+v", chat.Tools)
	}
	entries := readFakeQoderTrace(t, trace)
	if len(entries) != 1 {
		t.Fatalf("worker calls: %d", len(entries))
	}
	entry := entries[0]
	if entry.Req.SessionID != nil || entry.Req.MCPConfig == nil {
		t.Fatalf("initial request shape wrong: %+v", entry.Req)
	}
	if entry.MCPMode != 0600 || entry.CwdMode != 0700 {
		t.Fatalf("private permissions wrong: mcp=%o cwd=%o", entry.MCPMode, entry.CwdMode)
	}
	prompt := entry.Req.Prompt[0].Text
	if !strings.Contains(prompt, "你是文档阅读 Agent") || !strings.Contains(prompt, "get_page_image") || !strings.Contains(prompt, "需要工具吗") || !strings.Contains(prompt, "选中原文") {
		t.Fatalf("initial prompt incomplete: %s", prompt)
	}
	servers, _ := entry.MCP["mcpServers"].(map[string]any)
	pdf, _ := servers["neoread-pdf"].(map[string]any)
	env, _ := pdf["env"].(map[string]any)
	if pdf["command"] != cli || env["NEOREAD_MCP_URL"] != "http://127.0.0.1:17840" || env["NEOREAD_MCP_DOCUMENT_ID"] != "doc" {
		t.Fatalf("session MCP config wrong: %+v", entry.MCP)
	}
	args, _ := json.Marshal(pdf["args"])
	if string(args) != `["pdf-mcp"]` {
		t.Fatalf("session MCP args wrong: %s", args)
	}
	token, _ := env["NEOREAD_MCP_TOKEN"].(string)
	if len(token) < 32 || strings.Contains(token, "bridge-secret") {
		t.Fatalf("session MCP token invalid: %q", token)
	}
	if _, err := os.Stat(entry.Req.Cwd); !os.IsNotExist(err) {
		t.Fatalf("workspace not cleaned: %v", err)
	}
	request := httptest.NewRequest("POST", "http://127.0.0.1:17840/pdf-mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	request.Header.Set("Authorization", "Bearer "+token)
	recorder := httptest.NewRecorder()
	s.Handler().ServeHTTP(recorder, request)
	if recorder.Code != 401 {
		t.Fatalf("session MCP token survived the turn: %d", recorder.Code)
	}
	if entry.Env["token"] != nil || entry.Env["url"] != nil || entry.Env["document"] != nil {
		t.Fatalf("MCP bridge env leaked into worker: %+v", entry.Env)
	}

	if err := saveDocumentConversation(t.Context(), s.Store.DB, "doc", "qoder", *a.conversation); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(trace); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_QODER_MODE", "load_failed")
	next := &chatInput{DocumentID: "doc", Title: "文档标题", Question: "继续", Agent: a}
	_, err = adapter.Stream(t.Context(), GenerateRequest{Input: AIInput{Chat: next, Prompt: "继续"}}, nil)
	if err != nil {
		t.Fatalf("load fallback failed: %v", err)
	}
	entries = readFakeQoderTrace(t, trace)
	if len(entries) != 2 {
		t.Fatalf("load fallback calls: %d", len(entries))
	}
	if entries[0].Req.SessionID == nil || *entries[0].Req.SessionID != "sess-new" {
		t.Fatalf("saved ACP session not reused: %+v", entries[0].Req)
	}
	if entries[1].Req.SessionID != nil {
		t.Fatalf("retry reused failed ACP session: %+v", entries[1].Req)
	}
	if a.conversation == nil || a.conversation.ACPSessionID != "sess-retry" {
		t.Fatalf("new ACP session not stored: %+v", a.conversation)
	}
	if !strings.Contains(entries[1].Req.Prompt[0].Text, "你是文档阅读 Agent") || !strings.Contains(entries[1].Req.Prompt[0].Text, "继续") {
		t.Fatalf("fallback prompt lost initial context: %s", entries[1].Req.Prompt[0].Text)
	}
}

func TestQoderCLIResolutionInfoAndHTTP(t *testing.T) {
	cli, log := fakeQoderCLI(t)
	if cleaned, err := validateQoderCLIPath("  " + cli + " "); err != nil || cleaned != cli {
		t.Fatalf("valid path rejected: %q %v", cleaned, err)
	}
	for _, raw := range []string{"relative/qodercn", "/tmp/bad\npath", "/tmp/bad\x00path"} {
		if _, err := validateQoderCLIPath(raw); err == nil {
			t.Fatalf("invalid path accepted: %q", raw)
		}
	}
	s := testServer(t)
	config := AIConfig{Primary: "qoder", QoderCLIPath: cli}
	config.Capabilities = map[string]Capability{"qoder": {Fingerprint: configPrint(config, "qoder"), Text: true, Vision: false, CheckedAt: now()}}
	if err := s.writeAIConfig(config); err != nil {
		t.Fatal(err)
	}
	out := request(t, s, "GET", "/api/ai/qoder-cli", nil)
	if out.Code != 200 {
		t.Fatalf("qoder-cli status: %d %s", out.Code, out.Body.String())
	}
	var status qoderCLIStatus
	if err := json.Unmarshal(out.Body.Bytes(), &status); err != nil || !status.Configured || !status.Installed || status.Path != cli || status.Version != "1.2.1" || status.Source != "configured" || status.LoginCommand != "qodercn login" {
		t.Fatalf("qoder-cli status wrong: %+v %v", status, err)
	}
	logged, err := os.ReadFile(log)
	if err != nil || strings.TrimSpace(string(logged)) != "--version" {
		t.Fatalf("CLI called with unexpected arguments: %q %v", logged, err)
	}

	providers := request(t, s, "GET", "/api/providers", nil)
	var list []Provider
	if err := json.Unmarshal(providers.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	var qoder *Provider
	for i := range list {
		if list[i].ID == "qoder" {
			qoder = &list[i]
		}
	}
	if qoder == nil || qoder.AuthMethod != "cli" || !qoder.Installed || !qoder.Authenticated || qoder.Status != "已连接" || qoder.Path != cli || qoder.Version != "1.2.1" || qoder.LoginCommand != "qodercn login" {
		t.Fatalf("qoder provider wrong: %+v", qoder)
	}

	if bad := request(t, s, "PUT", "/api/ai/config", strings.NewReader(`{"qoderCliPath":"relative/qodercn"}`)); bad.Code != 400 {
		t.Fatalf("relative path accepted: %d %s", bad.Code, bad.Body.String())
	}
	saved := request(t, s, "PUT", "/api/ai/config", strings.NewReader(jsonText(map[string]any{"qoderCliPath": "  " + cli + "  ", "primary": "qoder"})))
	if saved.Code != 200 {
		t.Fatalf("config save failed: %d %s", saved.Code, saved.Body.String())
	}
	if s.aiConfig().QoderCLIPath != cli || s.aiConfig().Primary != "qoder" {
		t.Fatal("qoder path not persisted")
	}
	saved = request(t, s, "PUT", "/api/ai/config", strings.NewReader(`{"qoderCliPath":"","primary":"qoder"}`))
	if saved.Code != 200 || s.aiConfig().QoderCLIPath != "" {
		t.Fatalf("auto path not cleared: %d %s", saved.Code, saved.Body.String())
	}

	missing := AIConfig{Primary: "qoder", QoderCLIPath: filepath.Join(t.TempDir(), "missing")}
	info := s.qoderCLIInfo(t.Context(), missing)
	if info.Installed || !info.Configured || !strings.Contains(info.Message, "未找到配置的 Qoder CN CLI") || info.LoginCommand != "qodercn login" {
		t.Fatalf("missing CLI status wrong: %+v", info)
	}
	provider := qoderProvider(missing, qoderCLIStatus{Installed: true, Path: cli, LoginCommand: "qodercn login"})
	if provider.Authenticated || provider.Status != "未检测" {
		t.Fatalf("unchecked provider wrong: %+v", provider)
	}
}

func TestQoderToolActivityMapping(t *testing.T) {
	cases := []struct {
		event qoderWorkerEvent
		tool  string
		state string
	}{
		{qoderWorkerEvent{Name: "get_document_outline", Status: "pending"}, "get_outline", "running"},
		{qoderWorkerEvent{Name: "read_document_pages", Status: "completed"}, "read_passage", "completed"},
		{qoderWorkerEvent{Name: "get_page_image", Status: "failed"}, "read_pdf_pages", "failed"},
		{qoderWorkerEvent{Name: "mcp__neoread-pdf__search_document", Status: "in_progress"}, "mcp__neoread-pdf__search_document", "running"},
	}
	for _, c := range cases {
		activity := qoderToolActivity(c.event)
		if activity.Tool != c.tool || activity.Status != c.state || activity.Kind != "tool" || activity.Title == "" {
			t.Fatalf("tool activity mapping failed: %+v -> %+v", c.event, activity)
		}
	}
}

func TestQoderScopedFiles(t *testing.T) {
	dir := t.TempDir()
	root, err := openScopedWorkspace(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	chat := &chatInput{server: testServer(t), WorkDirectory: dir, WorkPermission: workReadOnly}
	request := qoderWorkerRequest{root: root, chat: chat, WorkPermission: chat.WorkPermission}
	text := "notes"
	event := qoderWorkerEvent{Path: filepath.Join(dir, "notes.txt"), Name: "workspace_write", Content: &text}
	if _, ok := request.workspaceFile(t.Context(), event); ok {
		t.Fatal("read-only write")
	}
	request.WorkPermission, chat.WorkPermission = workWorkspaceWrite, workWorkspaceWrite
	if _, ok := request.workspaceFile(t.Context(), event); !ok {
		t.Fatal("write")
	}
	event.Name, event.Content = "workspace_read", nil
	if got, ok := request.workspaceFile(t.Context(), event); !ok || got != text {
		t.Fatal("read")
	}
	event.Path = filepath.Join(dir, "..", "outside.txt")
	if _, ok := request.workspaceFile(t.Context(), event); ok {
		t.Fatal("outside read")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	event.Path = filepath.Join(dir, "notes.txt")
	if _, ok := request.workspaceFile(ctx, event); ok {
		t.Fatal("cancelled read")
	}
	if len(chat.Tools) != 2 {
		t.Fatalf("expected two audited calls, got %d", len(chat.Tools))
	}
}

func TestQoderTerminalApproval(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix printf fixture")
	}
	root, err := openScopedWorkspace(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx := context.WithValue(t.Context(), chatSteerKey{}, &chatSteerBridge{run: &chatRun{changed: make(chan struct{})}})
	run := ctx.Value(chatSteerKey{}).(*chatSteerBridge).run
	run.ctx = ctx
	run.record.SessionID = "session"
	run.record.ApprovalPolicy = "each"
	r := qoderWorkerRequest{root: root, chat: &chatInput{SessionID: "session"}, WorkPermission: workWorkspaceWrite}
	e := qoderWorkerEvent{Name: "create", Command: "/usr/bin/printf", Arguments: []string{"hello"}, Limit: 3}
	if r.canRunTerminal(ctx) {
		t.Fatal("scoped terminal")
	}
	r.WorkPermission = workFullAccess
	if r.canRunTerminal(t.Context()) {
		t.Fatal("missing approval channel")
	}
	for _, decision := range []string{"deny", "approve"} {
		changed := run.changed
		go func() {
			select {
			case <-changed:
			case <-ctx.Done():
				return
			}
			run.mu.Lock()
			defer run.mu.Unlock()
			for _, pending := range run.approvals {
				pending.answer <- decision
			}
		}()
		term, err := r.startTerminal(ctx, e)
		if decision == "deny" {
			if err == nil {
				term.stop()
				t.Fatal("ignored denial")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		defer term.stop()
		<-term.done
		if term.exit != 0 || string(term.output) != "llo" || !term.truncated {
			t.Fatal("unexpected output")
		}
	}
}
