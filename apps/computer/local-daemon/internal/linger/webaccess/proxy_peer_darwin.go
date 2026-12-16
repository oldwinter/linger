package webaccess

import (
	"context"
	"fmt"
	"os/exec"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func browserPeerArgs(ctx context.Context, client, server, daemon int) []string {
	// Match the client half of this exact TCP connection.
	out, err := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-a", "-iTCP@127.0.0.1:"+strconv.Itoa(server), "-sTCP:ESTABLISHED", "-Fpn").Output()
	if err != nil {
		return nil
	}
	want := fmt.Sprintf("n127.0.0.1:%d->127.0.0.1:%d", client, server)
	pid := 0
	for line := range strings.SplitSeq(string(out), "\n") {
		if strings.HasPrefix(line, "p") {
			pid, _ = strconv.Atoi(line[1:])
		}
		if line != want {
			continue
		}
		for depth := 0; pid > 1 && depth < 8; depth++ {
			proc, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
			if err != nil {
				return nil
			}
			if int(proc.Eproc.Ppid) == daemon {
				raw, err := unix.SysctlRaw("kern.procargs2", pid)
				if err != nil {
					return nil
				}
				return parseDarwinProcArgs(raw)
			}
			pid = int(proc.Eproc.Ppid)
		}
		return nil
	}
	return nil
}
