package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// CallSite records a parsed token literal and its source location.
type CallSite struct {
	Value string
	File  string
	Line  int
}

// ClientDTO records a Swift or Kotlin DTO's declared JSON wire keys.
type ClientDTO struct {
	Name string
	File string
	Line int
	Keys map[string]bool
}

// SwiftContract captures CoreBridge contract usages extracted from iOS Swift sources.
type SwiftContract struct {
	SchemaVersion int
	DispatchCalls []CallSite
	SnapshotCalls []CallSite
	HostOps       map[string]string
	EventHandlers []CallSite
	CExportsUsed  map[string]bool
	DTOs          []ClientDTO
}

type tokKind int

const (
	tokIdent tokKind = iota
	tokString
	tokNumber
	tokPunct
)

type tokenItem struct {
	kind       tokKind
	text       string
	line       int
	quotedBody string // Ordinary string before unescaping, for Kotlin template detection.
}

// lexCLike tokenizes Swift or Kotlin source while stripping // and nested /* */
// comments and decoding standard/multiline string literals cleanly.
func lexCLike(src string, supportRawSwift bool) []tokenItem {
	var out []tokenItem
	n := len(src)
	i := 0
	line := 1

	for i < n {
		ch := src[i]

		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' {
			i++
			continue
		}
		if ch == '\n' {
			line++
			i++
			continue
		}

		// Line comment
		if ch == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}

		// Nested block comment (Swift and Kotlin both allow nested /* /* */ */)
		if ch == '/' && i+1 < n && src[i+1] == '*' {
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if src[i] == '\n' {
					line++
					i++
				} else if src[i] == '/' && i+1 < n && src[i+1] == '*' {
					depth++
					i += 2
				} else if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					depth--
					i += 2
				} else {
					i++
				}
			}
			continue
		}

		// Swift extended string literal #"..."# or #"""..."""#
		if supportRawSwift && ch == '#' {
			hashCount := 0
			j := i
			for j < n && src[j] == '#' {
				hashCount++
				j++
			}
			if j < n && src[j] == '"' {
				startLine := line
				val, nextIdx, linesAdded := readSwiftExtendedString(src, j, hashCount)
				line += linesAdded
				i = nextIdx
				out = append(out, tokenItem{kind: tokString, text: val, line: startLine})
				continue
			}
		}

		// Triple-quoted string literal
		if ch == '"' && i+2 < n && src[i+1] == '"' && src[i+2] == '"' {
			startLine := line
			i += 3
			var sb strings.Builder
			for i < n {
				if src[i] == '"' && i+2 < n && src[i+1] == '"' && src[i+2] == '"' {
					i += 3
					break
				}
				if src[i] == '\n' {
					line++
				}
				sb.WriteByte(src[i])
				i++
			}
			out = append(out, tokenItem{kind: tokString, text: sb.String(), line: startLine})
			continue
		}

		// Regular double-quoted string literal
		if ch == '"' {
			startLine := line
			i++
			start := i
			var sb strings.Builder
			for i < n && src[i] != '"' {
				if src[i] == '\n' {
					line++
					i++
					break
				}
				if src[i] == '\\' && i+1 < n {
					// Keep interpolation markers recognizable so dynamic strings aren't
					// misclassified as pure static literals.
					if src[i+1] == '(' {
						sb.WriteString(`\(`)
						i += 2
						continue
					}
					sb.WriteByte(src[i+1])
					i += 2
					continue
				}
				sb.WriteByte(src[i])
				i++
			}
			body := src[start:i]
			if i < n && src[i] == '"' {
				i++
			}
			out = append(out, tokenItem{kind: tokString, text: sb.String(), line: startLine, quotedBody: body})
			continue
		}

		// Char literal in Kotlin / C
		if ch == '\'' {
			i++
			for i < n && src[i] != '\'' {
				if src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == '\n' {
					line++
					break
				}
				i++
			}
			if i < n && src[i] == '\'' {
				i++
			}
			continue
		}

		// Identifier (or backtick-quoted identifier in Swift/Kotlin)
		if ch == '`' {
			startLine := line
			i++
			start := i
			for i < n && src[i] != '`' && src[i] != '\n' {
				i++
			}
			ident := src[start:i]
			if i < n && src[i] == '`' {
				i++
			}
			out = append(out, tokenItem{kind: tokIdent, text: ident, line: startLine})
			continue
		}

		if isIdentStart(ch) {
			startLine := line
			start := i
			for i < n && isIdentPart(src[i]) {
				i++
			}
			out = append(out, tokenItem{kind: tokIdent, text: src[start:i], line: startLine})
			continue
		}

		// Number literal
		if ch >= '0' && ch <= '9' {
			startLine := line
			start := i
			for i < n && ((src[i] >= '0' && src[i] <= '9') || src[i] == '_') {
				i++
			}
			out = append(out, tokenItem{kind: tokNumber, text: strings.ReplaceAll(src[start:i], "_", ""), line: startLine})
			continue
		}

		// Two-char punctuation tokens of interest
		if ch == '-' && i+1 < n && src[i+1] == '>' {
			out = append(out, tokenItem{kind: tokPunct, text: "->", line: line})
			i += 2
			continue
		}
		if ch == '=' && i+1 < n && src[i+1] == '=' {
			out = append(out, tokenItem{kind: tokPunct, text: "==", line: line})
			i += 2
			continue
		}

		out = append(out, tokenItem{kind: tokPunct, text: string(ch), line: line})
		i++
	}
	return out
}

