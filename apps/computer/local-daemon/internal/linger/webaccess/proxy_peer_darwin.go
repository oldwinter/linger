package webaccess

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"golang.org/x/sys/unix"
)

func (p proxyPeer) browserArgs(ctx context.Context) []string {
	// Match the client half of this exact TCP connection.
	cmd := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-a", "-iTCP@127.0.0.1:"+strconv.Itoa(p.server), "-sTCP:ESTABLISHED", "-Fpn")
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	want := fmt.Sprintf("n127.0.0.1:%d->127.0.0.1:%d", p.client, p.server)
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
			if int(proc.Eproc.Ppid) == os.Getpid() {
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
