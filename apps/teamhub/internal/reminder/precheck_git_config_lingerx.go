package reminder

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
)

const (
	maxGitConfigStreamBytes = 4 << 20
	maxGitConfigTokenBytes  = 16 << 10
	maxGitConfigEntries     = 65536
)

func isSafeGitPrecheckConfigEntry(scope, name string) bool {
	lowerScope := strings.ToLower(scope)
	lowerName := strings.ToLower(name)
	if strings.HasPrefix(lowerName, "filter.") || lowerName == "core.worktree" {
		return false
	}
	if lowerScope == "command" {
		return true
	}
	return !isBlockedRepoGitConfigKey(lowerName)
}

func runGitLocalConfigRepoCheck(runCtx context.Context, cmd *exec.Cmd) bool {
	r, w, err := os.Pipe()
	if err != nil {
		return false
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	cmd.Stdin = nil
	cmd.Stdout = w
	devNull, nullErr := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if nullErr == nil {
		defer func() { _ = devNull.Close() }()
		cmd.Stderr = devNull
	} else {
		cmd.Stderr = nil
	}

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return false
	}
	_ = w.Close()

	withinLimit := true
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		n, copyErr := io.CopyN(io.Discard, r, maxGitConfigStreamBytes+1)
		if copyErr != nil && !errors.Is(copyErr, io.EOF) {
			withinLimit = false
			closeRead()
			return
		}
		if n > maxGitConfigStreamBytes {
			withinLimit = false
			closeRead()
		}
	}()

	type waitOutcome struct {
		err error
	}
	waitDone := make(chan waitOutcome, 1)
	go func() {
		waitDone <- waitOutcome{err: cmd.Wait()}
	}()

	select {
	case res := <-waitDone:
		<-drainDone
		return res.err == nil && withinLimit
	case <-runCtx.Done():
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-drainDone
		return false
	}
}

func readBoundedNulToken(reader *bufio.Reader, totalBytes *int64) (tok string, eof, ok bool) {
	var buf []byte
	for {
		b, err := reader.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) && len(buf) == 0 {
				return "", true, true
			}
			return "", false, false
		}
		*totalBytes++
		if *totalBytes > maxGitConfigStreamBytes {
			return "", false, false
		}
		if b == 0 {
			return string(buf), false, true
		}
		if len(buf) >= maxGitConfigTokenBytes {
			return "", false, false
		}
		buf = append(buf, b)
	}
}

func streamInspectGitConfigScopeKeys(runCtx context.Context, cmd *exec.Cmd) bool {
	r, w, err := os.Pipe()
	if err != nil {
		return false
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	cmd.Stdin = nil
	cmd.Stdout = w
	devNull, nullErr := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if nullErr == nil {
		defer func() { _ = devNull.Close() }()
		cmd.Stderr = devNull
	} else {
		cmd.Stderr = nil
	}

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return false
	}
	_ = w.Close()

	scanSafe := true
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		reader := bufio.NewReaderSize(r, 32<<10)
		var totalBytes int64
		entries := 0
		for {
			scope, eof, ok := readBoundedNulToken(reader, &totalBytes)
			if !ok {
				scanSafe = false
				closeRead()
				return
			}
			if eof {
				return
			}
			name, nameEOF, nameOK := readBoundedNulToken(reader, &totalBytes)
			if !nameOK || nameEOF {
				scanSafe = false
				closeRead()
				return
			}
			entries++
			if entries > maxGitConfigEntries || !isSafeGitPrecheckConfigEntry(scope, name) {
				scanSafe = false
				closeRead()
				return
			}
		}
	}()

	type waitOutcome struct {
		err error
	}
	waitDone := make(chan waitOutcome, 1)
	go func() {
		waitDone <- waitOutcome{err: cmd.Wait()}
	}()

	select {
	case res := <-waitDone:
		<-scanDone
		return res.err == nil && scanSafe
	case <-runCtx.Done():
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-scanDone
		return false
	}
}

func isBlockedRepoGitConfigKey(lowerName string) bool {
	if strings.HasPrefix(lowerName, "includeif.") ||
		(strings.HasPrefix(lowerName, "credential.") && strings.HasSuffix(lowerName, ".helper")) ||
		(strings.HasPrefix(lowerName, "remote.") && (strings.HasSuffix(lowerName, ".uploadpack") || strings.HasSuffix(lowerName, ".receivepack"))) {
		return true
	}
	// Single-valued keys overridden safely on every invocation by -c and
	// GIT_CONFIG_* (core.hooksPath=/dev/null, core.fsmonitor=false,
	// core.sshCommand=false, core.askPass=false, core.gitProxy=false,
	// core.editor=true) are intentionally not rejected here so real Husky and
	// developer repositories remain usable.
	switch lowerName {
	case "include.path",
		"blame.ignorerevsfile",
		"mailmap.file",
		"mailmap.blob",
		"diff.orderfile",
		"core.excludesfile",
		"core.attributesfile",
		"commit.template",
		"diff.external",
		"fsck.skiplist",
		"gpg.program",
		"gpg.ssh.program",
		"gpg.x509.program",
		"credential.helper",
		"http.cookiefile",
		"http.sslcainfo",
		"http.sslcert",
		"http.sslkey":
		return true
	default:
		return false
	}
}

