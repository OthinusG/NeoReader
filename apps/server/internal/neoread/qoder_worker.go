package neoread

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"neoread.local/server/internal/runtimeenv"
)

const (
	qoderWorkerLineLimit    = 4 << 20
	qoderWorkspaceTextLimit = 96 << 10
)

type qoderPromptBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}

type qoderWorkerRequest struct {
	Terminal           bool `json:"terminal,omitempty"`
	root               *os.Root
	chat               *chatInput
	WorkPermission     string             `json:"workPermission,omitempty"`
	Executable         string             `json:"executable"`
	Cwd                string             `json:"cwd"`
	MCPConfig          *string            `json:"mcpConfig"`
	SessionID          *string            `json:"sessionId"`
	Prompt             []qoderPromptBlock `json:"prompt"`
	HandshakeTimeoutMs int                `json:"handshakeTimeoutMs"`
}

type qoderWorkerEvent struct {
	Command    string   `json:"command"`
	Arguments  []string `json:"args"`
	Limit      int      `json:"limit"`
	TerminalID string   `json:"terminalId"`
	Path       string   `json:"path"`
	Content    *string  `json:"content"`
	Type       string   `json:"type"`
	SessionID  string   `json:"sessionId"`
	Loaded     bool     `json:"loaded"`
	Delta      string   `json:"delta"`
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Title      string   `json:"title"`
	Target     string   `json:"target"`
	Kind       string   `json:"kind"`
	Status     string   `json:"status"`
	StopReason string   `json:"stopReason"`
	Code       string   `json:"code"`
	Message    string   `json:"message"`
}

var errQoderLoadFailed = errors.New("qoder session load failed")

func qoderPromptImages(images [][]byte) ([]qoderPromptBlock, error) {
	blocks := make([]qoderPromptBlock, 0, len(images))
	for _, image := range images {
		if len(image) == 0 {
			continue
		}
		kind := http.DetectContentType(image)
		var mime string
		switch kind {
		case "image/png", "image/jpeg", "image/webp", "image/gif":
			mime = kind
		default:
			return nil, generationError(ErrorCapability, "Qoder CN CLI 仅支持 PNG、JPEG、WebP 或 GIF 图片")
		}
		blocks = append(blocks, qoderPromptBlock{Type: "image", Data: base64.StdEncoding.EncodeToString(image), MimeType: mime})
	}
	return blocks, nil
}

func qoderWorkerPaths() (node, worker string, err error) {
	node = strings.TrimSpace(os.Getenv("NEOREAD_NODE"))
	worker = strings.TrimSpace(os.Getenv("NEOREAD_QODER_WORKER"))
	if worker == "" {
		if agent := strings.TrimSpace(os.Getenv("NEOREAD_AGENT")); agent != "" {
			worker = filepath.Join(filepath.Dir(agent), "qoder-acp.mjs")
		}
	}
	if node == "" || worker == "" || !filepath.IsAbs(node) || !filepath.IsAbs(worker) {
		return "", "", generationError(ErrorConfiguration, "Qoder 运行时不可用，请重新构建或安装 NeoRead")
	}
	return node, worker, nil
}

func qoderWorkerEnv() []string {
	bypass := strings.TrimSpace(os.Getenv("no_proxy"))
	if bypass == "" {
		bypass = strings.TrimSpace(os.Getenv("NO_PROXY"))
	}
	if bypass != "*" {
		bypass = strings.Trim(bypass+",localhost,127.0.0.1,[::1]", ",")
	}
	env := slices.DeleteFunc(os.Environ(), func(value string) bool {
		key, _, _ := strings.Cut(value, "=")
		switch strings.ToUpper(key) {
		case "NEOREAD_TOKEN", "NEOREAD_MCP_TOKEN", "NEOREAD_MCP_URL", "NEOREAD_MCP_DOCUMENT_ID", "QODERCN_PERSONAL_ACCESS_TOKEN":
			return true
		}
		return false
	})
	return append(env,
		"ELECTRON_RUN_AS_NODE=1",
		"NODE_USE_ENV_PROXY=1",
		"NO_PROXY="+bypass,
		"no_proxy="+bypass,
	)
}

func readQoderWorkerLine(reader *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := reader.ReadSlice('\n')
		if len(line)+len(part) > qoderWorkerLineLimit {
			return nil, errQoderWorkerLineTooLong
		}
		line = append(line, part...)
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(line) > 0 {
				return line, nil
			}
			return nil, err
		}
		return line, nil
	}
}

var errQoderWorkerLineTooLong = errors.New("qoder worker line too long")

func (e qoderWorkerEvent) terminal() bool {
	return e.Type == "complete" || e.Type == "error"
}

