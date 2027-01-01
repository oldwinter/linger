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
			case tok == "-r" || tok == "--require" || tok == "--import" ||
				tok == "--loader" || tok == "--experimental-loader":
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
	return analyzePosixPythonCode3562(code)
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
				rootMod, _, _ := strings.Cut(lowMod, ".")
				switch rootMod {
				case "subprocess", "pty", "webbrowser", "code", "pdb", "bdb", "cmd",
					"idlelib", "timeit", "pydoc", "cprofile", "profile", "trace",
					"doctest", "runpy", "_posixsubprocess":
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
	return analyzePosixNodeCode3562(code)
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
		inspectNodePreload := func(modSpec string) {
			trimmedMod := strings.TrimSpace(modSpec)
			modLow := asciiLowerString(trimmedMod)
			if strings.HasPrefix(modLow, "data:") || isPosixFDOrStdinDevicePath(trimmedMod) ||
				hasPosixDollarRef(trimmedMod) || isNodeDangerousModuleName(trimmedMod) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX node dangerous preload module"))
				return
			}
			out = append(out, windowsDesktopCandidatesFromString(trimmedMod, true)...)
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
		case tok == "-r" || tok == "--require" || tok == "--import" ||
			tok == "--loader" || tok == "--experimental-loader":
			if i+1 < len(args) {
				i++
				inspectNodePreload(args[i])
			}
		case strings.HasPrefix(tok, "--require="):
			inspectNodePreload(strings.TrimPrefix(tok, "--require="))
		case strings.HasPrefix(tok, "--import="):
			inspectNodePreload(strings.TrimPrefix(tok, "--import="))
		case strings.HasPrefix(tok, "--loader="):
			inspectNodePreload(strings.TrimPrefix(tok, "--loader="))
		case strings.HasPrefix(tok, "--experimental-loader="):
			inspectNodePreload(strings.TrimPrefix(tok, "--experimental-loader="))
		}
	}
	for _, s := range scripts {
		out = append(out, analyzePosixNodeCode(s)...)
	}
	return out
}

func analyzePosixRubyCode(code string) []*permission.Desktop {
	return analyzePosixRubyCode3562(code)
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
			case 'r':
				var req string
				if j+1 < len(tok) {
					req = tok[j+1:]
				} else if i+1 < len(args) {
					i++
					req = args[i]
				}
				switch asciiLowerString(strings.TrimSpace(req)) {
				case "erb", "open3", "pty", "fiddle", "win32ole":
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX ruby dangerous -r require "+req))
				}
				j = len(tok)
			case 'I', 'F', 'C':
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
	return analyzePosixPHPCode3562(code)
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
