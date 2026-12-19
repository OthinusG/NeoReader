package neoread

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const qoderModelID = "qoder-default"

type qoderCLIStatus struct {
	Configured   bool   `json:"configured"`
	Installed    bool   `json:"installed"`
	Path         string `json:"path,omitempty"`
	Version      string `json:"version,omitempty"`
	Source       string `json:"source,omitempty"`
	Message      string `json:"message,omitempty"`
	LoginCommand string `json:"loginCommand"`
}

func qoderModels() []AgentModel {
	return []AgentModel{{
		ID:             qoderModelID,
		Name:           "Qoder CN",
		Description:    "通过 Qoder CN CLI 运行",
		Default:        true,
		RecommendedFor: []string{string(taskChat), string(taskTranslation)},
		EffortInfo:     &APIEffortInfo{Mode: "fixed", Note: "Qoder CN CLI 自动选择思考强度"},
	}}
}

// validateQoderCLIPath accepts an empty value (automatic detection) or a
// bounded absolute path. Existence and executability are checked when running,
// so a path can be saved before the CLI is mounted or installed.
func validateQoderCLIPath(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", nil
	}
	if len(value) > 4096 || strings.ContainsAny(value, "\x00\r\n") || !utf8.ValidString(value) {
		return "", errors.New("Qoder CN CLI 路径无效")
	}
	if !filepath.IsAbs(value) {
		return "", errors.New("请填写 Qoder CN CLI 的绝对路径")
	}
	if runtime.GOOS == "windows" && strings.ContainsAny(value, "\"%") {
		return "", errors.New("Qoder CN CLI 路径包含不支持的字符")
	}
	return filepath.Clean(value), nil
}

func qoderExecutable(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		switch strings.ToLower(filepath.Ext(path)) {
		case ".exe", ".cmd", ".bat", ".com":
			return true
		}
		return false
	}
	return info.Mode().Perm()&0111 != 0
}

func qoderHome() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

func qoderCandidatePaths() []string {
	var candidates []string
	if path, err := exec.LookPath("qodercn"); err == nil && path != "" {
		candidates = append(candidates, path)
	}
	if runtime.GOOS == "windows" {
		if appData := os.Getenv("APPDATA"); appData != "" {
			candidates = append(candidates,
				filepath.Join(appData, "npm", "qodercn.cmd"),
				filepath.Join(appData, "pnpm", "qodercn.cmd"),
			)
		}
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			candidates = append(candidates, filepath.Join(local, "pnpm", "qodercn.cmd"))
		}
		if home := qoderHome(); home != "" {
			candidates = append(candidates,
				filepath.Join(home, "AppData", "Roaming", "npm", "qodercn.cmd"),
				filepath.Join(home, ".bun", "bin", "qodercn.exe"),
				filepath.Join(home, ".bun", "bin", "qodercn.cmd"),
				filepath.Join(home, ".qoder-cn", "entry", "qodercn.cmd"),
				filepath.Join(home, ".qoder-cn", "entry", "qodercn.exe"),
			)
		}
		if volta := os.Getenv("VOLTA_HOME"); volta != "" {
			candidates = append(candidates, filepath.Join(volta, "bin", "qodercn.cmd"))
		}
		return candidates
	}
	if home := qoderHome(); home != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", "qodercn"),
			filepath.Join(home, "bin", "qodercn"),
			filepath.Join(home, ".npm-global", "bin", "qodercn"),
			filepath.Join(home, ".pnpm-global", "bin", "qodercn"),
			filepath.Join(home, ".local", "share", "pnpm", "qodercn"),
			filepath.Join(home, ".bun", "bin", "qodercn"),
			filepath.Join(home, ".volta", "bin", "qodercn"),
			filepath.Join(home, ".qoder-cn", "entry", "qodercn"),
			filepath.Join(home, "Library", "pnpm", "qodercn"),
		)
	}
	candidates = append(candidates,
		"/opt/homebrew/bin/qodercn",
		"/usr/local/bin/qodercn",
		"/opt/local/bin/qodercn",
		"/usr/bin/qodercn",
	)
	for _, env := range []string{"PNPM_HOME", "NPM_CONFIG_PREFIX"} {
		if dir := os.Getenv(env); dir != "" {
			candidates = append(candidates, filepath.Join(dir, "qodercn"), filepath.Join(dir, "bin", "qodercn"))
		}
	}
	return candidates
}

