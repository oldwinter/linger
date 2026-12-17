//go:build darwin

package webaccess

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"golang.org/x/sys/unix"
)

//go:embed read_window_darwin.jxa
var readWindowDarwinScript string

func darwinAccessibilityTrusted(env []string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e",
		`ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "1" : "0";`)
	process.Prepare(cmd)
	cmd.Env = stripProxyEnv(env)
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) == "1"
}

func checkDesktopAvailable(env []string) error {
	if err := localtools.DesktopSessionReady(); err != nil {
		return fmt.Errorf("%w: %w", ErrDesktopUnavailable, err)
	}
	if !darwinAccessibilityTrusted(env) {
		return fmt.Errorf("%w: macOS Accessibility permission is not granted", ErrDesktopUnavailable)
	}
	return nil
}

func macAppBundlePath(executable string) string {
	idx := strings.Index(executable, ".app/")
	if idx < 0 {
		return ""
	}
	return executable[:idx+4]
}

const darwinProcZombie = 5

func findBrowserPID(ctx context.Context, executable, profileDir string) (int, error) {
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return 0, fmt.Errorf("inspect running macOS browser processes: %w", err)
	}
	ownUID := uint32(os.Getuid())
	bundle := macAppBundlePath(executable)
	for i := range procs {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		kp := &procs[i]
		pid := int(kp.Proc.P_pid)
		if pid <= 1 || kp.Proc.P_stat == darwinProcZombie || kp.Eproc.Ucred.Uid != ownUID {
			continue
		}
		raw, err := unix.SysctlRaw("kern.procargs2", pid)
		if err != nil || len(raw) < 4 {
			continue
		}
		if matchesBrowserProcessArgs(parseDarwinProcArgs(raw), executable, bundle, profileDir) {
			return pid, nil
		}
	}
	return 0, nil
}

// parseDarwinProcArgs extracts argv from a sysctl(kern.procargs2, pid) buffer:
// [int32 argc][exec_path\0][\0 padding][argc NUL-terminated args][envp...]
func parseDarwinProcArgs(raw []byte) []string {
	if len(raw) < 4 {
		return nil
	}
	argc := int(int32(binary.LittleEndian.Uint32(raw[:4])))
	if argc <= 0 || argc > 1<<16 {
		return nil
	}
	pos := 4
	endExec := bytes.IndexByte(raw[pos:], 0)
	if endExec < 0 {
		return nil
	}
	pos += endExec + 1
	for pos < len(raw) && raw[pos] == 0 {
		pos++
	}
	args := make([]string, 0, argc)
	for i := 0; i < argc && pos < len(raw); i++ {
		idx := bytes.IndexByte(raw[pos:], 0)
		if idx < 0 {
			args = append(args, string(raw[pos:]))
			break
		}
		args = append(args, string(raw[pos:pos+idx]))
		pos += idx + 1
	}
	return args
}

func matchesAnonymousBrowserProfile(args []string, profileFlag string) bool {
	matchedProfile := false
	for _, arg := range args {
		if strings.Contains(arg, "--type=") {
			return false
		}
		if strings.Contains(arg, profileFlag) {
			matchedProfile = true
		}
	}
	return matchedProfile
}

func matchesBrowserProcessArgs(args []string, executable, bundle, profileDir string) bool {
	if profileDir != "" {
		return matchesAnonymousBrowserProfile(args, "--user-data-dir="+profileDir)
	}
	if len(args) == 0 {
		return false
	}
	for _, arg := range args {
		if strings.Contains(arg, "--type=") || strings.Contains(arg, "--user-data-dir=") {
			return false
		}
	}
	joined := strings.Join(args, " ")
	if executable != "" && strings.HasPrefix(joined, executable) {
		return true
	}
	return bundle != "" && strings.Contains(joined, bundle+"/Contents/MacOS/")
}

func snapshotDarwinWindowIDs(ctx context.Context, pid int, env []string) (string, error) {
	if pid <= 0 {
		return "", nil
	}
	snapCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(snapCtx, "/usr/bin/osascript", "-l", "JavaScript", "-", strconv.Itoa(pid), "list")
	process.Prepare(cmd)
	cmd.Env = env
	cmd.Stdin = strings.NewReader(readWindowDarwinScript)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("snapshot existing macOS browser windows: %w", err)
	}
	var decoded struct {
		OK        bool     `json:"ok"`
		Code      string   `json:"code"`
		Error     string   `json:"error"`
		WindowIDs []string `json:"window_ids"`
	}
	if err := json.Unmarshal(out, &decoded); err != nil {
		return "", fmt.Errorf("decode macOS browser window snapshot: %w", err)
	}
	if !decoded.OK {
		if decoded.Code == "desktop_unavailable" {
			return "", fmt.Errorf("%w: %s", ErrDesktopUnavailable, decoded.Error)
		}
		return "", fmt.Errorf("snapshot existing macOS browser windows failed: %s", decoded.Error)
	}
	return strings.Join(decoded.WindowIDs, ","), nil
}

