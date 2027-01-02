package reminder

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strconv"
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

func isSafeGitSubmoduleConfigEntry(scope, name string, sawWorktree *bool) bool {
	lowerScope := strings.ToLower(scope)
	lowerName := strings.ToLower(name)
	if strings.HasPrefix(lowerName, "filter.") {
		return false
	}
	if lowerScope == "command" {
		return true
	}
	if lowerName == "core.worktree" {
		if sawWorktree != nil {
			*sawWorktree = true
		}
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
	return streamInspectGitConfigScopeKeysWithPolicy(runCtx, cmd, isSafeGitPrecheckConfigEntry)
}

func streamInspectGitConfigScopeKeysWithPolicy(
	runCtx context.Context,
	cmd *exec.Cmd,
	entryAllowed func(scope, name string) bool,
) bool {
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
			if entries > maxGitConfigEntries || !entryAllowed(scope, name) {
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
	if lowerName == "extensions.submodulepathconfig" {
		return true
	}
	if subkey, ok := strings.CutPrefix(lowerName, "extensions."); ok {
		return !isAllowedRepoGitExtensionKey(subkey)
	}
	if strings.HasPrefix(lowerName, "include.") ||
		strings.HasPrefix(lowerName, "includeif.") ||
		strings.HasPrefix(lowerName, "filter.") ||
		strings.HasPrefix(lowerName, "hook.") ||
		strings.HasPrefix(lowerName, "mergetool.") ||
		strings.HasPrefix(lowerName, "difftool.") ||
		strings.HasPrefix(lowerName, "uploadpack.") ||
		strings.HasPrefix(lowerName, "alias.") ||
		strings.HasPrefix(lowerName, "pager.") ||
		strings.HasPrefix(lowerName, "browser.") ||
		strings.HasPrefix(lowerName, "man.") ||
		strings.HasPrefix(lowerName, "sendemail.") ||
		(strings.HasPrefix(lowerName, "diff.") &&
			(strings.HasSuffix(lowerName, ".command") ||
				strings.HasSuffix(lowerName, ".textconv") ||
				strings.HasSuffix(lowerName, ".cachetextconv"))) ||
		(strings.HasPrefix(lowerName, "merge.") &&
			(strings.HasSuffix(lowerName, ".driver") ||
				strings.HasSuffix(lowerName, ".recursive"))) ||
		(strings.HasPrefix(lowerName, "submodule.") &&
			(strings.HasSuffix(lowerName, ".ignore") ||
				strings.HasSuffix(lowerName, ".update") ||
				strings.HasSuffix(lowerName, ".gitdir"))) ||
		(strings.HasPrefix(lowerName, "credential.") && strings.HasSuffix(lowerName, ".helper")) ||
		(strings.HasPrefix(lowerName, "gpg.") && strings.HasSuffix(lowerName, ".program")) ||
		(strings.HasPrefix(lowerName, "protocol.") && strings.HasSuffix(lowerName, ".allow")) ||
		(strings.HasPrefix(lowerName, "remote.") &&
			(strings.HasSuffix(lowerName, ".uploadpack") ||
				strings.HasSuffix(lowerName, ".receivepack") ||
				strings.HasSuffix(lowerName, ".vcs") ||
				strings.HasSuffix(lowerName, ".proxy"))) {
		return true
	}
	// Single-valued keys overridden safely on every invocation by -c and
	// GIT_CONFIG_* (core.hooksPath=/dev/null, core.fsmonitor=false,
	// core.sshCommand=false, core.askPass=false, core.editor=true,
	// core.pager=cat) are intentionally not rejected here so real Husky and
	// developer repositories remain usable. Multi-valued keys like
	// core.gitProxy (first-match-wins) and command-executing/driver/attribute/
	// rename-limit/submodule keys remain blocked fail-closed.
	switch lowerName {
	case "include.path",
		"core.gitproxy",
		"core.alternaterefscommand",
		"core.alternaterefsprefixes",
		"attr.tree",
		"log.diffmerges",
		"merge.default",
		"merge.tool",
		"merge.renamelimit",
		"diff.renamelimit",
		"diff.tool",
		"blame.ignorerevsfile",
		"mailmap.file",
		"mailmap.blob",
		"diff.orderfile",
		"diff.submodule",
		"diff.ignoresubmodules",
		"status.submodulesummary",
		"submodule.recurse",
		"core.excludesfile",
		"core.attributesfile",
		"commit.template",
		"diff.external",
		"fsck.skiplist",
		"fetch.fsck.skiplist",
		"receive.fsck.skiplist",
		"transfer.fsck.skiplist",
		"core.notesref",
		"notes.displayref",
		"gpg.program",
		"gpg.openpgp.program",
		"gpg.ssh.program",
		"gpg.x509.program",
		"gpg.ssh.allowedsignersfile",
		"gpg.ssh.revocationfile",
		"gpg.ssh.defaultkeycommand",
		"credential.helper",
		"sequence.editor",
		"web.browser",
		"help.browser",
		"interactive.difffilter",
		"imap.tunnel",
		"grep.fallbacktonoindex",
		"protocol.allow",
		"http.cookiefile",
		"http.sslcainfo",
		"http.sslcert",
		"http.sslkey":
		return true
	default:
		return false
	}
}

func isAllowedRepoGitExtensionKey(subkey string) bool {
	switch subkey {
	case "objectformat",
		"refstorage",
		"worktreeconfig",
		"relativeworktrees",
		"preciousobjects",
		"noop",
		"noop-v1":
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

func gitRevListIsPureMetadata(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "rev-list" {
		return false
	}
	if hasPreDoubleDashBannedReadOnlyGitFlag(inv.subcommand, inv.subArgs) {
		return false
	}
	skipNext := false
	for _, arg := range inv.subArgs {
		if skipNext {
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "-") {
				return false
			}
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		pure, consumesNext := classifyPureMetadataGitRevListFlag(arg)
		if !pure {
			return false
		}
		if consumesNext {
			skipNext = true
		}
	}
	return !skipNext
}

func classifyPureMetadataGitRevListFlag(arg string) (pure, consumesNext bool) {
	if !strings.HasPrefix(arg, "--") {
		if arg == "-n" {
			return true, true
		}
		if strings.HasPrefix(arg, "-n") && len(arg) > 2 && isAllASCIIDigits(arg[2:]) {
			return true, false
		}
		if len(arg) > 1 && isAllASCIIDigits(arg[1:]) {
			return true, false
		}
		switch arg {
		case "-i", "-F", "-E", "-P":
			return true, false
		default:
			return false, false
		}
	}

	name, val, hasEq := strings.Cut(arg, "=")
	switch name {
	case "--count", "--reverse", "--all",
		"--first-parent", "--merges", "--no-merges",
		"--ancestry-path", "--left-right", "--left-only", "--right-only",
		"--cherry-pick", "--cherry-mark", "--cherry",
		"--boundary", "--parents", "--children",
		"--timestamp", "--header",
		"--oneline", "--abbrev-commit", "--no-abbrev-commit",
		"--regexp-ignore-case", "--fixed-strings", "--basic-regexp",
		"--extended-regexp", "--perl-regexp",
		"--invert-grep", "--all-match",
		"--do-walk", "--topo-order", "--date-order", "--author-date-order",
		"--quiet", "--no-min-parents", "--no-max-parents":
		return !hasEq, false
	case "--format":
		return hasEq, false
	case "--min-parents", "--max-parents":
		return hasEq && isValidGitSignedASCIIInt(val), false
	case "--pretty", "--branches", "--tags", "--remotes",
		"--no-walk", "--abbrev":
		return true, false
	case "--max-count", "--skip",
		"--since", "--until", "--after", "--before", "--since-as-filter",
		"--max-age", "--min-age",
		"--author", "--committer", "--grep", "--grep-reflog",
		"--date", "--encoding", "--glob", "--exclude", "--exclude-hidden":
		return true, !hasEq
	default:
		return false, false
	}
}

func isValidGitSignedASCIIInt(val string) bool {
	if val == "" {
		return false
	}
	digits := val
	if digits[0] == '-' || digits[0] == '+' {
		digits = digits[1:]
	}
	if digits == "" || !isAllASCIIDigits(digits) {
		return false
	}
	_, err := strconv.ParseInt(val, 10, 32)
	return err == nil
}

func gitShortlogIsPureMetadata(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "shortlog" {
		return false
	}
	if hasPreDoubleDashBannedReadOnlyGitFlag(inv.subcommand, inv.subArgs) {
		return false
	}
	skipNext := false
	for _, arg := range inv.subArgs {
		if skipNext {
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "-") {
				return false
			}
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		pure, consumesNext := classifyPureMetadataGitShortlogFlag(arg)
		if !pure {
			return false
		}
		if consumesNext {
			skipNext = true
		}
	}
	return !skipNext
}

func classifyPureMetadataGitShortlogFlag(arg string) (pure, consumesNext bool) {
	if !strings.HasPrefix(arg, "--") {
		if len(arg) < 2 {
			return false, false
		}
		if isAllASCIIDigits(arg[1:]) {
			return true, false
		}
		for i := 1; i < len(arg); i++ {
			switch arg[i] {
			case 's', 'n', 'e', 'c':
				continue
			case 'w':
				return isValidGitShortlogWidthSpec(arg[i+1:]), false
			default:
				return false, false
			}
		}
		return true, false
	}

	name, _, hasEq := strings.Cut(arg, "=")
	switch name {
	case "--summary", "--no-summary",
		"--numbered", "--no-numbered",
		"--email", "--no-email",
		"--committer", "--no-committer",
		"--no-group",
		"--no-merges", "--merges", "--first-parent",
		"--all", "--reverse",
		"--topo-order", "--date-order", "--author-date-order",
		"--regexp-ignore-case", "--fixed-strings", "--invert-grep", "--all-match":
		return !hasEq, false
	case "--format", "--exclude", "--exclude-hidden":
		return hasEq, false
	case "--branches", "--tags", "--remotes":
		return true, false
	case "--group", "--max-count", "--skip",
		"--since", "--until", "--after", "--before", "--since-as-filter",
		"--max-age", "--min-age",
		"--author", "--grep", "--date", "--encoding":
		return true, !hasEq
	default:
		return false, false
	}
}

func parseGitShortlogWrapSegment(seg string, defaultVal int64) (int64, bool) {
	if seg == "" {
		return defaultVal, true
	}
	digits := strings.TrimPrefix(seg, "+")
	if digits == "" || !isAllASCIIDigits(digits) {
		return 0, false
	}
	parsed, err := strconv.ParseInt(seg, 10, 32)
	if err != nil || parsed < 0 {
		return 0, false
	}
	return parsed, true
}

func isValidGitShortlogWidthSpec(spec string) bool {
	if spec == "" {
		return true
	}
	widthStr, rest, hasComma1 := strings.Cut(spec, ",")
	width, ok := parseGitShortlogWrapSegment(widthStr, 76)
	if !ok {
		return false
	}
	indent1 := int64(6)
	indent2 := int64(9)
	if hasComma1 {
		indent1Str, rest2, hasComma2 := strings.Cut(rest, ",")
		indent1, ok = parseGitShortlogWrapSegment(indent1Str, 6)
		if !ok {
			return false
		}
		if hasComma2 {
			if strings.Contains(rest2, ",") {
				return false
			}
			indent2, ok = parseGitShortlogWrapSegment(rest2, 9)
			if !ok {
				return false
			}
		}
	}
	if width != 0 && (width <= indent1 || width <= indent2) {
		return false
	}
	return true
}

func gitHistoryFlagsArePureMetadata(subArgs []string, requireExplicitNoPatch bool) bool {
	subcommand := "log"
	if requireExplicitNoPatch {
		subcommand = "show"
	}
	if hasPreDoubleDashBannedReadOnlyGitFlag(subcommand, subArgs) {
		return false
	}
	seenNoPatch := false
	skipNext := false
	for _, arg := range subArgs {
		if skipNext {
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "-") {
				return false
			}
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
	return !skipNext && (!requireExplicitNoPatch || seenNoPatch)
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

	name, val, hasEq := strings.Cut(arg, "=")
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
	case "--min-parents", "--max-parents":
		return hasEq && isValidGitSignedASCIIInt(val), false, false
	case "--format", "--pretty", "--decorate", "--branches", "--tags", "--remotes",
		"--no-walk", "--abbrev":
		return true, false, false
	case "--max-count", "--skip", "--since", "--until", "--after", "--before",
		"--since-as-filter", "--max-age", "--min-age",
		"--author", "--committer", "--grep", "--grep-reflog",
		"--date", "--encoding", "--decorate-refs", "--decorate-refs-exclude", "--glob",
		"--exclude", "--exclude-hidden":
		return true, !hasEq, false
	default:
		return false, false, false
	}
}

func gitLogFollowPathspec(inv parsedReadOnlyGitInvocation) (hasFollow bool, leadRevs []string, pathspec string, valid bool) {
	if inv.subcommand != "log" {
		return false, nil, "", false
	}
	sawFollow := false
	sawNoFollow := false
	skipNext := false
	for _, arg := range inv.subArgs {
		if skipNext {
			skipNext = false
			if strings.HasPrefix(arg, "-") {
				return true, nil, "", false
			}
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isGitSubcommandNonPathValueFlag(inv.subcommand, arg) || isGitSeparatePathValueFlag(arg) || isGitLineRangeNextArgFlag(inv.subcommand, arg) {
			skipNext = true
			continue
		}
		name, _, _ := strings.Cut(arg, "=")
		followFlag := "--follow"
		noFollowFlag := "--no-follow"
		if len(name) >= 5 && strings.HasPrefix(followFlag, name) {
			sawFollow = true
		} else if len(name) >= 7 && strings.HasPrefix(noFollowFlag, name) {
			sawNoFollow = true
		}
	}
	// Reject mixing --follow and --no-follow fail-closed so option precedence
	// can never desync rename-lineage auditing from protected exclude pathspecs.
	if sawFollow && sawNoFollow {
		return true, nil, "", false
	}
	if !sawFollow {
		return false, nil, "", false
	}
	if inv.hasDoubleDash {
		if len(inv.postDoubleDashArgs) != 1 {
			return true, nil, "", false
		}
		leadRevs = inv.preDoubleDashArgs
		pathspec = inv.postDoubleDashArgs[0]
	} else {
		if len(inv.preDoubleDashArgs) == 0 {
			return true, nil, "", false
		}
		leadRevs = inv.preDoubleDashArgs[:len(inv.preDoubleDashArgs)-1]
		pathspec = inv.preDoubleDashArgs[len(inv.preDoubleDashArgs)-1]
	}
	if pathspec == "" || pathspec != strings.TrimSpace(pathspec) || pathspec == "." || pathspec == "./" ||
		strings.HasSuffix(pathspec, "/") || strings.HasSuffix(pathspec, `\`) ||
		strings.ContainsAny(pathspec, `*?[]\`) || strings.ContainsRune(pathspec, ':') ||
		!validateGitPathOperandLexical(pathspec) {
		return true, nil, "", false
	}
	return true, leadRevs, pathspec, true
}

func gitBlameTarget(inv parsedReadOnlyGitInvocation) (leadRevs []string, pathspec string, valid bool) {
	if inv.subcommand != "blame" {
		return nil, "", false
	}
	if inv.hasDoubleDash {
		if len(inv.postDoubleDashArgs) != 1 {
			return nil, "", false
		}
		leadRevs = inv.preDoubleDashArgs
		pathspec = inv.postDoubleDashArgs[0]
	} else {
		if len(inv.preDoubleDashArgs) == 0 {
			return nil, "", false
		}
		leadRevs = inv.preDoubleDashArgs[:len(inv.preDoubleDashArgs)-1]
		pathspec = inv.preDoubleDashArgs[len(inv.preDoubleDashArgs)-1]
	}
	if pathspec == "" || pathspec != strings.TrimSpace(pathspec) || pathspec == "." || pathspec == "./" ||
		strings.HasSuffix(pathspec, "/") || strings.HasSuffix(pathspec, `\`) ||
		strings.ContainsAny(pathspec, `*?[]\`) || strings.ContainsRune(pathspec, ':') ||
		!validateGitPathOperandLexical(pathspec) {
		return nil, "", false
	}
	return leadRevs, pathspec, true
}

func isBannedGitShowOrBlameLongFlag(subcommand, flagName string) bool {
	if flagName == "--all" || flagName == "--merge" {
		return true
	}
	for _, spec := range []struct {
		full   string
		minLen int
	}{
		{"--branches", 5},
		{"--tags", 4},
		{"--remotes", 5},
		{"--glob", 4},
		{"--reflog", 5},
		{"--walk-reflogs", 4},
		{"--alternate-refs", 5},
		{"--default", 5},
		{"--bisect", 5},
		{"--bisect-vars", 5},
		{"--bisect-all", 5},
		{"--stdin", 5},
	} {
		if isGitLongFlagPrefix(spec.full, flagName, spec.minLen) {
			return true
		}
	}
	if subcommand == "blame" {
		for _, spec := range []struct {
			full   string
			minLen int
		}{
			{"--find-copies", 8},
			{"--find-copies-harder", 14},
			{"--find-renames", 8},
			{"--break-rewrites", 7},
			{"--reverse", 5},
		} {
			if isGitLongFlagPrefix(spec.full, flagName, spec.minLen) {
				return true
			}
		}
	}
	return false
}
