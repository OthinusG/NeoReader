package neoread

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const qoderTerminalOutputLimit = 96 << 10

// A terminal belongs to one worker. Only the output collector runs concurrently.
type qoderTerminal struct {
	mu        sync.Mutex
	output    []byte
	limit     int
	truncated bool
	key       string
	cancel    context.CancelFunc
	done      chan struct{}
	exit      int
}

func (t *qoderTerminal) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.output = append(t.output, p...)
	if len(t.output) > t.limit {
		t.truncated = true
		t.output = t.output[len(t.output)-t.limit:]
		for len(t.output) > 0 && !utf8.RuneStart(t.output[0]) {
			t.output = t.output[1:]
		}
	}
	return len(p), nil
}

func (t *qoderTerminal) stop() {
	if t == nil {
		return
	}
	t.cancel()
	<-t.done
}

func (r qoderWorkerRequest) canRunTerminal(ctx context.Context) bool {
	bridge, _ := ctx.Value(chatSteerKey{}).(*chatSteerBridge)
	return r.root != nil && r.chat != nil && r.WorkPermission == workFullAccess && bridge != nil && bridge.run != nil && bridge.run.record.ApprovalPolicy == "each" && bridge.run.record.SessionID == r.chat.SessionID
}

func (r qoderWorkerRequest) startTerminal(ctx context.Context, e qoderWorkerEvent) (*qoderTerminal, error) {
	if !r.canRunTerminal(ctx) || e.Command == "" || len(e.Command)+len(jsonText(e.Arguments)) > 16384 || ctx.Err() != nil {
		return nil, os.ErrPermission
	}
	run := ctx.Value(chatSteerKey{}).(*chatSteerBridge).run
	key := id()
	event := piEvent{piRoute: piRoute{Thread: r.chat.SessionID, Turn: run.record.ID, Attempt: key}, rpcID: key, ItemID: key, Name: "terminal", Args: json.RawMessage(jsonText(map[string]any{"command": e.Command, "args": e.Arguments}))}
	decision, err := run.approve(ctx, event, workAction{reason: "运行终端命令可能修改文件、访问工作区外的内容或联网"})
	if err != nil || decision != "approve" {
		return nil, os.ErrPermission
	}
	before, err := r.root.Stat(".")
	if err != nil {
		return nil, err
	}
	after, err := os.Lstat(r.root.Name())
	if err != nil || !os.SameFile(before, after) {
		return nil, os.ErrPermission
	}
	task, cancel := context.WithTimeout(ctx, 2*time.Minute)
	t := &qoderTerminal{key: key, limit: max(0, min(e.Limit, qoderTerminalOutputLimit)), cancel: cancel, done: make(chan struct{})}
	cmd := exec.CommandContext(task, e.Command, e.Arguments...)
	cmd.Dir = r.root.Name()
	cmd.Env = slices.DeleteFunc(os.Environ(), func(s string) bool {
		k, _, _ := strings.Cut(s, "=")
		return !slices.Contains([]string{"PATH", "LANG", "SYSTEMROOT", "TEMP", "TMPDIR"}, strings.ToUpper(k))
	})
	cmd.Stdout, cmd.Stderr = t, t
	cmd.WaitDelay = time.Second
	isolatePiProcess(cmd)
	activity := ToolActivity{ID: key, Tool: "terminal", Kind: "tool", Title: "Qoder terminal", Status: "running"}
	if err := r.chat.recordTool(activity); err != nil {
		cancel()
		return nil, err
	}
	err = cmd.Start()
	var group *piProcessGroup
	if err == nil {
		group, err = attachPiProcessGroup(cmd)
		if err != nil {
			cancel()
			_ = cmd.Wait()
		}
	}
	if err != nil {
		cancel()
		activity.Status = "failed"
		_ = r.chat.recordTool(activity)
		return nil, err
	}
	go func() {
		defer close(t.done)
		defer cancel()
		activity.Status = "completed"
		if err := cmd.Wait(); err != nil {
			activity.Status = "failed"
		}
		if task.Err() != nil {
			activity.Status = "cancelled"
		}
		group.kill()
		t.exit = cmd.ProcessState.ExitCode()
		_ = r.chat.recordTool(activity)
	}()
	return t, nil
}

func (r qoderWorkerRequest) terminalRequest(ctx context.Context, current **qoderTerminal, e qoderWorkerEvent) (string, bool) {
	if !r.canRunTerminal(ctx) {
		return "", false
	}
	t := *current
	if e.Name == "create" {
		if t != nil {
			return "", false
		}
		next, err := r.startTerminal(ctx, e)
		if err != nil {
			return "", false
		}
		*current = next
		return next.key, true
	}
	if t == nil || t.key != e.TerminalID {
		return "", false
	}
	switch e.Name {
	case "release", "kill":
		t.stop()
		if e.Name == "release" {
			*current = nil
		}
		return "", true
	case "output":
		t.mu.Lock()
		defer t.mu.Unlock()
		result := map[string]any{"output": string(t.output), "truncated": t.truncated}
		select {
		case <-t.done:
			result["exitStatus"] = map[string]int{"exitCode": t.exit}
		default:
		}
		return jsonText(result), true
	}
	return "", false
}
