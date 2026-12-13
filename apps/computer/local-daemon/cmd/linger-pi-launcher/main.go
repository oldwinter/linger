// Command linger-pi-launcher runs the bundled Pi CLI on the sibling Node
// runtime without going through a shell.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winprocess"
)

const launcherName = "linger bundled pi"

type piTarget struct {
	node  string
	entry string
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func nodeBinaryName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

func stagedRuntimeHome(toolsDir string) string {
	parent := filepath.Dir(toolsDir)
	if filepath.Base(parent) != "computer-tools" {
		return ""
	}
	runtimeDir := filepath.Dir(parent)
	if filepath.Base(runtimeDir) != "runtime" {
		return ""
	}
	storeDir := filepath.Dir(runtimeDir)
	if filepath.Base(storeDir) != "store" {
		return ""
	}
	return filepath.Dir(storeDir)
}

func resolveStagedHomeNode(toolsDir, nodeName string) string {
	home := stagedRuntimeHome(toolsDir)
	if home == "" {
		return ""
	}
	desktopNodeRoot := filepath.Join(home, "desktop", "node")
	if entries, err := os.ReadDir(desktopNodeRoot); err == nil {
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() {
				names = append(names, entry.Name())
			}
		}
		sort.Sort(sort.Reverse(sort.StringSlice(names)))
		for _, name := range names {
			for _, candidate := range []string{
				filepath.Join(desktopNodeRoot, name, "bin", nodeName),
				filepath.Join(desktopNodeRoot, name, nodeName),
			} {
				if isRegularFile(candidate) {
					return candidate
				}
			}
		}
	}
	stagedNodeRoot := filepath.Join(home, "store", "runtime", "node")
	if entries, err := os.ReadDir(stagedNodeRoot); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() || strings.Contains(entry.Name(), ".staging-") {
				continue
			}
			for _, candidate := range []string{
				filepath.Join(stagedNodeRoot, entry.Name(), nodeName),
				filepath.Join(stagedNodeRoot, entry.Name(), "bin", nodeName),
			} {
				if isRegularFile(candidate) {
					return candidate
				}
			}
		}
	}
	return ""
}

func resolvePiTarget(executable string) (piTarget, error) {
	if resolved, err := filepath.EvalSymlinks(executable); err == nil {
		executable = resolved
	} else {
		executable = filepath.Clean(executable)
	}
	tools := filepath.Dir(filepath.Dir(executable))
	entry := filepath.Join(tools, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")
	if !isRegularFile(entry) {
		return piTarget{}, fmt.Errorf("%s: cli entrypoint not found at %s", launcherName, entry)
	}
	nodeName := nodeBinaryName()
	if rawToolsNode, ok := os.LookupEnv("LINGER_TOOLS_NODE_PATH"); ok {
		if toolsNode := strings.TrimSpace(rawToolsNode); toolsNode != "" && filepath.IsAbs(toolsNode) && isRegularFile(toolsNode) {
			return piTarget{node: filepath.Clean(toolsNode), entry: entry}, nil
		}
	}
	candidates := []string{
		filepath.Join(filepath.Dir(filepath.Dir(tools)), "runtime", "bin", nodeName),
		filepath.Join(filepath.Dir(tools), "runtime", "bin", nodeName),
	}
	for _, candidate := range candidates {
		if isRegularFile(candidate) {
			return piTarget{node: candidate, entry: entry}, nil
		}
	}
	if stagedNode := resolveStagedHomeNode(tools, nodeName); stagedNode != "" {
		return piTarget{node: stagedNode, entry: entry}, nil
	}
	return piTarget{}, fmt.Errorf("%s: runtime/bin/%s not found", launcherName, nodeName)
}

func run(executable string, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	target, err := resolvePiTarget(executable)
	if err != nil {
		return err
	}
	argv := make([]string, 0, 1+len(args))
	argv = append(argv, target.entry)
	argv = append(argv, args...)
	cmd := exec.Command(target.node, argv...)
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return winprocess.RunInKillOnCloseJob(cmd)
}

func main() {
	executable, err := os.Executable()
	if err == nil {
		err = run(executable, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	}
	if err == nil {
		return
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() >= 0 {
		os.Exit(exitErr.ExitCode())
	}
	_, _ = fmt.Fprintln(os.Stderr, err.Error())
	os.Exit(127)
}
