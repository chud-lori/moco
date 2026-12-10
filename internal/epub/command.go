package epub

import (
	"context"
	"os/exec"
	"time"
)

// ConverterTimeout caps one external converter run, kept under the 300s nginx proxy timeout.
const ConverterTimeout = 3 * time.Minute

// ConverterCommand builds a command that is killed with its whole process group on timeout or ctx end.
func ConverterCommand(ctx context.Context, bin string, args ...string) (*exec.Cmd, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(ctx, ConverterTimeout)
	cmd := exec.CommandContext(ctx, bin, args...)
	killProcessGroupOnCancel(cmd)
	cmd.WaitDelay = 5 * time.Second
	return cmd, cancel
}
