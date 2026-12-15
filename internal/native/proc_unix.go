//go:build !windows

package native

import (
	"os/exec"
	"syscall"
)

// configureChild puts the sidecar in its own process group so a stop reaches
// Bun and the opencode grandchild it spawns for identity capture.
func configureChild(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// signalGroup sends SIGTERM (force=false) or SIGKILL (force=true) to the
// child's whole process group.
func signalGroup(pid int, force bool) error {
	sig := syscall.SIGTERM
	if force {
		sig = syscall.SIGKILL
	}
	return syscall.Kill(-pid, sig)
}
