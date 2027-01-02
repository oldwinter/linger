package permission

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// maxScriptBytes bounds the script a command runs that is attached as
// evidence; a longer script is cut and marked so the judge stays cautious.
const maxScriptBytes = 64 << 10

// scriptInterpreters are the interpreters other than the shells in shellEvidence.
var scriptInterpreters = map[string]bool{
	"python": true, "python3": true, "node": true, "ruby": true, "perl": true,
	"deno": true, "bun": true, "tsx": true, "ts-node": true,
}

// ScriptEvidence attaches the script a shell command runs, so the judge sees
// what `python send.py` actually does. It recognizes only the plain
// "<interpreter> [flags] <file>" shape; anything else attaches nothing and the
// judge works from the command alone. A named script that cannot be read from
// the workspace is reported missing.
func ScriptEvidence(command, workspace string) *Evidence {
	if workspace == "" {
		return nil
	}
	if evidence, shell := shellEvidence(command, workspace); shell {
		return evidence
	}
	fields, ok := splitCommandFields(command)
	if !ok || len(fields) < 2 || !scriptInterpreters[filepath.Base(fields[0])] {
		return nil
	}
	// A comment, redirect or assignment such as >out/node is not the interpreter.
	if strings.HasPrefix(fields[0], "#") || strings.ContainsAny(fields[0], ";&|<>=") {
		return nil
	}
	script := ""
	for _, field := range fields[1:] {
		if strings.HasPrefix(field, "-") {
			if field == "-c" || field == "-e" || field == "--eval" {
				return nil
			}
			continue
		}
		script = field
		break
	}
	return readScript(script, workspace)
}

// readScript reads the script a command names from the workspace.
func readScript(script, workspace string) *Evidence {
	if script == "" || workspace == "" {
		return nil
	}
	path := script
	if !filepath.IsAbs(path) {
		path = filepath.Join(workspace, path)
	}
	path = filepath.Clean(path)
	relative, err := filepath.Rel(workspace, path)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return &Evidence{Missing: []string{script + " is outside the workspace and was not read"}}
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return &Evidence{Missing: []string{script + " could not be read"}}
	}
	defer root.Close()
	file, err := root.Open(relative)
	if err != nil {
		return &Evidence{Missing: []string{script + " could not be read"}}
	}
	defer file.Close()
	body, err := io.ReadAll(io.LimitReader(file, maxScriptBytes+1))
	if err != nil || !utf8.Valid(body) {
		return &Evidence{Missing: []string{script + " could not be read as text"}}
	}
	sum := sha256.Sum256(body)
	evidence := &Evidence{Script: &Script{Path: script, SHA256: hex.EncodeToString(sum[:])}}
	if len(body) > maxScriptBytes {
		body = body[:maxScriptBytes]
		evidence.Missing = []string{script + " is longer than the evidence limit; the rest was not shown"}
	}
	evidence.Script.Body = string(body)
	return evidence
}

// splitCommandFields splits a simple shell command into whitespace-separated
// words while keeping single- and double-quoted segments intact so paths with
// spaces (such as macOS Application Support or Windows user profiles) stay one
// token. Unclosed quotes return false so ScriptEvidence attaches nothing.
func splitCommandFields(command string) ([]string, bool) {
	var (
		fields  []string
		current strings.Builder
		quote   rune
		inWord  bool
	)
	for i := 0; i < len(command); {
		r, size := utf8.DecodeRuneInString(command[i:])
		if quote != 0 {
			if quote == '"' && r == '\\' && i+size < len(command) && command[i+size] == '"' {
				current.WriteByte('"')
				i += size + 1
				continue
			}
			if r == quote {
				quote = 0
				i += size
				continue
			}
			current.WriteRune(r)
			i += size
			continue
		}
		if r == '\'' || r == '"' {
			quote = r
			inWord = true
			i += size
			continue
		}
		if unicode.IsSpace(r) {
			if inWord {
				fields = append(fields, current.String())
				current.Reset()
				inWord = false
			}
			i += size
			continue
		}
		current.WriteRune(r)
		inWord = true
		i += size
	}
	if quote != 0 {
		return nil, false
	}
	if inWord {
		fields = append(fields, current.String())
	}
	return fields, true
}
