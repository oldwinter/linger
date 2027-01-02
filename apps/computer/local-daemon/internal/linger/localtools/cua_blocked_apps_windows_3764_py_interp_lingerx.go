package localtools

import (
	"strings"

	"golang.org/x/text/unicode/norm"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// containsPythonStandaloneBuiltinRef matches standalone Python builtin
// references (both calls like `eval(...)` and aliases like `f = exec`,
// `f = compile`, `[__import__][0]`) while excluding attribute accesses
// (`re.compile(...)`) and keyword/assignment LHS targets (`compile=True`).
func containsPythonStandaloneBuiltinRef(low, name string) bool {
	nLen := len(name)
	for pos := 0; pos+nLen <= len(low); {
		idx := strings.Index(low[pos:], name)
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + nLen
		pos = end
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if end < len(low) && isASCIIIdentChar(low[end]) {
			continue
		}
		prev := skipASCIIHorizSpaceBack(low, start-1)
		if prev >= 0 && low[prev] == '.' {
			continue
		}
		after := skipASCIIHorizSpace(low, end)
		if after < len(low) && low[after] == '=' && (after+1 >= len(low) || low[after+1] != '=') {
			continue
		}
		return true
	}
	return false
}

// analyzePosixPythonCode3562 enforces PEP 3131 NFKC identifier normalization,
// `\`+`\n` line continuations, whitespace-tolerant attribute access
// (`os . system`), builtin aliasing (`f = exec`/`eval`/`compile`/`__import__`),
// `timeit`, and context-aware `__dict__` inspection (allowing benign
// `class A: x=1; print(A().__dict__)` while blocking `os.__dict__[...]`).
func analyzePosixPythonCode3562(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	if hasNonASCIIByte(trimmed) {
		trimmed = norm.NFKC.String(trimmed)
	}
	codeOnly := normalizePythonCodeForScan(trimmed)
	low := asciiLowerString(codeOnly)
	for _, mod := range []string{
		"subprocess", "pty", "ctypes", "cffi", "win32process", "win32api", "win32com",
		"importlib", "webbrowser", "timeit",
		"pydoc", "pdb", "bdb", "cprofile", "doctest", "runpy", "_posixsubprocess",
		"__builtins__", "builtins",
		"__getattribute__", "__subclasses__", "__globals__",
		"attrgetter", "create_subprocess_shell", "create_subprocess_exec",
	} {
		if containsIdentWord(low, mod) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution module " + mod)}
		}
	}
	if hasPythonDangerousModuleImport(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python stdlib execution module import")}
	}
	if pythonHasUnsafeDictLookup(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python __dict__ dynamic lookup")}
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
		if containsPythonStandaloneBuiltinRef(low, builtinFn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python dynamic builtin " + builtinFn)}
		}
	}
	return nil
}
