package webaccess

import (
	"context"
	"fmt"
	"os/exec"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"golang.org/x/sys/windows"
)

func browserPeerArgs(ctx context.Context, client, server, daemon int) []string {
	// Only numeric socket coordinates and our PID enter the script.
	script := fmt.Sprintf(`
 $ErrorActionPreference = 'Stop'
 $owner = (Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -LocalPort %d -RemotePort %d).OwningProcess
 for ($i=0; $i -lt 8 -and $owner -gt 0; $i++) {
   $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
   if ($proc.ParentProcessId -eq %d) {
     [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
     [Console]::Write($proc.CommandLine)
     break
   }
   $owner = $proc.ParentProcessId
 }`, client, server, daemon)
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		return nil
	}
	args, _ := windows.DecomposeCommandLine(strings.TrimSpace(string(out)))
	return args
}
