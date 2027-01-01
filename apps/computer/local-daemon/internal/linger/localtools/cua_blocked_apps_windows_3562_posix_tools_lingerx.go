package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// parsePosixEnvOptionValue unwraps quote-wrapped option values (e.g.
// `'BASH_ENV=/tmp/evil.sh'`, `"BASH_ENV"=/tmp/evil.sh`) and extracts a
// `NAME=VAL` binding, flagging dynamic `$` expansion fail-closed. When
// highRiskOnly is true (used for `strace`/`ltrace` `-e` filter expressions),
// only high-risk runtime / GIT_* / FD-path assignments are returned so benign
// filters such as `strace -e trace=open ls` and `ltrace -e malloc ls` remain
// zero-FP.
func parsePosixEnvOptionValue(raw string, highRiskOnly bool) (binding posixEnvBinding, hasBind bool, isDyn bool) {
	cleaned := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if cleaned == "" {
		return posixEnvBinding{}, false, false
	}
	if !highRiskOnly && hasPosixDollarRef(cleaned) {
		return posixEnvBinding{}, false, true
	}
	if eq := strings.IndexByte(cleaned, '='); eq > 0 {
		lhs := unwrapMatchingQuotes(strings.TrimSpace(cleaned[:eq]))
		rhs := unwrapMatchingQuotes(strings.TrimSpace(cleaned[eq+1:]))
		if isValidPosixVarName(lhs) || isPosixBashFuncEnvName(lhs) {
			if highRiskOnly && !isHighRiskPosixRuntimeEnvVar(lhs) && !strings.HasPrefix(lhs, "GIT_") && !isPosixFDOrStdinDevicePath(rhs) {
				return posixEnvBinding{}, false, false
			}
			if hasPosixDollarRef(rhs) {
				return posixEnvBinding{}, false, true
			}
			return posixEnvBinding{name: lhs, val: rhs}, true, false
		}
	}
	return posixEnvBinding{}, false, false
}

// skipPosix3562WrapperPrefix skips Linux transparent command wrappers added in
// issue #3562 (`strace`, `ltrace`, `fakeroot`, `unshare`, `nsenter`, `rlwrap`,
// `doas`, `pkexec`, `chroot`) along with their flags and option values.
func skipPosix3562WrapperPrefix(argv []string, idx int) (int, bool) {
	nextIdx, _, _, matched := parsePosix3562WrapperPrefix(argv, idx, 0, false, false)
	return nextIdx, matched
}

