//go:build !unix

package epub

import "os/exec"

func killProcessGroupOnCancel(*exec.Cmd) {}
