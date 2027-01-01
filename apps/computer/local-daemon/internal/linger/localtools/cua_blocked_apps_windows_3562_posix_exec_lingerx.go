package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func hasTclDynamicCommandHead(code string) bool {
	inBraceDepth := 0
	atCmdHead := true
	n := len(code)
	for i := 0; i < n; i++ {
		ch := code[i]
		if ch == '\\' && i+1 < n {
			if inBraceDepth == 0 {
				atCmdHead = false
			}
			i++
			continue
		}
		if inBraceDepth > 0 {
			switch ch {
			case '{':
				inBraceDepth++
			case '}':
				inBraceDepth--
			}
			continue
		}
		switch ch {
		case ' ', '\t', '\r':
			continue
		case ';', '\n':
			atCmdHead = true
		case '[':
			if atCmdHead {
				return true
			}
			atCmdHead = true
		case '$':
			if atCmdHead {
				return true
			}
		case '{':
			inBraceDepth++
			atCmdHead = false
		default:
			atCmdHead = false
		}
	}
	return false
}

func analyzePosixTclExpectCode(code string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	if hasTclDynamicCommandHead(trimmed) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX tcl/expect command-head substitution")}
	}
	low := asciiLowerString(trimmed)
	for _, kw := range []string{"exec", "spawn", "eval", "uplevel", "source", "load", "interp", "auto_execok"} {
		if containsIdentWord(low, kw) {
			out := []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX tcl/expect execution primitive " + kw)}
			if kw == "exec" || kw == "spawn" {
				out = append(out, analyzePosixEmbeddedCommand(trimmed, depth, allowTailFallback)...)
			}
			return out
		}
	}
	if containsIdentWord(low, "open") && strings.ContainsAny(trimmed, "|$[") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX tcl/expect piped or dynamic open")}
	}
	return nil
}

func analyzePosixExpectArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out     []*permission.Desktop
		scripts []string
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				if isPosixFDOrStdinDevicePath(args[i+1]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX expect stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(args[i+1], true)...)
				}
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixFDOrStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX expect stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		switch {
		case tok == "-c":
			if i+1 < len(args) {
				i++
				scripts = append(scripts, args[i])
			}
		case strings.HasPrefix(tok, "-c") && len(tok) > 2:
			scripts = append(scripts, tok[2:])
		case tok == "-f" || tok == "-b":
			if i+1 < len(args) {
				i++
				if isPosixFDOrStdinDevicePath(args[i]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX expect stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(args[i], true)...)
				}
			}
		}
	}
	for _, s := range scripts {
		out = append(out, analyzePosixTclExpectCode(s, depth, allowTailFallback)...)
	}
	return out
}

func isPosixExpectStdinExec(args []string) bool {
	hasInline := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return isPosixFDOrStdinDevicePath(args[i+1])
			}
			return !hasInline
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			return isPosixFDOrStdinDevicePath(tok)
		}
		switch {
		case tok == "-c":
			hasInline = true
			if i+1 < len(args) {
				i++
			}
		case strings.HasPrefix(tok, "-c") && len(tok) > 2:
			hasInline = true
		case tok == "-f" || tok == "-b":
			if i+1 < len(args) {
				return isPosixFDOrStdinDevicePath(args[i+1])
			}
		}
	}
	return !hasInline
}

func analyzePosixTclshArgs(args []string) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "-encoding" && i+1 < len(args) {
			i++
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				if isPosixFDOrStdinDevicePath(args[i+1]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX tclsh stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(args[i+1], true)...)
				}
			}
			break
		}
		if isPosixFDOrStdinDevicePath(tok) {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX tclsh stdin script execution"))
		} else if !strings.HasPrefix(tok, "-") {
			out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
		}
		break
	}
	return out
}

func isPosixTclshStdinExec(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "-encoding" && i+1 < len(args) {
			i++
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return isPosixFDOrStdinDevicePath(args[i+1])
			}
			return true
		}
		return isPosixFDOrStdinDevicePath(tok)
	}
	return true
}

func analyzePosixGdbCommand(cmd string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for _, line := range strings.Split(cmd, "\n") {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "#") {
			continue
		}
		if strings.HasPrefix(s, "!") {
			shellCmd := strings.TrimSpace(s[1:])
			if shellCmd != "" {
				out = append(out, analyzePosixEmbeddedCommand(shellCmd, depth, allowTailFallback)...)
			}
			continue
		}
		if strings.HasPrefix(s, "|") {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb pipe shell command execution"))
			continue
		}
		fields := strings.Fields(s)
		if len(fields) == 0 {
			continue
		}
		head := asciiLowerString(fields[0])
		rest := strings.TrimSpace(s[len(fields[0]):])
		switch {
		case isUnambiguousOptionPrefix(head, "shell", 2):
			if rest == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb interactive shell invocation"))
			} else {
				out = append(out, analyzePosixEmbeddedCommand(rest, depth, allowTailFallback)...)
			}
		case isUnambiguousOptionPrefix(head, "python", 2) || isUnambiguousOptionPrefix(head, "python-interactive", 7) || head == "pi":
			if rest == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb embedded python block"))
			} else {
				out = append(out, analyzePosixPythonCode(rest)...)
			}
		case isUnambiguousOptionPrefix(head, "guile", 2) || isUnambiguousOptionPrefix(head, "pipe", 3) ||
			isUnambiguousOptionPrefix(head, "eval", 2) || isUnambiguousOptionPrefix(head, "source", 2):
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb command execution "+head))
		case (head == "set" || head == "se") && strings.Contains(asciiLowerString(rest), "exec-wrapper"):
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb set exec-wrapper"))
		case head == "call" || head == "print" || head == "p":
			if strings.Contains(asciiLowerString(rest), "system") || strings.Contains(asciiLowerString(rest), "exec") || strings.Contains(asciiLowerString(rest), "popen") {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb inferior process call"))
			}
		}
	}
	return out
}

func analyzePosixGdbArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out      []*permission.Desktop
		evalCmds []string
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				out = append(out, windowsDesktopCandidatesFromString(args[i+1], true)...)
			}
			break
		}
		if tok == "--args" {
			if i+1 < len(args) {
				out = append(out, analyzePosixSubcommandArgv(args[i+1:], depth+1, allowTailFallback)...)
			}
			break
		}
		switch {
		case tok == "-ex" || tok == "--eval-command" || tok == "-iex" || tok == "--init-eval-command":
			if i+1 < len(args) {
				i++
				evalCmds = append(evalCmds, args[i])
			}
		case strings.HasPrefix(tok, "-ex=") || strings.HasPrefix(tok, "--eval-command=") ||
			strings.HasPrefix(tok, "-iex=") || strings.HasPrefix(tok, "--init-eval-command="):
			_, val, _ := strings.Cut(tok, "=")
			evalCmds = append(evalCmds, val)
		case tok == "-x" || tok == "--command" || tok == "-ix" || tok == "--init-command":
			if i+1 < len(args) {
				i++
				if isPosixFDOrStdinDevicePath(args[i]) || hasPosixDollarRef(args[i]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb command script execution"))
				} else {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb -x script execution"))
				}
			}
		case strings.HasPrefix(tok, "-x") && len(tok) > 2:
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb -x script execution"))
		case strings.HasPrefix(tok, "--command=") || strings.HasPrefix(tok, "--init-command="):
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gdb --command script execution"))
		case tok == "-p" || tok == "--pid" || tok == "-c" || tok == "--core" ||
			tok == "-s" || tok == "--symbols" || tok == "-se" || tok == "-e" ||
			tok == "--exec" || tok == "-d" || tok == "--directory" || tok == "--cd":
			if i+1 < len(args) {
				i++
			}
		default:
			if !strings.HasPrefix(tok, "-") {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
		}
	}
	for _, cmd := range evalCmds {
		out = append(out, analyzePosixGdbCommand(cmd, depth, allowTailFallback)...)
	}
	return out
}

func isPosixGdbStdinExec(args []string) bool {
	hasBatch := false
	hasExecFlag := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--version" || tok == "-v" || tok == "--help" || tok == "-h" {
			return false
		}
		if tok == "-batch" || tok == "--batch" {
			hasBatch = true
		}
		if tok == "-x" || tok == "--command" || tok == "-ix" || tok == "--init-command" {
			hasExecFlag = true
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				return true
			}
			if i+1 < len(args) {
				i++
			}
		}
		if strings.HasPrefix(tok, "--command=") || strings.HasPrefix(tok, "--init-command=") {
			hasExecFlag = true
			_, v, _ := strings.Cut(tok, "=")
			if isPosixFDOrStdinDevicePath(v) {
				return true
			}
		}
		if tok == "-ex" || tok == "--eval-command" || tok == "-iex" || tok == "--init-eval-command" {
			hasExecFlag = true
			if i+1 < len(args) {
				i++
			}
		}
		if strings.HasPrefix(tok, "-ex=") || strings.HasPrefix(tok, "--eval-command=") {
			hasExecFlag = true
		}
	}
	return !hasBatch || !hasExecFlag
}