// parsePosix3562WrapperPrefix parses transparent POSIX wrapper prefixes in one
// pass, returning the unwrapped command index AND any env bindings or extra
// command/library-injection candidates carried in wrapper options (`strace`
// `-E`/`--env`/`-e`, `ltrace` `-E`/`--env`/`-e`/`-F`, `rlwrap` `-z`/`--filter`,
// `fakeroot` `-l`/`-f`, `unshare` `--load-interp`, `nsenter`, `doas`, `pkexec`,
// `chroot`).
func parsePosix3562WrapperPrefix(argv []string, idx, depth int, allowTailFallback, inspectExtras bool) (nextIdx int, envBindings []posixEnvBinding, extraCands []*permission.Desktop, matched bool) {
	if idx >= len(argv) {
		return idx, nil, nil, false
	}
	base := asciiLowerString(normalizeWindowsLauncherBase(strings.TrimSpace(argv[idx])))
	switch base {
	case "strace":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if eq := strings.IndexByte(t, '='); eq > 0 {
					flagName := t[:eq]
					val := t[eq+1:]
					if inspectExtras && (flagName == "--env" || flagName == "--trace") {
						if b, ok, dyn := parsePosixEnvOptionValue(val, flagName != "--env"); dyn {
							extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX strace env option"))
						} else if ok {
							envBindings = append(envBindings, b)
						}
					}
					idx++
					continue
				}
				switch t {
				case "--env", "--trace":
					if idx+1 < len(argv) {
						if inspectExtras {
							if b, ok, dyn := parsePosixEnvOptionValue(argv[idx+1], t != "--env"); dyn {
								extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX strace env option"))
							} else if ok {
								envBindings = append(envBindings, b)
							}
						}
						idx += 2
						continue
					}
				case "--output", "--attach", "--user", "--string-limit",
					"--trace-path", "--sort-by", "--summary-sort-by", "--columns",
					"--summary-columns", "--summary-syscall-overhead", "--inject",
					"--fault", "--status", "--signal", "--argv0", "--read", "--write",
					"--abbrev", "--verbose", "--raw", "--quiet", "--silence",
					"--detach-on", "--interruptible", "--const-print-style", "--syscall-limit":
					if idx+1 < len(argv) {
						idx += 2
						continue
					}
				}
				idx++
				continue
			}
			takesNext := false
			var envOptChar byte
			var attachedVal string
			for j := 1; j < len(t); j++ {
				ch := t[j]
				if strings.IndexByte("abeEIoOpPsSuUX", ch) >= 0 {
					if ch == 'E' || ch == 'e' {
						envOptChar = ch
					}
					if j+1 < len(t) {
						attachedVal = t[j+1:]
					} else {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				attachedVal = argv[idx]
				idx++
			}
			if inspectExtras && envOptChar != 0 && attachedVal != "" {
				if b, ok, dyn := parsePosixEnvOptionValue(attachedVal, envOptChar != 'E'); dyn {
					extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX strace env option"))
				} else if ok {
					envBindings = append(envBindings, b)
				}
			}
		}
		return idx, envBindings, extraCands, true
	case "ltrace":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if eq := strings.IndexByte(t, '='); eq > 0 {
					flagName := t[:eq]
					val := t[eq+1:]
					if inspectExtras {
						switch flagName {
						case "--env", "--eval":
							if b, ok, dyn := parsePosixEnvOptionValue(val, flagName != "--env"); dyn {
								extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace env option"))
							} else if ok {
								envBindings = append(envBindings, b)
							}
						case "--config":
							if isPosixFDOrStdinDevicePath(val) || hasPosixDollarRef(val) {
								extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace config option"))
							}
						}
					}
					idx++
					continue
				}
				switch t {
				case "--env", "--eval":
					if idx+1 < len(argv) {
						if inspectExtras {
							if b, ok, dyn := parsePosixEnvOptionValue(argv[idx+1], t != "--env"); dyn {
								extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace env option"))
							} else if ok {
								envBindings = append(envBindings, b)
							}
						}
						idx += 2
						continue
					}
				case "--config":
					if idx+1 < len(argv) {
						if inspectExtras && (isPosixFDOrStdinDevicePath(argv[idx+1]) || hasPosixDollarRef(argv[idx+1])) {
							extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace config option"))
						}
						idx += 2
						continue
					}
				case "--library", "--output", "--attach", "--user", "--indent", "--align", "--debug":
					if idx+1 < len(argv) {
						idx += 2
						continue
					}
				}
				idx++
				continue
			}
			takesNext := false
			var optChar byte
			var attachedVal string
			for j := 1; j < len(t); j++ {
				ch := t[j]
				if strings.IndexByte("aADeElnopsuxFw", ch) >= 0 {
					if ch == 'E' || ch == 'e' || ch == 'F' {
						optChar = ch
					}
					if j+1 < len(t) {
						attachedVal = t[j+1:]
					} else {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				attachedVal = argv[idx]
				idx++
			}
			if inspectExtras && optChar != 0 && attachedVal != "" {
				if optChar == 'F' {
					if isPosixFDOrStdinDevicePath(attachedVal) || hasPosixDollarRef(attachedVal) {
						extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace config option"))
					}
				} else if b, ok, dyn := parsePosixEnvOptionValue(attachedVal, optChar != 'E'); dyn {
					extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX ltrace env option"))
				} else if ok {
					envBindings = append(envBindings, b)
				}
			}
		}
		return idx, envBindings, extraCands, true
	case "fakeroot":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			switch {
			case t == "-l" || t == "--lib":
				if idx+1 < len(argv) {
					if inspectExtras && strings.TrimSpace(argv[idx+1]) != "" {
						extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX fakeroot custom shared library"))
					}
					idx += 2
					continue
				}
			case strings.HasPrefix(t, "--lib=") || (strings.HasPrefix(t, "-l") && len(t) > 2):
				if inspectExtras {
					extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX fakeroot custom shared library"))
				}
				idx++
				continue
			case t == "-f" || t == "--faked":
				if idx+1 < len(argv) {
					if inspectExtras && strings.TrimSpace(argv[idx+1]) != "" {
						extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX fakeroot custom faked executable"))
					}
					idx += 2
					continue
				}
			case strings.HasPrefix(t, "--faked=") || (strings.HasPrefix(t, "-f") && len(t) > 2):
				if inspectExtras {
					extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX fakeroot custom faked executable"))
				}
				idx++
				continue
			case (t == "-i" || t == "-s" || t == "-b" || t == "--fd-base") && idx+1 < len(argv):
				idx += 2
				continue
			}
			idx++
		}
		return idx, envBindings, extraCands, true
	case "unshare":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if strings.HasPrefix(t, "--load-interp=") {
					if inspectExtras {
						extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX unshare custom --load-interp"))
					}
					idx++
					continue
				}
				if t == "--load-interp" && idx+1 < len(argv) {
					if inspectExtras {
						extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("POSIX unshare custom --load-interp"))
					}
					idx += 2
					continue
				}
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--setuid", "--setgid", "--root", "--wd", "--propagation",
						"--map-user", "--map-group", "--map-users", "--map-groups",
						"--monotonic", "--boottime":
						if idx+1 < len(argv) {
							idx += 2
							continue
						}
					}
				}
				idx++
				continue
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if strings.IndexByte("SGRw", t[j]) >= 0 {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		return idx, envBindings, extraCands, true
	case "nsenter":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--target", "--setuid", "--setgid":
						if idx+1 < len(argv) {
							idx += 2
							continue
						}
					}
				}
				idx++
				continue
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if strings.IndexByte("tSG", t[j]) >= 0 {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		return idx, envBindings, extraCands, true
	case "rlwrap":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if strings.HasPrefix(t, "--filter=") {
					if inspectExtras {
						if filterCmd := unwrapMatchingQuotes(strings.TrimSpace(strings.TrimPrefix(t, "--filter="))); filterCmd != "" {
							extraCands = append(extraCands, analyzePosixEmbeddedCommand(filterCmd, depth, allowTailFallback)...)
						}
					}
					idx++
					continue
				}
				if t == "--filter" && idx+1 < len(argv) {
					if inspectExtras {
						if filterCmd := unwrapMatchingQuotes(strings.TrimSpace(argv[idx+1])); filterCmd != "" {
							extraCands = append(extraCands, analyzePosixEmbeddedCommand(filterCmd, depth, allowTailFallback)...)
						}
					}
					idx += 2
					continue
				}
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--break-chars", "--command-name", "--history-no-dupes",
						"--file", "--forget-matching", "--history-filename", "--logfile",
						"--multi-line-ext", "--prompt-colour", "--pre-given",
						"--quote-characters", "--histsize", "--substitute-prompt",
						"--set-term-name", "--wait-before-prompt":
						if idx+1 < len(argv) {
							idx += 2
							continue
						}
					}
				}
				idx++
				continue
			}
			takesNext := false
			isFilter := false
			var attachedVal string
			for j := 1; j < len(t); j++ {
				ch := t[j]
				if strings.IndexByte("bCDfgHlOPqsStwz", ch) >= 0 {
					if ch == 'z' {
						isFilter = true
					}
					if j+1 < len(t) {
						attachedVal = t[j+1:]
					} else {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				attachedVal = argv[idx]
				idx++
			}
			if inspectExtras && isFilter {
				if filterCmd := unwrapMatchingQuotes(strings.TrimSpace(attachedVal)); filterCmd != "" {
					extraCands = append(extraCands, analyzePosixEmbeddedCommand(filterCmd, depth, allowTailFallback)...)
				}
			}
		}
		return idx, envBindings, extraCands, true
	case "doas":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if t[j] == 'C' || t[j] == 'u' {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		return idx, envBindings, extraCands, true
	case "pkexec":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if t == "--user" && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, envBindings, extraCands, true
	case "chroot":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if (t == "--userspec" || t == "--groups") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		// Skip required NEWROOT positional argument.
		if idx < len(argv) {
			idx++
		}
		return idx, envBindings, extraCands, true
	default:
		return idx, nil, nil, false
	}
}