// runQoderWorker runs one isolated ACP worker. Each invocation owns its Qoder
// child process, ACP session and (when set) per-session MCP config.
func runQoderWorker(ctx context.Context, workspace, runID string, request qoderWorkerRequest, onEvent func(qoderWorkerEvent) error) (qoderWorkerEvent, error) {
	started := time.Now()
	node, worker, err := qoderWorkerPaths()
	if err != nil {
		return qoderWorkerEvent{}, err
	}
	cmd := runtimeenv.CommandContext(ctx, node, worker)
	cmd.Env = qoderWorkerEnv()
	cmd.Dir = workspace
	cmd.Stdin = nil
	cmd.Stderr = io.Discard
	cmd.WaitDelay = 8 * time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return qoderWorkerEvent{}, generationError(ErrorConfiguration, "无法启动 Qoder CN CLI 运行环境")
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return qoderWorkerEvent{}, generationError(ErrorConfiguration, "无法启动 Qoder CN CLI 运行环境")
	}
	var startWritten atomic.Bool
	cmd.Cancel = func() error {
		if !startWritten.Load() {
			return stdin.Close()
		}
		if _, err := io.WriteString(stdin, "{\"type\":\"cancel\"}\n"); err != nil && !errors.Is(err, os.ErrClosed) {
			return stdin.Close()
		}
		return nil
	}
	if err = cmd.Start(); err != nil {
		return qoderWorkerEvent{}, generationError(ErrorConfiguration, "无法启动 Qoder CN CLI 运行环境")
	}
	slog.InfoContext(ctx, "qoder.worker.start", "runId", runID, "pid", cmd.Process.Pid)
	request.Terminal = request.canRunTerminal(ctx)
	var active *qoderTerminal
	defer func() { active.stop() }()
	payload, err := json.Marshal(request)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return qoderWorkerEvent{}, generationError(ErrorConfiguration, "无法准备 Qoder 请求")
	}
	payload = append(payload, '\n')
	_, writeErr := stdin.Write(payload)
	if writeErr == nil {
		startWritten.Store(true)
	}
	var terminal qoderWorkerEvent
	gotTerminal := false
	scanErr := error(nil)
	if writeErr == nil {
		reader := bufio.NewReaderSize(stdout, 64<<10)
		for {
			line, readErr := readQoderWorkerLine(reader)
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) {
					scanErr = readErr
				}
				break
			}
			line = bytes.TrimSpace(line)
			if len(line) == 0 {
				continue
			}
			var event qoderWorkerEvent
			if json.Unmarshal(line, &event) != nil || event.Type == "" {
				scanErr = errQoderWorkerProtocol
				break
			}
			if event.Type == "workspace" || event.Type == "terminal" {
				if gotTerminal || event.ID == "" {
					scanErr = errQoderWorkerProtocol
					break
				}
				var content string
				var ok bool
				if event.Type == "terminal" {
					content, ok = request.terminalRequest(ctx, &active, event)
				} else {
					content, ok = request.workspaceFile(ctx, event)
				}
				scanErr = json.NewEncoder(stdin).Encode(map[string]any{"type": "workspace", "id": event.ID, "ok": ok, "content": content})
				if scanErr != nil {
					break
				}
				continue
			}
			if event.terminal() {
				terminal, gotTerminal = event, true
			}
			if onEvent != nil {
				if err = onEvent(event); err != nil {
					scanErr = err
					break
				}
			}
		}
	}
	if scanErr != nil || writeErr != nil {
		_ = cmd.Process.Kill()
	}
	_ = stdin.Close()
	waitErr := cmd.Wait()
	duration := time.Since(started).Milliseconds()
	if ctx.Err() != nil {
		slog.InfoContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "errorCode", "cancelled")
		return qoderWorkerEvent{}, ctx.Err()
	}
	if scanErr != nil {
		code := "protocol_error"
		if errors.Is(scanErr, errQoderWorkerLineTooLong) {
			code = "limit"
		}
		slog.WarnContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "errorCode", code)
		return qoderWorkerEvent{}, scanErr
	}
	if writeErr != nil {
		slog.WarnContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "errorCode", "worker_input")
		return qoderWorkerEvent{}, generationError(ErrorConfiguration, "无法向 Qoder 运行环境发送请求")
	}
	if !gotTerminal {
		diagnostic := "worker_exit"
		if waitErr != nil {
			diagnostic = "worker_exit_error"
		}
		slog.WarnContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "errorCode", diagnostic)
		return qoderWorkerEvent{}, generationError(ErrorUpstream, "Qoder CN CLI 意外退出，请重试")
	}
	if terminal.Type == "error" {
		slog.InfoContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "errorCode", terminal.Code)
		if terminal.Code == "load_failed" {
			return terminal, errQoderLoadFailed
		}
		return terminal, qoderWorkerError(terminal)
	}
	slog.InfoContext(ctx, "qoder.worker.finish", "runId", runID, "durationMs", duration, "stopReason", terminal.StopReason)
	return terminal, nil
}

