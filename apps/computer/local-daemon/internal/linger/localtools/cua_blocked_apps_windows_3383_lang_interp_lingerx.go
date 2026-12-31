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
				return isPosixFDOrStdinDevicePath(args[i+1])
			}
			return !hasInline
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			return isPosixFDOrStdinDevicePath(tok)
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
					return isPosixFDOrStdinDevicePath(args[i+1])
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
		"__dict__", "__getattribute__", "__subclasses__", "__globals__",
		"attrgetter", "create_subprocess_shell", "create_subprocess_exec",
	} {
		if containsIdentWord(low, mod) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution module " + mod)}
		}
	}
	if hasPythonDangerousFromImport(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python from-import process execution primitive")}
	}
	for _, attr := range []string{
		"os.system", "os.popen", "os.startfile", "os.spawn", "os.exec", "os.fork", "os.posix_spawn",
		"posix.system", "posix.popen", "posix.spawn", "posix.exec", "posix.fork", "posix.posix_spawn",
		"nt.system", "nt.popen", "nt.startfile", "nt.spawn", "nt.exec",
		"sys.modules",
	} {
		if strings.Contains(low, attr) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process execution primitive " + attr)}
		}
	}
	if containsIdentWord(low, "os") || containsIdentWord(low, "posix") || containsIdentWord(low, "nt") {
		for _, dotAttr := range []string{
			".system", ".popen", ".startfile", ".posix_spawn", ".posix_spawnp", ".forkpty",
			".execl", ".execle", ".execlp", ".execlpe", ".execv", ".execve", ".execvp", ".execvpe",
			".spawnl", ".spawnle", ".spawnlp", ".spawnlpe", ".spawnv", ".spawnve", ".spawnvp", ".spawnvpe",
		} {
			if strings.Contains(low, dotAttr) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python aliased os process primitive " + dotAttr)}
			}
		}
	}
	for _, fn := range []string{
		"system", "popen", "startfile", "spawnl", "spawnle", "spawnlp", "spawnlpe",
		"spawnv", "spawnve", "spawnvp", "spawnvpe", "execl", "execle", "execlp",
		"execlpe", "execv", "execve", "execvp", "execvpe", "fork", "forkpty",
		"posix_spawn", "posix_spawnp",
	} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution call " + fn)}
		}
	}
	for _, builtinFn := range []string{"eval", "exec", "__import__", "compile", "getattr", "globals", "locals", "vars"} {
		if containsStandaloneCallIdent(low, builtinFn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python dynamic builtin call " + builtinFn)}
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
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python stdin script execution"))
			}
			break
		}
		if tok == "-" {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX python stdin script execution"))
			break
		}
		if !strings.HasPrefix(tok, "-") {
			if isPosixFDOrStdinDevicePath(tok) {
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
	return analyzePosixNodeCode3453(code)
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
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX node stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixFDOrStdinDevicePath(tok) {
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
	for _, marker := range []string{
		"open3", "io.popen", "io.open", "io.sysopen", "pty", "fiddle", "win32ole", "const_get",
		"kernel.method", "kernel.public_method", "kernel.open", "kernel.exec", "kernel.system",
		"process.spawn", "process.exec", "process.fork",
	} {
		if strings.Contains(low, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution primitive")}
		}
	}
	for _, ioRead := range []string{"io.read", "io.readlines", "io.foreach", "io.binread"} {
		if rubyIOReadCallIsUnsafe(trimmed, low, ioRead) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby piped/dynamic " + ioRead + " command execution")}
		}
	}
	for _, callFn := range []string{"method", "public_method", "instance_method", "define_method"} {
		if containsCallIdent(low, callFn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby dynamic method lookup " + callFn)}
		}
	}
	for _, word := range []string{
		"system", "exec", "spawn", "fork", "popen", "eval", "instance_eval",
		"class_eval", "module_eval", "send", "public_send", "__send__", "open",
	} {
		if containsIdentWord(low, word) {
			if word == "open" && !strings.ContainsAny(trimmed, `|\+#$`) && !strings.Contains(low, "kernel.open") && !strings.Contains(low, "io.open") {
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
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX ruby stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixFDOrStdinDevicePath(tok) {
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

func analyzePosixPHPCode(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	if strings.ContainsRune(trimmed, '`') || hasPHPDynamicCallableInvocation(trimmed) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php dynamic/backtick command execution")}
	}
	for _, fn := range []string{
		"system", "exec", "shell_exec", "passthru", "popen", "proc_open",
		"pcntl_exec", "eval", "assert", "call_user_func", "call_user_func_array",
		"forward_static_call", "forward_static_call_array", "reflectionfunction",
		"fromcallable", "create_function", "preg_replace", "com", "dotnet",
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
			if isPosixFDOrStdinDevicePath(tok) {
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
				if isPosixFDOrStdinDevicePath(args[i]) {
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