// parseGitConfigParameters parses git's `GIT_CONFIG_PARAMETERS` env var
// (`'key=val' 'key2=val2'`, honoring `'\”` single-quote escapes).
func parseGitConfigParameters(raw string) (entries []string, malformed bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, false
	}
	n := len(s)
	i := 0
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') {
			i++
		}
		if i >= n {
			break
		}
		var cur strings.Builder
		for i < n && s[i] != ' ' && s[i] != '\t' && s[i] != '\r' && s[i] != '\n' {
			if s[i] == '\'' {
				i++
				closed := false
				for i < n {
					if s[i] == '\'' {
						closed = true
						i++
						break
					}
					cur.WriteByte(s[i])
					i++
				}
				if !closed {
					return entries, true
				}
				continue
			}
			if s[i] == '"' {
				i++
				closed := false
				for i < n {
					if s[i] == '\\' && i+1 < n {
						cur.WriteByte(s[i+1])
						i += 2
						continue
					}
					if s[i] == '"' {
						closed = true
						i++
						break
					}
					cur.WriteByte(s[i])
					i++
				}
				if !closed {
					return entries, true
				}
				continue
			}
			if s[i] == '\\' && i+1 < n {
				cur.WriteByte(s[i+1])
				i += 2
				continue
			}
			cur.WriteByte(s[i])
			i++
		}
		if cur.Len() > 0 {
			entries = append(entries, cur.String())
		}
	}
	return entries, false
}