// analyzePosixMakeEval inspects GNU make `--eval` / `-E` fragments and stdin
// Makefiles for `$(shell ...)`, `$(eval ...)`, `$(call ...)`, `SHELL=`, and
// recipe lines.
func analyzePosixMakeEval(expr string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return nil
	}
	var out []*permission.Desktop
	low := asciiLowerString(trimmed)
	for _, fn := range []string{"$(shell", "${shell"} {
		openCh := byte('(')
		closeCh := byte(')')
		if fn[1] == '{' {
			openCh = '{'
			closeCh = '}'
		}
		for pos := 0; pos < len(low); {
			idx := strings.Index(low[pos:], fn)
			if idx < 0 {
				break
			}
			start := pos + idx
			valStart := start + len(fn)
			depthCnt := 1
			j := valStart
			for j < len(trimmed) && depthCnt > 0 {
				if trimmed[j] == openCh {
					depthCnt++
				} else if trimmed[j] == closeCh {
					depthCnt--
				}
				j++
			}
			if depthCnt != 0 {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX make $(shell ...)"))
				break
			}
			inner := strings.TrimSpace(trimmed[valStart : j-1])
			if inner != "" {
				out = append(out, analyzePosixEmbeddedCommand(inner, depth, allowTailFallback)...)
			}
			pos = j
		}
	}
	if strings.Contains(low, ".recipeprefix") {
		out = append(out, windowsFailClosedBlockedAppDesktop("POSIX make .RECIPEPREFIX custom recipe prefix"))
	}
	if strings.Contains(low, "$(eval") || strings.Contains(low, "${eval") ||
		strings.Contains(low, "$(call") || strings.Contains(low, "${call") ||
		strings.Contains(low, "!=") {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX make eval/call/shell-assign"))
	}
	for _, line := range strings.Split(trimmed, "\n") {
		if strings.HasPrefix(line, "\t") {
			recipe := strings.TrimLeft(strings.TrimSpace(line), "@-+")
			if recipe != "" {
				out = append(out, analyzePosixEmbeddedCommand(recipe, depth, allowTailFallback)...)
			}
			continue
		}
		if semi := strings.IndexByte(line, ';'); semi >= 0 {
			recipe := strings.TrimLeft(strings.TrimSpace(line[semi+1:]), "@-+")
			if recipe != "" {
				out = append(out, analyzePosixEmbeddedCommand(recipe, depth, allowTailFallback)...)
			}
		}
	}
	return out
}

func analyzePosixMakeArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		switch {
		case tok == "--eval" || tok == "-E":
			if i+1 < len(args) {
				i++
				out = append(out, analyzePosixMakeEval(args[i], depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "--eval="):
			out = append(out, analyzePosixMakeEval(strings.TrimPrefix(tok, "--eval="), depth, allowTailFallback)...)
		case strings.HasPrefix(tok, "-E") && len(tok) > 2:
			out = append(out, analyzePosixMakeEval(tok[2:], depth, allowTailFallback)...)
		case tok == "-f" || tok == "--file" || tok == "--makefile":
			if i+1 < len(args) {
				i++
				if isPosixFDOrStdinDevicePath(args[i]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX make stdin/fd makefile execution"))
				}
			}
		case strings.HasPrefix(tok, "-f") && len(tok) > 2:
			if isPosixFDOrStdinDevicePath(tok[2:]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX make stdin/fd makefile execution"))
			}
		case strings.HasPrefix(tok, "--file=") || strings.HasPrefix(tok, "--makefile="):
			_, val, _ := strings.Cut(tok, "=")
			if isPosixFDOrStdinDevicePath(val) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX make stdin/fd makefile execution"))
			}
		case tok == "-C" || tok == "--directory" || tok == "-I" || tok == "--include-dir" ||
			tok == "-j" || tok == "--jobs" || tok == "-l" || tok == "--load-average" ||
			tok == "-o" || tok == "-W":
			if i+1 < len(args) && !strings.HasPrefix(strings.TrimSpace(args[i+1]), "-") && (tok == "-C" || tok == "--directory" || tok == "-I" || tok == "--include-dir" || tok == "-o" || tok == "-W") {
				i++
			}
		default:
			if strings.HasPrefix(asciiLowerString(tok), ".recipeprefix") {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX make .RECIPEPREFIX custom recipe prefix"))
				continue
			}
			if name, val, ok := extractPosixAssignmentBinding(args[i]); ok {
				if name == "SHELL" && strings.TrimSpace(val) != "" {
					out = append(out, analyzePosixEmbeddedCommand(val, depth, allowTailFallback)...)
				} else if isHighRiskPosixRuntimeEnvVar(name) || strings.HasPrefix(name, "GIT_") || isPosixFDOrStdinDevicePath(val) {
					envCands, _ := inspectPosixRuntimeEnvBindings([]posixEnvBinding{{name: name, val: val}}, "", depth, allowTailFallback)
					out = append(out, envCands...)
				}
			}
		}
	}
	return out
}

func isPosixMakeStdinExec(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--" {
			break
		}
		switch {
		case tok == "-f" || tok == "--file" || tok == "--makefile":
			if i+1 < len(args) {
				i++
				if isPosixFDOrStdinDevicePath(args[i]) {
					return true
				}
			}
		case strings.HasPrefix(tok, "-f") && len(tok) > 2:
			if isPosixFDOrStdinDevicePath(tok[2:]) {
				return true
			}
		case strings.HasPrefix(tok, "--file=") || strings.HasPrefix(tok, "--makefile="):
			_, val, _ := strings.Cut(tok, "=")
			if isPosixFDOrStdinDevicePath(val) {
				return true
			}
		}
	}
	return false
}

// xargsHasSafeDataOnlySedOrAwk reports whether `xargs sed ...` or
// `xargs awk ...` already carries a static inline script with no `-f`/`--file`/
// `-E`/`--exec` script-file flag and no trailing incomplete option, so appended
// stdin items from xargs can only land as input data filenames (not scripts).