func gitLogIsPureMetadata(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "log" || len(inv.lineRangeSpecs) > 0 {
		return false
	}
	return gitHistoryFlagsArePureMetadata(inv.subArgs, false)
}

func gitShowIsPureMetadataNoPatch(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "show" || len(inv.lineRangeSpecs) > 0 {
		return false
	}
	return gitHistoryFlagsArePureMetadata(inv.subArgs, true)
}

func gitHistoryFlagsArePureMetadata(subArgs []string, requireExplicitNoPatch bool) bool {
	seenNoPatch := false
	skipNext := false
	for _, arg := range subArgs {
		if skipNext {
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		pure, consumesNext, isNoPatch := classifyPureMetadataGitHistoryFlag(arg)
		if !pure {
			return false
		}
		if isNoPatch {
			seenNoPatch = true
		}
		if consumesNext {
			skipNext = true
		}
	}
	return !requireExplicitNoPatch || seenNoPatch
}

func classifyPureMetadataGitHistoryFlag(arg string) (pure, consumesNext, isNoPatch bool) {
	if !strings.HasPrefix(arg, "--") {
		if arg == "-n" {
			return true, true, false
		}
		if strings.HasPrefix(arg, "-n") && len(arg) > 2 && isAllASCIIDigits(arg[2:]) {
			return true, false, false
		}
		if len(arg) > 1 && isAllASCIIDigits(arg[1:]) {
			return true, false, false
		}
		switch arg {
		case "-s":
			return true, false, true
		case "-i", "-F", "-E", "-P":
			return true, false, false
		default:
			return false, false, false
		}
	}

	name, _, hasEq := strings.Cut(arg, "=")
	switch name {
	case "--no-patch":
		return !hasEq, false, true
	case "--oneline", "--abbrev-commit", "--no-abbrev-commit",
		"--no-decorate", "--graph", "--all",
		"--first-parent", "--merges", "--no-merges",
		"--reverse", "--topo-order", "--date-order", "--author-date-order",
		"--parents", "--children", "--left-right", "--left-only", "--right-only",
		"--cherry", "--cherry-mark", "--cherry-pick", "--boundary",
		"--ancestry-path", "--simplify-by-decoration", "--do-walk",
		"--quiet", "--no-notes", "--all-match", "--invert-grep",
		"--regexp-ignore-case", "--basic-regexp", "--extended-regexp",
		"--fixed-strings", "--perl-regexp", "--show-linear-break":
		return !hasEq, false, false
	case "--format", "--pretty", "--decorate", "--branches", "--tags", "--remotes",
		"--min-parents", "--max-parents", "--no-walk", "--abbrev":
		return true, false, false
	case "--max-count", "--skip", "--since", "--until", "--after", "--before",
		"--since-as-filter", "--max-age", "--min-age",
		"--author", "--committer", "--grep", "--grep-reflog",
		"--date", "--encoding", "--decorate-refs", "--decorate-refs-exclude", "--glob":
		return true, !hasEq, false
	default:
		return false, false, false
	}
}

func gitLogFollowPathspec(inv parsedReadOnlyGitInvocation) (hasFollow bool, pathspec string, valid bool) {
	if inv.subcommand != "log" {
		return false, "", false
	}
	skipNext := false
	for _, arg := range inv.subArgs {
		if skipNext {
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isGitLogNonPathValueFlag(arg) || isGitSeparatePathValueFlag(arg) || arg == "-L" {
			skipNext = true
			continue
		}
		name, _, hasEq := strings.Cut(arg, "=")
		followFlag := "--follow"
		if !hasEq && len(name) >= 5 && strings.HasPrefix(followFlag, name) {
			hasFollow = true
		}
	}
	if !hasFollow {
		return false, "", false
	}
	if inv.hasDoubleDash {
		if len(inv.postDoubleDashArgs) != 1 {
			return true, "", false
		}
		pathspec = inv.postDoubleDashArgs[0]
	} else {
		if len(inv.preDoubleDashArgs) != 1 {
			return true, "", false
		}
		pathspec = inv.preDoubleDashArgs[0]
	}
	trimmed := strings.TrimSpace(pathspec)
	if trimmed == "" || trimmed == "." || trimmed == "./" || strings.HasSuffix(trimmed, "/") ||
		strings.ContainsAny(trimmed, `*?[]\`) || strings.ContainsRune(trimmed, ':') {
		return true, "", false
	}
	return true, trimmed, true
}