// inspectPosixGitEnvBindings inspects git execution-capable environment
// variables (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/
// `GIT_CONFIG_VALUE_*`, `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_PAGER`, `GIT_EDITOR`,
// `GIT_EXTERNAL_DIFF`, `GIT_ASKPASS`, `GIT_SEQUENCE_EDITOR`, `GIT_EXEC_PATH`).
func inspectPosixGitEnvBindings(bindings []posixEnvBinding, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth || len(bindings) == 0 {
		return nil
	}
	var out []*permission.Desktop
	configKeys := make(map[string]string)
	configVals := make(map[string]string)
	sawConfigCount := false
	for _, b := range bindings {
		val := strings.TrimSpace(b.val)
		switch {
		case b.name == "GIT_CONFIG_PARAMETERS":
			if val == "" {
				continue
			}
			if hasPosixDollarRef(val) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic GIT_CONFIG_PARAMETERS value"))
				continue
			}
			entries, malformed := parseGitConfigParameters(val)
			if malformed {
				out = append(out, windowsFailClosedBlockedAppDesktop("malformed GIT_CONFIG_PARAMETERS value"))
			}
			for _, entry := range entries {
				out = append(out, inspectGitConfigAssignment(entry, depth, allowTailFallback)...)
			}
		case b.name == "GIT_CONFIG_COUNT":
			if val != "" && val != "0" {
				sawConfigCount = true
				if hasPosixDollarRef(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic GIT_CONFIG_COUNT value"))
				}
			}
		case strings.HasPrefix(b.name, "GIT_CONFIG_KEY_"):
			idx := strings.TrimPrefix(b.name, "GIT_CONFIG_KEY_")
			configKeys[idx] = val
		case strings.HasPrefix(b.name, "GIT_CONFIG_VALUE_"):
			idx := strings.TrimPrefix(b.name, "GIT_CONFIG_VALUE_")
			configVals[idx] = val
		case b.name == "GIT_SSH_COMMAND" || b.name == "GIT_SSH" || b.name == "GIT_PAGER" ||
			b.name == "GIT_EDITOR" || b.name == "GIT_EXTERNAL_DIFF" || b.name == "GIT_ASKPASS" ||
			b.name == "GIT_SEQUENCE_EDITOR":
			if val == "" {
				continue
			}
			if hasPosixDollarRef(val) || isPosixFDOrStdinDevicePath(val) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git command env "+b.name))
				continue
			}
			out = append(out, analyzePosixEmbeddedCommand(val, depth, allowTailFallback)...)
		case b.name == "GIT_EXEC_PATH":
			if val != "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("custom GIT_EXEC_PATH subcommand override"))
			}
		}
	}
	if len(configKeys) > 0 || sawConfigCount {
		if sawConfigCount && len(configKeys) == 0 {
			out = append(out, windowsFailClosedBlockedAppDesktop("GIT_CONFIG_COUNT without inspectable keys"))
		}
		for idx, k := range configKeys {
			if hasPosixDollarRef(k) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic GIT_CONFIG_KEY_"+idx))
				continue
			}
			_, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k)))
			if !isExec {
				continue
			}
			v, hasVal := configVals[idx]
			if !hasVal || hasPosixDollarRef(v) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic GIT_CONFIG_VALUE_"+idx))
				continue
			}
			out = append(out, inspectGitConfigAssignment(k+"="+v, depth, allowTailFallback)...)
		}
	}
	return out
}

// analyzePosixTclExpectCode inspects Tcl/Expect inline scripts (from
// `expect -c`, `tclsh <<<`, or here-strings) for process execution (`exec`,
// `spawn`, piped `open`, `eval`, `uplevel`, `source`, `load`, `interp`).
