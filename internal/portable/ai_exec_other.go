//go:build !windows

package portable

import "os/exec"

func configureAIBackgroundCmd(_ *exec.Cmd) {}
