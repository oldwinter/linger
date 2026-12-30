package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixGeneralInterpStdinExec(base string, args []string) bool {
	hasInline := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return isPosixStdinDevicePath(args[i+1])
			}
			return !hasInline
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			return isPosixStdinDevicePath(tok)
		}
		switch {
		case base == "node" || base == "nodejs":
			switch {
			case tok == "-e" || tok == "--eval" || tok == "-p" || tok == "--print":
				hasInline = true
				if i+1 < len(args) {
					i++
				}
			case strings.HasPrefix(tok, "--eval=") || strings.HasPrefix(tok, "--print="):
				hasInline = true
			case tok == "-r" || tok == "--require" || tok == "--import":
				if i+1 < len(args) {
					i++
				}
			}
		case base == "php":
			switch {
			case tok == "-r" || tok == "-R" || tok == "-B" || tok == "-E" || tok == "-F":
				hasInline = true
				if i+1 < len(args) {
					i++
				}
			case len(tok) > 2 && strings.IndexByte("rRBEF", tok[1]) >= 0:
				hasInline = true
			case tok == "-f":
				if i+1 < len(args) {
					return isPosixStdinDevicePath(args[i+1])
				}
			}
		case base == "ruby":
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'e':
					hasInline = true
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				case 'r', 'I', 'F', 'C':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
		default:
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c', 'm':
					return false
				case 'W', 'X':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
		}
	}
	return !hasInline
}

func containsIdentWord(low, word string) bool {
	wLen := len(word)
	for pos := 0; pos+wLen <= len(low); {
		idx := strings.Index(low[pos:], word)
		if idx < 0 {
			return false
		}
		start := pos + idx
		pos = start + wLen
		prevOK := start == 0 || !isASCIIIdentChar(low[start-1])
		nextOK := pos == len(low) || !isASCIIIdentChar(low[pos])
		if prevOK && nextOK {
			return true
		}
	}
	return false
}

func containsCallIdent(low, name string) bool {
	nLen := len(name)
	for pos := 0; pos+nLen < len(low); {
		idx := strings.Index(low[pos:], name)
		if idx < 0 {
			return false
		}
		start := pos + idx
		pos = start + nLen
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if pos < len(low) && isASCIIIdentChar(low[pos]) {
			continue
		}
		after := skipASCIIHorizSpace(low, pos)
		if after < len(low) && low[after] == '(' {
			return true
		}
	}
	return false
}

func analyzePosixPythonCode(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	for _, mod := range []string{
		"subprocess", "pty", "ctypes", "cffi", "win32process", "win32api", "win32com",
		"importlib", "webbrowser", "__builtins__", "builtins",
	} {
		if containsIdentWord(low, mod) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution module " + mod)}
		}
	}
	for _, attr := range []string{"os.system", "os.popen", "os.startfile", "os.spawn", "os.exec", "os.fork"} {
		if strings.Contains(low, attr) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process execution primitive " + attr)}
		}
	}
	for _, fn := range []string{
		"system", "popen", "startfile", "spawnl", "spawnle", "spawnlp", "spawnlpe",
		"spawnv", "spawnve", "spawnvp", "spawnvpe", "execl", "execle", "execlp",
		"execlpe", "execv", "execve", "execvp", "execvpe", "fork", "posix_spawn",
		"eval", "exec", "__import__", "compile", "getattr", "globals", "locals", "vars",
	} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution call " + fn)}
		}
	}
	return nil
}

func analyzePosixPythonArgs(args []string) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) && isPosixStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python stdin script execution"))
			}
			break
		}
		if tok == "-" {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python stdin script execution"))
			break
		}
		if !strings.HasPrefix(tok, "-") {
			if isPosixStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		if strings.HasPrefix(tok, "--") {
			if tok == "--check-hash-based-pycs" && i+1 < len(args) {
				i++
			}
			continue
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'c':
				var code string
				if j+1 < len(tok) {
					code = tok[j+1:]
				} else if i+1 < len(args) {
					code = args[i+1]
				}
				out = append(out, analyzePosixPythonCode(code)...)
				return out
			case 'm':
				var mod string
				if j+1 < len(tok) {
					mod = tok[j+1:]
				} else if i+1 < len(args) {
					mod = args[i+1]
				}
				lowMod := asciiLowerString(strings.TrimSpace(mod))
				switch lowMod {
				case "subprocess", "pty", "webbrowser", "code", "pdb", "cmd", "idlelib":
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python dangerous module execution"))
				}
				return out
			case 'W', 'X':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	return out
}

func analyzePosixNodeCode(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	for _, marker := range []string{
		"child_process", "execsync", "execfile", "execfilesync", "spawnsync",
		"worker_threads", "process.binding", "process.dlopen", "vm.run",
	} {
		if strings.Contains(low, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node process/dynamic execution primitive")}
		}
	}
	for _, fn := range []string{"eval", "function", "spawn", "exec", "fork"} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic execution call " + fn)}
		}
	}
	for _, loader := range []string{"require", "import"} {
		for pos := 0; pos+len(loader) < len(low); {
			idx := strings.Index(low[pos:], loader)
			if idx < 0 {
				break
			}
			start := pos + idx
			pos = start + len(loader)
			if start > 0 && isASCIIIdentChar(low[start-1]) {
				continue
			}
			if pos < len(low) && isASCIIIdentChar(low[pos]) {
				continue
			}
			openParen := skipASCIIHorizSpace(trimmed, pos)
			if openParen >= len(trimmed) || trimmed[openParen] != '(' {
				continue
			}
			closeIdx := findBalancedParensSimple(trimmed, openParen)
			if closeIdx <= openParen {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX node " + loader + "() call")}
			}
			arg := strings.TrimSpace(trimmed[openParen+1 : closeIdx])
			folded, ok := foldSimpleQuotedConcat(arg, false)
			if !ok {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX node " + loader + "() module")}
			}
			modLow := strings.TrimPrefix(asciiLowerString(strings.TrimSpace(folded)), "node:")
			switch modLow {
			case "child_process", "worker_threads", "vm", "module", "inspector", "cluster":
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous module " + modLow)}
			}
		}
	}
	return nil
}