var errQoderWorkerProtocol = errors.New("qoder worker protocol error")

func qoderWorkerError(event qoderWorkerEvent) error {
	message := strings.TrimSpace(event.Message)
	if message == "" {
		message = "Qoder CN CLI 运行失败，请重试"
	}
	switch event.Code {
	case "not_installed", "spawn_failed", "invalid_request":
		return generationError(ErrorConfiguration, message)
	case "auth_required":
		return generationError(ErrorAuthentication, message)
	case "timeout", "handshake_timeout":
		return generationError(ErrorTimeout, message)
	case "cancelled":
		return generationError(ErrorCanceled, message)
	case "refused":
		return generationError(ErrorRefusal, message)
	case "incomplete":
		return generationError(ErrorIncomplete, message)
	case "crashed":
		return generationError(ErrorUpstream, message)
	case "protocol_error":
		return generationError(ErrorProtocol, message)
	case "load_failed":
		return generationError(ErrorProtocol, message)
	default:
		return generationError(ErrorUpstream, message)
	}
}

func (r qoderWorkerRequest) workspaceFile(ctx context.Context, e qoderWorkerEvent) (string, bool) {
	if r.root == nil || r.chat == nil || ctx.Err() != nil || !filepath.IsAbs(e.Path) {
		return "", false
	}
	path, err := filepath.Rel(r.root.Name(), e.Path)
	if err != nil || !filepath.IsLocal(path) {
		return "", false
	}
	permission := r.WorkPermission
	if grantsNativeTools(permission) {
		permission = workWorkspaceWrite
	}
	if permission != workReadOnly && permission != workWorkspaceWrite {
		return "", false
	}
	args := map[string]string{"path": path}
	switch e.Name {
	case "workspace_read":
	case "workspace_write":
		if permission != workWorkspaceWrite || e.Content == nil {
			return "", false
		}
		args["content"] = *e.Content
	default:
		return "", false
	}
	rawArgs := json.RawMessage(jsonText(args))
	activity := ToolActivity{ID: id(), Kind: "tool", Tool: e.Name, Title: e.Name, Status: "running", Work: r.chat.hostToolTrace(rawArgs)}
	if err := r.chat.recordTool(activity); err != nil {
		return "", false
	}
	content, err := qoderWorkspaceText(ctx, r.root, permission, e.Name, path, e.Content)
	activity.Status = "completed"
	if err != nil {
		activity.Status = "failed"
		activity.Detail = err.Error()
	}
	if ctx.Err() != nil {
		activity.Status = "cancelled"
	}
	result := any(map[string]any{"path": path, "saved": err == nil})
	if e.Name == "workspace_read" {
		result = map[string]any{"content": content}
	}
	if err != nil {
		result = map[string]string{"error": "workspace_tool_failed", "message": err.Error()}
	}
	activity.workResult(json.RawMessage(jsonText(result)))
	if err := r.chat.recordTool(activity); err != nil {
		return "", false
	}
	if ctx.Err() != nil || err != nil {
		return "", false
	}
	if e.Name == "workspace_write" {
		return "", true
	}
	return content, true
}

func qoderWorkspaceText(ctx context.Context, root *os.Root, permission, name, path string, content *string) (string, error) {
	operation := "read"
	args := map[string]any{"op": operation, "path": filepath.ToSlash(path)}
	if name == "workspace_write" {
		args["op"] = "write"
		args["content"] = []byte(*content)
	}
	blocks, err := runWorkspaceOperation(ctx, root, permission, json.RawMessage(jsonText(args)))
	if err != nil {
		return "", err
	}
	if len(blocks) != 1 {
		return "", errors.New("工作区操作失败")
	}
	block, ok := blocks[0].(map[string]string)
	if !ok {
		return "", errors.New("工作区操作失败")
	}
	var reply struct {
		Value   json.RawMessage `json:"value"`
		Code    string          `json:"code"`
		Message string          `json:"message"`
	}
	if json.Unmarshal([]byte(block["text"]), &reply) != nil {
		return "", errors.New("工作区操作失败")
	}
	if reply.Code != "" {
		return "", errors.New(reply.Message)
	}
	if name == "workspace_write" {
		return "", nil
	}
	var file struct {
		Data []byte
		Mime string
	}
	if json.Unmarshal(reply.Value, &file) != nil {
		return "", errors.New("工作区操作失败")
	}
	if file.Mime != "" {
		return "", errors.New("只支持读取 UTF-8 文本文件")
	}
	if len(file.Data) > qoderWorkspaceTextLimit {
		return "", errors.New("工作区文件超过大小上限")
	}
	return string(file.Data), nil
}
