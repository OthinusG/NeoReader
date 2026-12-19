//go:build !windows

package neoread

import (
	"context"
	"os/exec"
)

func qoderCommand(ctx context.Context, executable string, args ...string) (*exec.Cmd, error) {
	return exec.CommandContext(ctx, executable, args...), nil
}
