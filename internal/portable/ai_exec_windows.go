//go:build windows

package portable

import (
	"os/exec"
	"syscall"
)

func configureAIBackgroundCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow: true,
	}
}