func analyzePosixNodeArgs(args []string) []*permission.Desktop {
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
			if i+1 < len(args) && isPosixStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX node stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX node stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		switch {
		case tok == "-e" || tok == "--eval" || tok == "-p" || tok == "--print":
			if i+1 < len(args) {
				i++
				scripts = append(scripts, args[i])
			}
		case strings.HasPrefix(tok, "--eval="):
			scripts = append(scripts, strings.TrimPrefix(tok, "--eval="))
		case strings.HasPrefix(tok, "--print="):
			scripts = append(scripts, strings.TrimPrefix(tok, "--print="))
		case tok == "-r" || tok == "--require" || tok == "--import":
			if i+1 < len(args) {
				i++
				out = append(out, windowsDesktopCandidatesFromString(args[i], true)...)
			}
		}
	}
	for _, s := range scripts {
		out = append(out, analyzePosixNodeCode(s)...)
	}
	return out
}

func analyzePosixRubyCode(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	if strings.ContainsRune(trimmed, '`') || strings.Contains(low, "%x") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby backtick/%x command execution")}
	}
	for _, marker := range []string{"open3", "io.popen", "pty", "fiddle", "win32ole", "const_get"} {
		if strings.Contains(low, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution primitive")}
		}
	}
	for _, word := range []string{
		"system", "exec", "spawn", "fork", "popen", "eval", "instance_eval",
		"class_eval", "module_eval", "send", "public_send", "__send__", "open",
	} {
		if containsIdentWord(low, word) {
			if word == "open" && !strings.ContainsRune(trimmed, '|') && !strings.Contains(low, "kernel.open") && !strings.Contains(low, "io.open") {
				continue
			}
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution " + word)}
		}
	}
	return nil
}

func analyzePosixRubyArgs(args []string) []*permission.Desktop {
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
			if i+1 < len(args) && isPosixStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX ruby stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX ruby stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		if strings.HasPrefix(tok, "--") {
			continue
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'e':
				if j+1 < len(tok) {
					scripts = append(scripts, tok[j+1:])
				} else if i+1 < len(args) {
					i++
					scripts = append(scripts, args[i])
				}
				j = len(tok)
			case 'r', 'I', 'F', 'C':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	for _, s := range scripts {
		out = append(out, analyzePosixRubyCode(s)...)
	}
	return out
}

func hasPHPVariableFunctionCall(code string) bool {
	inQuote := byte(0)
	for i := 0; i < len(code); i++ {
		ch := code[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(code) {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == '$' && i+1 < len(code) && (isASCIIIdentChar(code[i+1]) || code[i+1] == '{') {
			j := i + 1
			for j < len(code) && (isASCIIIdentChar(code[j]) || code[j] == '{' || code[j] == '}' || code[j] == '[' || code[j] == ']') {
				j++
			}
			after := skipASCIIHorizSpace(code, j)
			if after < len(code) && code[after] == '(' {
				return true
			}
		}
	}
	return false
}

func analyzePosixPHPCode(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	if strings.ContainsRune(trimmed, '`') || hasPHPVariableFunctionCall(trimmed) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php dynamic/backtick command execution")}
	}
	for _, fn := range []string{
		"system", "exec", "shell_exec", "passthru", "popen", "proc_open",
		"pcntl_exec", "eval", "assert", "call_user_func", "call_user_func_array",
		"create_function", "preg_replace", "com", "dotnet",
	} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php process/dynamic execution call " + fn)}
		}
	}
	return nil
}

func analyzePosixPHPArgs(args []string) []*permission.Desktop {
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
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX php stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		switch {
		case tok == "-r" || tok == "-R" || tok == "-B" || tok == "-E" || tok == "-F":
			if i+1 < len(args) {
				i++
				scripts = append(scripts, args[i])
			}
		case len(tok) > 2 && strings.IndexByte("rRBEF", tok[1]) >= 0:
			scripts = append(scripts, tok[2:])
		case tok == "-f":
			if i+1 < len(args) {
				i++
				if isPosixStdinDevicePath(args[i]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX php stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(args[i], true)...)
				}
			}
		}
	}
	for _, s := range scripts {
		out = append(out, analyzePosixPHPCode(s)...)
	}
	return out
}
