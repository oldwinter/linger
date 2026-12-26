package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// KotlinContract captures CoreBridge contract usages extracted from Android Kotlin + JNI C sources.
type KotlinContract struct {
	SchemaVersion             int
	DispatchCalls             []CallSite
	SnapshotCalls             []CallSite
	HostOps                   map[string]string
	EventHandlers             []CallSite
	CExportsUsed              map[string]bool
	JNIExports                map[string]bool
	ExternalNatives           map[string]bool
	WorkspaceScopedActions    map[string]bool
	WorkspaceUnscopedPrefixes map[string]bool
	DTOs                      []ClientDTO
}

func extractKotlinContract(repoRoot string) (*KotlinContract, error) {
	c := &KotlinContract{
		HostOps:                   map[string]string{},
		CExportsUsed:              map[string]bool{},
		JNIExports:                map[string]bool{},
		ExternalNatives:           map[string]bool{},
		WorkspaceScopedActions:    map[string]bool{},
		WorkspaceUnscopedPrefixes: map[string]bool{},
	}

	ktRoot := filepath.Join(repoRoot, "mobile", "android", "app", "src", "main", "kotlin")
	var ktFiles []string
	err := filepath.WalkDir(ktRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !d.IsDir() && strings.HasSuffix(d.Name(), ".kt") {
			ktFiles = append(ktFiles, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk Android kotlin sources: %w", err)
	}
	sort.Strings(ktFiles)

	for _, full := range ktFiles {
		raw, rErr := os.ReadFile(full)
		if rErr != nil {
			return nil, rErr
		}
		rel := relPath(repoRoot, full)
		toks := lexCLike(string(raw), false)

		extractKotlinCalls(toks, rel, c)

		if strings.HasSuffix(rel, "/core/HostBridge.kt") {
			extractKotlinHostOps(toks, rel, c)
		}
		if strings.HasSuffix(rel, "/core/CoreBridge.kt") {
			extractKotlinExternalNatives(toks, c)
		}
		if strings.HasSuffix(rel, "/core/LingerAppViewModel.kt") {
			extractKotlinEventHandlers(toks, rel, c)
		}
		if strings.HasSuffix(rel, "/core/WorkspaceRequest.kt") {
			extractKotlinWorkspaceAction(toks, c)
		}
		if strings.Contains(rel, "/core/") {
			if strings.HasSuffix(rel, "/core/CoreModels.kt") {
				extractKotlinSchemaVersion(toks, c)
			}
			extractKotlinDTOs(toks, rel, c)
		}
	}

	// Parse Android JNI bridge (lingercore_jni.c).
	jniPath := filepath.Join(repoRoot, "mobile", "android", "app", "src", "main", "cpp", "lingercore_jni.c")
	jniRaw, err := os.ReadFile(jniPath)
	if err != nil {
		return nil, fmt.Errorf("read lingercore_jni.c: %w", err)
	}
	jniToks := lexCLike(string(jniRaw), false)
	for _, tk := range jniToks {
		if tk.kind != tokIdent {
			continue
		}
		if strings.HasPrefix(tk.text, "linger_") {
			c.CExportsUsed[tk.text] = true
		}
		const jniPrefix = "Java_dev_oldwinter_lingerx_core_CoreBridge_"
		if strings.HasPrefix(tk.text, jniPrefix) {
			method := strings.TrimPrefix(tk.text, jniPrefix)
			c.JNIExports[method] = true
		}
	}

	return c, nil
}

func extractKotlinCalls(toks []tokenItem, rel string, c *KotlinContract) {
	n := len(toks)
	for i := 0; i < n; i++ {
		if toks[i].kind != tokIdent {
			continue
		}

		// Match `dispatch(...)`, `CoreBridge.dispatch(...)`, `dispatchTeardown(...)`
		if (toks[i].text == "dispatch" || toks[i].text == "dispatchTeardown") && i+1 < n && toks[i+1].text == "(" {
			if i > 0 && toks[i-1].kind == tokIdent && toks[i-1].text == "fun" {
				continue
			}
			argsEnd := findMatchingDelim(toks, i+1, "(", ")")
			args := splitTopLevelArgs(toks[i+2 : argsEnd])
			if actionLit, ok := extractKotlinActionArg(args); ok {
				c.DispatchCalls = append(c.DispatchCalls, CallSite{
					Value: actionLit.text,
					File:  rel,
					Line:  actionLit.line,
				})
			}
		}

		// Match `CoreBridge.snapshot(scopes = listOf(...))` or `snapshot(listOf(...))`
		if toks[i].text == "snapshot" && i+1 < n && toks[i+1].text == "(" {
			if i > 0 && toks[i-1].kind == tokIdent && toks[i-1].text == "fun" {
				continue
			}
			argsEnd := findMatchingDelim(toks, i+1, "(", ")")
			for j := i + 2; j+1 < argsEnd; j++ {
				if toks[j].kind == tokIdent && toks[j].text == "listOf" && toks[j+1].text == "(" {
					listEnd := findMatchingDelim(toks, j+1, "(", ")")
					for k := j + 2; k < listEnd; k++ {
						if toks[k].kind == tokString && isStaticWireLiteral(toks[k].text) {
							c.SnapshotCalls = append(c.SnapshotCalls, CallSite{
								Value: toks[k].text,
								File:  rel,
								Line:  toks[k].line,
							})
						}
					}
				}
			}
		}
	}
}

func splitTopLevelArgs(toks []tokenItem) [][]tokenItem {
	var args [][]tokenItem
	var cur []tokenItem
	depth := 0
	for _, tk := range toks {
		switch tk.text {
		case "(", "[", "{":
			depth++
		case ")", "]", "}":
			if depth > 0 {
				depth--
			}
		case ",":
			if depth == 0 {
				args = append(args, cur)
				cur = nil
				continue
			}
		}
		cur = append(cur, tk)
	}
	if len(cur) > 0 {
		args = append(args, cur)
	}
	return args
}

func extractKotlinActionArg(args [][]tokenItem) (tokenItem, bool) {
	// The Go registry validates names. Filtering by shape here would silently
	// drop misspelled literals such as "rooms-sendMessage" from the audit.
	// Named parameter `type = "foo.bar"` takes priority.
	for _, arg := range args {
		if len(arg) >= 2 && arg[0].kind == tokIdent && arg[0].text == "type" && arg[1].text == "=" {
			return kotlinActionLiteral(arg[2:])
		}
	}
	// Positional: arg[0] for dispatch("foo.bar", ...) or arg[1] for dispatch(visit, "foo.bar", ...).
	for idx := 0; idx < len(args) && idx < 2; idx++ {
		if len(args[idx]) == 1 && args[idx][0].kind == tokString {
			return kotlinActionLiteral(args[idx])
		}
	}
	return tokenItem{}, false
}

func kotlinActionLiteral(arg []tokenItem) (tokenItem, bool) {
	if len(arg) != 1 || arg[0].kind != tokString {
		return tokenItem{}, false
	}
	tok := arg[0]
	// Only a source-level template makes a literal dynamic. A dollar
	// produced by \$ or \u0024 is part of the action name.
	s := tok.quotedBody
	if s == "" {
		s = tok.text // Triple-quoted strings keep their backslashes.
	}
	var value strings.Builder
	for len(s) > 0 {
		if s[0] == '$' {
			next, _ := utf8.DecodeRuneInString(s[1:])
			if next == '{' || next == '`' || next == '_' || unicode.IsLetter(next) {
				return tokenItem{}, false
			}
		}
		if tok.quotedBody != "" && s[0] == '\\' && len(s) > 1 {
			switch s[1] {
			case '$', '\'':
				value.WriteByte(s[1])
				s = s[2:]
				continue
			case 't', 'b', 'n', 'r', '"', '\\', 'u':
				if r, _, rest, err := strconv.UnquoteChar(s, '"'); err == nil {
					value.WriteRune(r)
					s = rest
					continue
				}
			}
		}
		value.WriteByte(s[0])
		s = s[1:]
	}
	tok.text = value.String()
	return tok, true
}

func extractKotlinHostOps(toks []tokenItem, rel string, c *KotlinContract) {
	// Locate `when (req.op) { ... }`
	n := len(toks)
	for i := 0; i+6 < n; i++ {
		if toks[i].kind == tokIdent && toks[i].text == "when" &&
			toks[i+1].text == "(" &&
			toks[i+2].kind == tokIdent && toks[i+2].text == "req" &&
			toks[i+3].text == "." &&
			toks[i+4].kind == tokIdent && toks[i+4].text == "op" &&
			toks[i+5].text == ")" {
			braceIdx := i + 6
			for braceIdx < n && toks[braceIdx].text != "{" {
				braceIdx++
			}
			if braceIdx >= n {
				return
			}
			end := findMatchingDelim(toks, braceIdx, "{", "}")
			extractKotlinWhenStrings(toks[braceIdx+1:end], rel, c.HostOps)
			return
		}
	}
}

func extractKotlinEventHandlers(toks []tokenItem, rel string, c *KotlinContract) {
	// Locate `when (event.type) { ... }` inside handleCoreEvent
	n := len(toks)
	for i := 0; i+6 < n; i++ {
		if toks[i].kind == tokIdent && toks[i].text == "when" &&
			toks[i+1].text == "(" &&
			toks[i+2].kind == tokIdent && toks[i+2].text == "event" &&
			toks[i+3].text == "." &&
			toks[i+4].kind == tokIdent && toks[i+4].text == "type" &&
			toks[i+5].text == ")" {
			braceIdx := i + 6
			for braceIdx < n && toks[braceIdx].text != "{" {
				braceIdx++
			}
			if braceIdx >= n {
				return
			}
			end := findMatchingDelim(toks, braceIdx, "{", "}")
			found := map[string]string{}
			extractKotlinWhenStrings(toks[braceIdx+1:end], rel, found)
			for ev, loc := range found {
				line := 0
				if idx := strings.LastIndex(loc, ":"); idx >= 0 {
					line, _ = strconv.Atoi(loc[idx+1:])
				}
				c.EventHandlers = append(c.EventHandlers, CallSite{
					Value: ev,
					File:  rel,
					Line:  line,
				})
			}
			return
		}
	}
}

// extractKotlinWhenStrings collects string literals directly before `->` at
// brace depth 0 inside a Kotlin `when` block.
func extractKotlinWhenStrings(body []tokenItem, rel string, out map[string]string) {
	depth := 0
	var pending []tokenItem
	for i := 0; i < len(body); i++ {
		tk := body[i]
		switch tk.text {
		case "{":
			depth++
			pending = nil
			continue
		case "}":
			if depth > 0 {
				depth--
			}
			pending = nil
			continue
		}
		if depth != 0 {
			continue
		}
		if tk.text == "->" {
			for _, p := range pending {
				if p.kind == tokString {
					out[p.text] = fmt.Sprintf("%s:%d", rel, p.line)
				}
			}
			pending = nil
			continue
		}
		if tk.kind == tokString || tk.text == "," {
			pending = append(pending, tk)
		} else {
			pending = nil
		}
	}
}

func extractKotlinExternalNatives(toks []tokenItem, c *KotlinContract) {
	for i := 0; i+2 < len(toks); i++ {
		if toks[i].kind == tokIdent && toks[i].text == "external" &&
			toks[i+1].kind == tokIdent && toks[i+1].text == "fun" &&
			toks[i+2].kind == tokIdent {
			c.ExternalNatives[toks[i+2].text] = true
		}
	}
}

func extractKotlinWorkspaceAction(toks []tokenItem, c *KotlinContract) {
	n := len(toks)
	for i := 0; i+2 < n; i++ {
		if toks[i].kind == tokIdent && toks[i].text == "fun" &&
			toks[i+1].kind == tokIdent && toks[i+1].text == "workspaceAction" {
			braceIdx := i + 2
			for braceIdx < n && toks[braceIdx].text != "{" {
				braceIdx++
			}
			if braceIdx >= n {
				return
			}
			end := findMatchingDelim(toks, braceIdx, "{", "}")
			body := toks[braceIdx+1 : end]
			// Find both `when (...) { ... }` blocks inside workspaceAction.
			for j := 0; j < len(body); j++ {
				if body[j].kind == tokIdent && body[j].text == "when" {
					wb := j + 1
					for wb < len(body) && body[wb].text != "{" {
						wb++
					}
					if wb >= len(body) {
						break
					}
					we := findMatchingDelim(body, wb, "{", "}")
					extractKotlinWhenBoolBranches(body[wb+1:we], c.WorkspaceScopedActions, c.WorkspaceUnscopedPrefixes)
					j = we
				}
			}
			return
		}
	}
}

func extractKotlinWhenBoolBranches(body []tokenItem, trueOut, falseOut map[string]bool) {
	depth := 0
	var pending []string
	for i := 0; i < len(body); i++ {
		tk := body[i]
		switch tk.text {
		case "{":
			depth++
			pending = nil
			continue
		case "}":
			if depth > 0 {
				depth--
			}
			pending = nil
			continue
		}
		if depth != 0 {
			continue
		}
		if tk.text == "->" {
			// Look ahead for `return true`, `true`, `return false`, or `false`.
			k := i + 1
			if k < len(body) && body[k].kind == tokIdent && body[k].text == "return" {
				k++
			}
			if k < len(body) && body[k].kind == tokIdent {
				if body[k].text == "true" {
					for _, s := range pending {
						trueOut[s] = true
					}
				} else if body[k].text == "false" {
					for _, s := range pending {
						falseOut[s] = true
					}
				}
			}
			pending = nil
			continue
		}
		if tk.kind == tokString {
			pending = append(pending, tk.text)
		} else if tk.text != "," {
			pending = nil
		}
	}
}

func extractKotlinSchemaVersion(toks []tokenItem, c *KotlinContract) {
	for i := 0; i+4 < len(toks); i++ {
		if toks[i].kind == tokIdent && toks[i].text == "CORE_SCHEMA_VERSION" {
			for j := i + 1; j < i+6 && j < len(toks); j++ {
				if toks[j].text == "=" && j+1 < len(toks) && toks[j+1].kind == tokNumber {
					if v, err := strconv.Atoi(toks[j+1].text); err == nil {
						c.SchemaVersion = v
						return
					}
				}
			}
		}
	}
}

func extractKotlinDTOs(toks []tokenItem, rel string, c *KotlinContract) {
	n := len(toks)
	for i := 0; i+4 < n; i++ {
		if toks[i].text != "@" || toks[i+1].kind != tokIdent || toks[i+1].text != "Serializable" {
			continue
		}
		// Advance past modifiers/annotations to `data class <Name>(`.
		j := i + 2
		for j < n && j < i+12 {
			if toks[j].kind == tokIdent && toks[j].text == "data" &&
				j+3 < n && toks[j+1].kind == tokIdent && toks[j+1].text == "class" &&
				toks[j+2].kind == tokIdent {
				className := toks[j+2].text
				classLine := toks[j+2].line
				parenIdx := j + 3
				for parenIdx < n && toks[parenIdx].text != "(" && toks[parenIdx].text != "{" {
					parenIdx++
				}
				if parenIdx >= n || toks[parenIdx].text != "(" {
					break
				}
				parenEnd := findMatchingDelim(toks, parenIdx, "(", ")")
				keys := extractKotlinCtorWireKeys(toks[parenIdx+1 : parenEnd])
				if len(keys) > 0 {
					c.DTOs = append(c.DTOs, ClientDTO{
						Name: className,
						File: rel,
						Line: classLine,
						Keys: keys,
					})
				}
				i = parenEnd
				break
			}
			j++
		}
	}
}

func extractKotlinCtorWireKeys(params []tokenItem) map[string]bool {
	keys := map[string]bool{}
	args := splitTopLevelArgs(params)
	for _, arg := range args {
		if len(arg) == 0 {
			continue
		}
		// Skip @Transient fields.
		transient := false
		serialName := ""
		propName := ""
		for i := 0; i < len(arg); i++ {
			if arg[i].text == "@" && i+1 < len(arg) && arg[i+1].kind == tokIdent {
				ann := arg[i+1].text
				if ann == "Transient" {
					transient = true
					break
				}
				if ann == "SerialName" && i+3 < len(arg) && arg[i+2].text == "(" && arg[i+3].kind == tokString {
					serialName = arg[i+3].text
				}
			}
			if arg[i].kind == tokIdent && (arg[i].text == "val" || arg[i].text == "var") && i+1 < len(arg) && arg[i+1].kind == tokIdent {
				propName = arg[i+1].text
				break
			}
		}
		if transient {
			continue
		}
		if serialName != "" {
			keys[serialName] = true
		} else if propName != "" {
			keys[propName] = true
		}
	}
	return keys
}

func sortStringsMapKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