func launchDarwinEverydayBrowser(ctx context.Context, executable, bundle string, args, env []string) error {
	if bundle != "" {
		openArgs := append([]string{"-g", "-n", "-a", bundle, "--args"}, args...)
		openCmd := exec.CommandContext(ctx, "/usr/bin/open", openArgs...)
		process.Prepare(openCmd)
		openCmd.Env = env
		if out, err := openCmd.CombinedOutput(); err != nil {
			return fmt.Errorf("launch macOS zero-CDP browser: %s: %w", strings.TrimSpace(string(out)), err)
		}
		return nil
	}
	directCmd := exec.Command(executable, args...)
	process.PrepareForeground(directCmd)
	directCmd.Env = env
	if err := directCmd.Start(); err != nil {
		return fmt.Errorf("launch macOS zero-CDP browser: %w", err)
	}
	go func() { _ = directCmd.Wait() }()
	return nil
}

// waitDarwinEverydayBrowserSettle starts the everyday browser without a target
// URL and waits until its restored windows settle so every user window is
// captured in the exclusion set before CH4 opens its own --new-window.
func waitDarwinEverydayBrowserSettle(ctx context.Context, executable, bundle string, baseArgs, env []string) (int, string, error) {
	if err := launchDarwinEverydayBrowser(ctx, executable, bundle, baseArgs, env); err != nil {
		return 0, "", err
	}
	deadline := time.Now().Add(everydayBrowserColdStartWait)
	lastIDs := ""
	stableSince := time.Time{}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return 0, "", ctx.Err()
		}
		pid, err := findBrowserPID(ctx, executable, "")
		if err != nil {
			return 0, "", err
		}
		if pid > 0 {
			ids, snapErr := snapshotDarwinWindowIDs(ctx, pid, env)
			if snapErr == nil {
				if stableSince.IsZero() || ids != lastIDs {
					lastIDs = ids
					stableSince = time.Now()
				} else if (ids != "" && time.Since(stableSince) >= everydayBrowserSettle) ||
					(ids == "" && time.Since(stableSince) >= everydayBrowserEmptySettle) {
					return pid, ids, nil
				}
			}
		}
		if err := sleepWithContext(ctx, 200*time.Millisecond); err != nil {
			return 0, "", err
		}
	}
	return 0, "", errors.New("macOS everyday browser did not finish restoring windows before timeout")
}

func (w windowLaunch) read(ctx context.Context) (windowSnapshot, error) {
	cleanEnv := stripProxyEnv(w.env)
	bundle := macAppBundlePath(w.executable)

	existingPID := 0
	excludeWindowIDs := ""
	if w.keepExisting {
		var findErr error
		existingPID, findErr = findBrowserPID(ctx, w.executable, w.profileDir)
		if findErr != nil {
			return windowSnapshot{}, findErr
		}
		if existingPID > 0 {
			var snapErr error
			excludeWindowIDs, snapErr = snapshotDarwinWindowIDs(ctx, existingPID, cleanEnv)
			if snapErr != nil {
				return windowSnapshot{}, snapErr
			}
		} else {
			var settleErr error
			existingPID, excludeWindowIDs, settleErr = waitDarwinEverydayBrowserSettle(ctx, w.executable, bundle, w.coldStartArgs, cleanEnv)
			if settleErr != nil {
				return windowSnapshot{}, settleErr
			}
		}
	}

	pid := existingPID
	// Anonymous browsers must remain our direct children for proxy authorization.
	if w.keepExisting {
		if err := launchDarwinEverydayBrowser(ctx, w.executable, bundle, w.args, cleanEnv); err != nil {
			return windowSnapshot{}, err
		}
	} else {
		directCmd := exec.Command(w.executable, w.args...)
		directCmd.Env = cleanEnv
		procCtx, stopBrowser := context.WithCancel(context.Background())
		var browserErr error
		browserDone := make(chan struct{})
		go func() {
			browserErr = process.RunWindowed(procCtx, directCmd, time.Second)
			close(browserDone)
		}()
		defer func() {
			stopBrowser()
			select {
			case <-browserDone:
			case <-time.After(5 * time.Second):
			}
		}()

		select {
		case <-browserDone:
			return windowSnapshot{}, formatEarlyBrowserExitError("macOS", browserErr)
		case <-time.After(250 * time.Millisecond):
		case <-ctx.Done():
			return windowSnapshot{}, ctx.Err()
		}
	}

	waitDeadline := time.Now().Add(8 * time.Second)
	for pid == 0 && time.Now().Before(waitDeadline) {
		if ctx.Err() != nil {
			return windowSnapshot{}, ctx.Err()
		}
		pid, _ = findBrowserPID(ctx, w.executable, w.profileDir)
		if pid == 0 {
			time.Sleep(150 * time.Millisecond)
		}
	}
	if pid == 0 {
		return windowSnapshot{}, errors.New("macOS zero-CDP browser process did not appear")
	}

	budgetStr, serpFlag := windowReaderBudget(ctx, w.isSERP)
	closeFlag := "0"
	if w.keepExisting {
		closeFlag = "1"
	}
	readerCmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-",
		strconv.Itoa(pid), budgetStr, serpFlag, excludeWindowIDs, closeFlag, windowTarget(w.targetURL))
	process.Prepare(readerCmd)
	readerCmd.Env = cleanEnv
	readerCmd.Stdin = strings.NewReader(readWindowDarwinScript)
	output, err := readerCmd.Output()
	if err != nil {
		return windowSnapshot{}, formatWindowReaderExecError("macOS", err)
	}
	return decodeWindowReaderOutput("macOS", output)
}