// A login shell only resolves the command name; no prompt, document or user
// supplied text is ever passed to the shell.
func qoderLoginShellLookup(ctx context.Context) string {
	if runtime.GOOS == "windows" {
		return ""
	}
	shell := os.Getenv("SHELL")
	if shell == "" || !filepath.IsAbs(shell) {
		shell = "/bin/sh"
	}
	switch filepath.Base(shell) {
	case "zsh", "bash", "sh", "dash", "ksh":
	default:
		shell = "/bin/sh"
	}
	if info, err := os.Stat(shell); err != nil || info.IsDir() {
		shell = "/bin/sh"
	}
	child, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(child, shell, "-lc", "command -v qodercn")
	cmd.Stdin = nil
	var out limitedBuffer
	out.limit = 512
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return ""
	}
	value := strings.TrimSpace(out.String())
	if value == "" || strings.ContainsAny(value, "\x00\r\n") || !filepath.IsAbs(value) {
		return ""
	}
	return filepath.Clean(value)
}

// findQoderCLI resolves the configured executable first, otherwise common
// install locations and a controlled login-shell PATH lookup.
func findQoderCLI(ctx context.Context, c AIConfig) (string, string, error) {
	if configured := strings.TrimSpace(c.QoderCLIPath); configured != "" {
		path, err := validateQoderCLIPath(configured)
		if err != nil {
			return "", "", err
		}
		info, statErr := os.Stat(path)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return "", "", errors.New("未找到配置的 Qoder CN CLI 可执行文件，请检查安装路径")
			}
			return "", "", errors.New("无法访问配置的 Qoder CN CLI，请检查文件权限或路径")
		}
		if info.IsDir() || !qoderExecutable(path) {
			return "", "", errors.New("配置的 Qoder CN CLI 路径不是可执行文件")
		}
		return path, "configured", nil
	}
	for _, candidate := range qoderCandidatePaths() {
		if qoderExecutable(candidate) {
			return candidate, "auto", nil
		}
	}
	if path := qoderLoginShellLookup(ctx); path != "" && qoderExecutable(path) {
		return path, "auto", nil
	}
	return "", "", errors.New("未找到 Qoder CN CLI，请安装 qodercn 或在设置中填写可执行文件路径")
}

// resolveQoderCLI is used by generation; transport errors stay configuration
// errors so the adapter can surface an actionable message without fallbacks.
func resolveQoderCLI(ctx context.Context, c AIConfig) (string, error) {
	path, _, err := findQoderCLI(ctx, c)
	if err != nil {
		return "", generationError(ErrorConfiguration, err.Error())
	}
	return path, nil
}

type limitedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		return len(p), nil
	}
	room := b.limit - b.Len()
	if room > 0 {
		if len(p) > room {
			_, _ = b.Buffer.Write(p[:room])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

func qoderVersion(ctx context.Context, executable string) (string, error) {
	child, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd, err := qoderCommand(child, executable, "--version")
	if err != nil {
		return "", err
	}
	cmd.Stdin = nil
	var out limitedBuffer
	out.limit = 4096
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err = cmd.Run(); err != nil {
		return "", err
	}
	value := strings.TrimSpace(out.String())
	if index := strings.IndexAny(value, "\r\n"); index >= 0 {
		value = value[:index]
	}
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	runes := []rune(value)
	if len(runes) > 120 {
		value = string(runes[:120])
	}
	return value, nil
}

func (s *Server) qoderCLIInfo(ctx context.Context, c AIConfig) qoderCLIStatus {
	status := qoderCLIStatus{Configured: strings.TrimSpace(c.QoderCLIPath) != "", LoginCommand: "qodercn login"}
	path, source, err := findQoderCLI(ctx, c)
	if err != nil {
		status.Message = err.Error()
		return status
	}
	status.Installed = true
	status.Path = path
	status.Source = source
	if version, versionErr := qoderVersion(ctx, path); versionErr != nil {
		status.Message = "已找到 Qoder CN CLI，但无法读取版本"
	} else {
		status.Version = version
	}
	return status
}

func (s *Server) qoderCLI(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	respond(w, 200, s.qoderCLIInfo(ctx, s.aiConfig()))
}

func qoderProvider(c AIConfig, status qoderCLIStatus) Provider {
	provider := Provider{ID: "qoder", AuthMethod: "cli", Installed: status.Installed, Status: "未安装", Path: status.Path, Version: status.Version, Message: status.Message, LoginCommand: status.LoginCommand}
	switch {
	case !status.Installed:
	case capable(c, "qoder", false):
		provider.Authenticated = true
		provider.Status = "已连接"
	default:
		provider.Status = "未检测"
	}
	return provider
}
