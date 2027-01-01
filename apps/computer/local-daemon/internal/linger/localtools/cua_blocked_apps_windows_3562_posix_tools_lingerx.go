package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// skipPosix3562WrapperPrefix skips Linux transparent command wrappers added in
// issue #3562 (`strace`, `ltrace`, `fakeroot`, `unshare`, `nsenter`, `rlwrap`)
// along with their flags and option values.
func skipPosix3562WrapperPrefix(argv []string, idx int) (int, bool) {
	if idx >= len(argv) {
		return idx, false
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
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--trace", "--output", "--attach", "--user", "--string-limit",
						"--trace-path", "--env", "--sort-by", "--columns", "--inject",
						"--fault", "--status", "--signal", "--decode-fds", "--seccomp-bpf",
						"--argv0", "--output-append-mode", "--read", "--write",
						"--abbrev", "--verbose", "--raw", "--quiet", "--silence":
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
				if strings.IndexByte("eoOpusPESabIUvX", t[j]) >= 0 {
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
		return idx, true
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
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--config", "--library", "--output", "--attach", "--user", "--indent", "--align":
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
				if strings.IndexByte("aelnopsuxAFw", t[j]) >= 0 {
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
		return idx, true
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
			if (t == "-l" || t == "-f" || t == "-i" || t == "-s" || t == "-b" ||
				t == "--lib" || t == "--faked" || t == "--fd-base") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, true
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
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--setuid", "--setgid", "--root", "--wd", "--propagation",
						"--map-user", "--map-group", "--map-users", "--map-groups",
						"--monotonic", "--boottime", "--load-interp":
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
				if strings.IndexByte("SGR", t[j]) >= 0 {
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
		return idx, true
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
		return idx, true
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
				if !strings.ContainsRune(t, '=') {
					switch t {
					case "--break-chars", "--command-name", "--history-no-dupes",
						"--file", "--forget-matching", "--history-filename", "--logfile",
						"--multi-line-ext", "--prompt-colour", "--pre-given",
						"--quote-characters", "--histsize", "--substitute-prompt",
						"--set-term-name", "--wait-before-prompt", "--filter":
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
				if strings.IndexByte("bCDfgHlmOpPqsStwz", t[j]) >= 0 {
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
		return idx, true
	default:
		return idx, false
	}
}

// analyzePosixStraceExtra inspects strace `-E VAR=VAL` / `--env=VAR=VAL` env
// injections in addition to the wrapped target command.
func analyzePosixStraceExtra(args []string, targetExe string, depth int, allowTailFallback bool) []*permission.Desktop {
	var bindings []posixEnvBinding
	for i := 0; i < len(args); i++ {
		t := strings.TrimSpace(args[i])
		if t == "--" || (!strings.HasPrefix(t, "-") && t != "") {
			break
		}
		var envArg string
		switch {
		case t == "-E" || t == "--env":
			if i+1 < len(args) {
				i++
				envArg = args[i]
			}
		case strings.HasPrefix(t, "-E") && len(t) > 2:
			envArg = t[2:]
		case strings.HasPrefix(t, "--env="):
			envArg = strings.TrimPrefix(t, "--env=")
		}
		if name, val, ok := extractPosixAssignmentBinding(envArg); ok {
			bindings = append(bindings, posixEnvBinding{name: name, val: val})
		}
	}
	if len(bindings) == 0 {
		return nil
	}
	cands, _ := inspectPosixRuntimeEnvBindings(bindings, targetExe, depth, allowTailFallback)
	return cands
}

// analyzePosixRlwrapExtra inspects rlwrap `-z <filter>` / `--filter=<filter>`
// command-filter payloads in addition to the wrapped target command.
func analyzePosixRlwrapExtra(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		t := strings.TrimSpace(args[i])
		if t == "--" || (!strings.HasPrefix(t, "-") && t != "") {
			break
		}
		var filterCmd string
		switch {
		case t == "-z" || t == "--filter":
			if i+1 < len(args) {
				i++
				filterCmd = args[i]
			}
		case strings.HasPrefix(t, "-z") && len(t) > 2:
			filterCmd = t[2:]
		case strings.HasPrefix(t, "--filter="):
			filterCmd = strings.TrimPrefix(t, "--filter=")
		}
		if strings.TrimSpace(filterCmd) != "" {
			out = append(out, analyzePosixEmbeddedCommand(filterCmd, depth, allowTailFallback)...)
		}
	}
	return out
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
