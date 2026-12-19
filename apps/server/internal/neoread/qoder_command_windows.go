//go:build windows

package neoread

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func qoderBatchSafe(values ...string) error {
	for _, value := range values {
		if strings.ContainsAny(value, "\"%\r\n\x00") {
			return errors.New("Qoder CN CLI 命令参数包含不支持的字符")
		}
	}
	return nil
}

func qoderCommand(ctx context.Context, executable string, args ...string) (*exec.Cmd, error) {
	switch strings.ToLower(filepath.Ext(executable)) {
	case ".cmd", ".bat":
		if err := qoderBatchSafe(append([]string{executable}, args...)...); err != nil {
			return nil, err
		}
		comspec := os.Getenv("ComSpec")
		if comspec == "" {
			comspec = "cmd.exe"
		}
		parts := append([]string{executable}, args...)
		for i := range parts {
			parts[i] = `"` + parts[i] + `"`
		}
		line := `"` + comspec + `" /d /s /c "` + strings.Join(parts, " ") + `"`
		cmd := exec.CommandContext(ctx, comspec)
		cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: line, HideWindow: true}
		return cmd, nil
	}
	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd, nil
}