func readSwiftExtendedString(src string, quotePos int, hashCount int) (string, int, int) {
	n := len(src)
	linesAdded := 0
	closingHashes := strings.Repeat("#", hashCount)
	if quotePos+2 < n && src[quotePos+1] == '"' && src[quotePos+2] == '"' {
		i := quotePos + 3
		delim := `"""` + closingHashes
		start := i
		for i < n {
			if strings.HasPrefix(src[i:], delim) {
				return src[start:i], i + len(delim), linesAdded
			}
			if src[i] == '\n' {
				linesAdded++
			}
			i++
		}
		return src[start:], n, linesAdded
	}
	i := quotePos + 1
	delim := `"` + closingHashes
	start := i
	for i < n {
		if strings.HasPrefix(src[i:], delim) {
			return src[start:i], i + len(delim), linesAdded
		}
		if src[i] == '\n' {
			linesAdded++
		}
		i++
	}
	return src[start:], n, linesAdded
}

func isIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isIdentPart(b byte) bool {
	return isIdentStart(b) || (b >= '0' && b <= '9')
}

func extractSwiftContract(repoRoot string) (*SwiftContract, error) {
	c := &SwiftContract{
		HostOps:      map[string]string{},
		CExportsUsed: map[string]bool{},
	}

	iosDir := filepath.Join(repoRoot, "mobile", "ios")
	var swiftFiles []string
	err := filepath.WalkDir(iosDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			base := d.Name()
			if base == ".build" || base == "LingerXTests" || base == "LingerXUITests" || base == "Tests" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(d.Name(), ".swift") {
			swiftFiles = append(swiftFiles, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk mobile/ios: %w", err)
	}
	sort.Strings(swiftFiles)

	for _, full := range swiftFiles {
		raw, rErr := os.ReadFile(full)
		if rErr != nil {
			return nil, rErr
		}
		rel := relPath(repoRoot, full)
		toks := lexCLike(string(raw), true)

		isMockFile := strings.HasSuffix(rel, "/CoreBridgeProtocol.swift")
		isBridgeModelFile := strings.Contains(rel, "/Packages/LingerCoreBridge/Sources/LingerCoreBridge/")
		isHostRouter := strings.HasSuffix(rel, "/HostBridgeRouter.swift")
		isRuntime := strings.HasSuffix(rel, "/CoreBridgeRuntime.swift")
		isAppStore := strings.HasSuffix(rel, "/LingerAppStore.swift")

		if !isMockFile {
			extractSwiftCalls(toks, rel, c)
		}
		if isHostRouter {
			extractSwiftHostOps(toks, rel, c)
		}
		if isRuntime {
			for _, tk := range toks {
				if tk.kind == tokIdent && strings.HasPrefix(tk.text, "linger_") {
					c.CExportsUsed[tk.text] = true
				}
			}
		}
		if isAppStore {
			extractSwiftEventHandlers(toks, rel, c)
		}
		if isBridgeModelFile {
			if strings.HasSuffix(rel, "/CoreBridgeModels.swift") {
				extractSwiftSchemaVersion(toks, c)
			}
			extractSwiftDTOs(toks, rel, c)
		}
	}

	return c, nil
}

func extractSwiftCalls(toks []tokenItem, rel string, c *SwiftContract) {
	n := len(toks)
	for i := 0; i < n; i++ {
		if toks[i].kind != tokIdent {
			continue
		}
		// Match `.dispatch(type: "...")`
		if toks[i].text == "dispatch" && i+1 < n && toks[i+1].text == "(" {
			// Skip function declarations (`func dispatch(...)`)
			if i > 0 && toks[i-1].kind == tokIdent && toks[i-1].text == "func" {
				continue
			}
			argsEnd := findMatchingDelim(toks, i+1, "(", ")")
			for j := i + 2; j+2 < argsEnd; j++ {
				if toks[j].kind == tokIdent && toks[j].text == "type" &&
					toks[j+1].text == ":" && toks[j+2].kind == tokString {
					val := toks[j+2].text
					if isStaticWireLiteral(val) {
						c.DispatchCalls = append(c.DispatchCalls, CallSite{
							Value: val,
							File:  rel,
							Line:  toks[j+2].line,
						})
					}
					break
				}
			}
		}

		// Match `.snapshot(scopes: ["core", "settings"], ...)`
		if toks[i].text == "snapshot" && i+1 < n && toks[i+1].text == "(" {
			if i > 0 && toks[i-1].kind == tokIdent && toks[i-1].text == "func" {
				continue
			}
			argsEnd := findMatchingDelim(toks, i+1, "(", ")")
			for j := i + 2; j+2 < argsEnd; j++ {
				if toks[j].kind == tokIdent && toks[j].text == "scopes" &&
					toks[j+1].text == ":" && toks[j+2].text == "[" {
					arrEnd := findMatchingDelim(toks, j+2, "[", "]")
					for k := j + 3; k < arrEnd; k++ {
						if toks[k].kind == tokString && isStaticWireLiteral(toks[k].text) {
							c.SnapshotCalls = append(c.SnapshotCalls, CallSite{
								Value: toks[k].text,
								File:  rel,
								Line:  toks[k].line,
							})
						}
					}
					break
				}
			}
		}
	}
}

func extractSwiftHostOps(toks []tokenItem, rel string, c *SwiftContract) {
	// Locate `switch req.op { ... }`
	n := len(toks)
	for i := 0; i+4 < n; i++ {
		if toks[i].kind == tokIdent && toks[i].text == "switch" &&
			toks[i+1].kind == tokIdent && toks[i+1].text == "req" &&
			toks[i+2].text == "." &&
			toks[i+3].kind == tokIdent && toks[i+3].text == "op" {
			braceIdx := i + 4
			for braceIdx < n && toks[braceIdx].text != "{" {
				braceIdx++
			}
			if braceIdx >= n {
				return
			}
			end := findMatchingDelim(toks, braceIdx, "{", "}")
			extractSwitchCaseStrings(toks[braceIdx+1:end], rel, c.HostOps)
			return
		}
	}
}

func extractSwiftEventHandlers(toks []tokenItem, rel string, c *SwiftContract) {
	// Locate `switch envelope.type { ... }`
	n := len(toks)
	for i := 0; i+4 < n; i++ {
		if toks[i].kind == tokIdent && toks[i].text == "switch" &&
			toks[i+1].kind == tokIdent && toks[i+1].text == "envelope" &&
			toks[i+2].text == "." &&
			toks[i+3].kind == tokIdent && toks[i+3].text == "type" {
			braceIdx := i + 4
			for braceIdx < n && toks[braceIdx].text != "{" {
				braceIdx++
			}
			if braceIdx >= n {
				return
			}
			end := findMatchingDelim(toks, braceIdx, "{", "}")
			found := map[string]string{}
			extractSwitchCaseStrings(toks[braceIdx+1:end], rel, found)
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

// extractSwitchCaseStrings collects string literals directly inside top-level
// `case "a", "b":` clauses of a Swift switch block (brace depth 0).
func extractSwitchCaseStrings(body []tokenItem, rel string, out map[string]string) {
	depth := 0
	for i := 0; i < len(body); i++ {
		switch body[i].text {
		case "{":
			depth++
			continue
		case "}":
			if depth > 0 {
				depth--
			}
			continue
		}
		if depth != 0 {
			continue
		}
		if body[i].kind == tokIdent && body[i].text == "case" {
			for j := i + 1; j < len(body) && body[j].text != ":"; j++ {
				if body[j].kind == tokString {
					out[body[j].text] = fmt.Sprintf("%s:%d", rel, body[j].line)
				}
			}
		}
	}
}

func extractSwiftSchemaVersion(toks []tokenItem, c *SwiftContract) {
	for i := 0; i+4 < len(toks); i++ {
		if toks[i].kind == tokIdent && toks[i].text == "schemaVersion" {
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

func extractSwiftDTOs(toks []tokenItem, rel string, c *SwiftContract) {
	n := len(toks)
	braceDepth := 0
	for i := 0; i < n; i++ {
		if toks[i].text == "{" {
			braceDepth++
			continue
		}
		if toks[i].text == "}" {
			if braceDepth > 0 {
				braceDepth--
			}
			continue
		}
		// Top-level struct declarations only.
		if braceDepth != 0 {
			continue
		}
		if toks[i].kind != tokIdent || toks[i].text != "struct" || i+2 >= n || toks[i+1].kind != tokIdent {
			continue
		}
		structName := toks[i+1].text
		structLine := toks[i+1].line

		// Find opening `{` and verify Codable/Decodable/Encodable conformance.
		j := i + 2
		codable := false
		for j < n && toks[j].text != "{" {
			if toks[j].kind == tokIdent && (toks[j].text == "Codable" || toks[j].text == "Decodable" || toks[j].text == "Encodable") {
				codable = true
			}
			j++
		}
		if !codable || j >= n {
			continue
		}
		end := findMatchingDelim(toks, j, "{", "}")
		body := toks[j+1 : end]
		keys := extractSwiftStructWireKeys(body)
		if len(keys) > 0 {
			c.DTOs = append(c.DTOs, ClientDTO{
				Name: structName,
				File: rel,
				Line: structLine,
				Keys: keys,
			})
		}
		i = end
	}
}

func extractSwiftStructWireKeys(body []tokenItem) map[string]bool {
	// Prefer explicit `enum CodingKeys: String, CodingKey { ... }` when present.
	for i := 0; i+3 < len(body); i++ {
		if body[i].kind == tokIdent && body[i].text == "enum" &&
			body[i+1].kind == tokIdent && body[i+1].text == "CodingKeys" {
			j := i + 2
			for j < len(body) && body[j].text != "{" {
				j++
			}
			if j >= len(body) {
				break
			}
			end := findMatchingDelim(body, j, "{", "}")
			return parseSwiftCodingKeys(body[j+1 : end])
		}
	}

	// Otherwise extract direct stored properties at struct brace depth 0.
	keys := map[string]bool{}
	depth := 0
	for i := 0; i < len(body); i++ {
		if body[i].text == "{" {
			depth++
			continue
		}
		if body[i].text == "}" {
			if depth > 0 {
				depth--
			}
			continue
		}
		if depth != 0 {
			continue
		}
		if body[i].kind == tokIdent && (body[i].text == "let" || body[i].text == "var") {
			// Skip static properties (not encoded in Codable).
			if i > 0 && body[i-1].kind == tokIdent && body[i-1].text == "static" {
				continue
			}
			if i+2 >= len(body) || body[i+1].kind != tokIdent || body[i+2].text != ":" {
				continue
			}
			propName := body[i+1].text
			// Skip computed properties (`var foo: Type { ... }` on same statement).
			isComputed := false
			for k := i + 3; k < len(body); k++ {
				if body[k].line != body[i].line {
					break
				}
				if body[k].text == "{" {
					isComputed = true
					break
				}
				if body[k].text == "=" {
					break
				}
			}
			if !isComputed {
				keys[propName] = true
			}
		}
	}
	return keys
}

func parseSwiftCodingKeys(body []tokenItem) map[string]bool {
	keys := map[string]bool{}
	n := len(body)
	for i := 0; i < n; i++ {
		if body[i].kind != tokIdent || body[i].text != "case" {
			continue
		}
		j := i + 1
		for j < n {
			if body[j].kind == tokIdent && body[j].text == "case" {
				break
			}
			if body[j].kind != tokIdent {
				j++
				continue
			}
			caseIdent := body[j].text
			if j+2 < n && body[j+1].text == "=" && body[j+2].kind == tokString {
				keys[body[j+2].text] = true
				j += 3
			} else {
				keys[caseIdent] = true
				j++
			}
			if j < n && body[j].text == "," {
				j++
				continue
			}
			break
		}
		i = j - 1
	}
	return keys
}

func findMatchingDelim(toks []tokenItem, openIdx int, openStr, closeStr string) int {
	depth := 0
	for i := openIdx; i < len(toks); i++ {
		if toks[i].text == openStr {
			depth++
		} else if toks[i].text == closeStr {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return len(toks) - 1
}

func isStaticWireLiteral(s string) bool {
	if s == "" {
		return false
	}
	if strings.Contains(s, `\(`) || strings.Contains(s, "$") {
		return false
	}
	return true
}
