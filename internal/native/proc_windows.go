//go:build windows

package native

import (
	"os/exec"
	"strconv"
	"syscall"
)

// configureChild starts the sidecar in its own process group. Windows has no
// signal-to-group call; the group exists so taskkill can address the tree by
// the root PID without touching this process.
func configureChild(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP}
}

// signalGroup terminates the child and every descendant. Bun runs the opencode
// capture as a grandchild, and Go's Process.Kill only reaches Bun, so the tree
// is closed with taskkill /T. Without /F, taskkill asks processes to close
// first; callers escalate to /F after their grace period.
func signalGroup(pid int, force bool) error {
	args := []string{"/PID", strconv.Itoa(pid), "/T"}
	if force {
		args = append(args, "/F")
	}
	cmd := exec.Command("taskkill", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run()
}
