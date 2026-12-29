package reminder

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

var jqBlockedPrecheckTokens = map[string]struct{}{
	"$ENV":            {},
	"env":             {},
	"input_filename":  {},
	"debug":           {},
	"import":          {},
	"include":         {},
	"module":          {},
	"modulemeta":      {},
	"get_jq_origin":   {},
	"get_prog_origin": {},
	"get_search_list": {},
}

type precheckJQScopeKind uint8

const (
	precheckJQScopeInterp precheckJQScopeKind = iota
	precheckJQScopeParen
	precheckJQScopeBracket
	precheckJQScopeObject
)

type precheckJQScope struct {
	kind      precheckJQScopeKind
	expectKey bool
}

func validateReadOnlyJQArgs(args []string) bool {
	_, files, nullInput, ok := parseReadOnlyJQArgs(args)
	if !ok {
		return false
	}
	if len(files) == 0 && !nullInput {
		return false
	}
	for _, file := range files {
		if !isSafeRelativePrecheckPath(file) {
			return false
		}
	}
	return true
}

func parseReadOnlyJQArgs(args []string) (filter string, files []string, nullInput, ok bool) {
	afterDoubleDash := false
	var positionals []string

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			switch arg {
			case "--exit-status", "--raw-output", "--compact-output", "--sort-keys", "--monochrome-output", "--slurp":
				continue
			case "--null-input":
				nullInput = true
				continue
			case "--arg", "--argjson":
				if i+1 >= len(args) || i+2 >= len(args) {
					return "", nil, false, false
				}
				if !isValidPrecheckJQArgName(args[i+1]) {
					return "", nil, false, false
				}
				i += 2
				continue
			default:
				return "", nil, false, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'e', 'r', 'c', 'S', 'M', 's':
				case 'n':
					nullInput = true
				default:
					return "", nil, false, false
				}
			}
			continue
		}
		positionals = append(positionals, arg)
	}
	if len(positionals) == 0 {
		return "", nil, false, false
	}
	filter = positionals[0]
	if err := validatePrecheckJQFilter(filter); err != nil {
		return "", nil, false, false
	}
	return filter, positionals[1:], nullInput, true
}

// validatePrecheckJQFilter lexically scans a jq filter expression, tracking
// string literals, nested \(...) string interpolations, container scopes, and
// # line comments so module directives, file-loading metadata calls, and
// environment accessors cannot be smuggled while preserving legitimate string
// literals, .field accesses, and {key: val} / {key} object construction keys.
func validatePrecheckJQFilter(filter string) error {
	if !utf8.ValidString(filter) {
		return errors.New("jq filter contains invalid UTF-8")
	}
	if strings.TrimSpace(filter) == "" {
		return errors.New("jq filter expression is empty")
	}
	if strings.ContainsRune(filter, '\x00') {
		return errors.New("jq filter contains null byte")
	}

	inString := false
	var scopes []precheckJQScope
	consumeObjectKeySlot := func() {
		if n := len(scopes); n > 0 && scopes[n-1].kind == precheckJQScopeObject {
			scopes[n-1].expectKey = false
		}
	}

	for i := 0; i < len(filter); {
		if inString {
			ch := filter[i]
			if ch == '\\' {
				if i+1 >= len(filter) {
					return errors.New("unterminated escape sequence in jq string literal")
				}
				if filter[i+1] == '(' {
					inString = false
					scopes = append(scopes, precheckJQScope{kind: precheckJQScopeInterp})
				}
				i += 2
				continue
			}
			if ch == '"' {
				inString = false
			}
			i++
			continue
		}

		ch := filter[i]
		switch {
		case ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r':
			i++
		case ch == '#':
			next, err := skipPrecheckJQComment(filter, i)
			if err != nil {
				return err
			}
			i = next
		case ch == '"':
			consumeObjectKeySlot()
			inString = true
			i++
		case ch == '\\':
			return errors.New("unexpected backslash outside jq string literal")
		case ch == ',':
			if n := len(scopes); n > 0 && scopes[n-1].kind == precheckJQScopeObject {
				scopes[n-1].expectKey = true
			}
			i++
		case ch == '{':
			consumeObjectKeySlot()
			scopes = append(scopes, precheckJQScope{kind: precheckJQScopeObject, expectKey: true})
			i++
		case ch == '}':
			if len(scopes) == 0 || scopes[len(scopes)-1].kind != precheckJQScopeObject {
				return errors.New("unmatched closing brace in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			i++
		case ch == '[':
			consumeObjectKeySlot()
			scopes = append(scopes, precheckJQScope{kind: precheckJQScopeBracket})
			i++
		case ch == ']':
			if len(scopes) == 0 || scopes[len(scopes)-1].kind != precheckJQScopeBracket {
				return errors.New("unmatched closing bracket in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			i++
		case ch == '(':
			consumeObjectKeySlot()
			scopes = append(scopes, precheckJQScope{kind: precheckJQScopeParen})
			i++
		case ch == ')':
			if len(scopes) == 0 {
				return errors.New("unmatched closing parenthesis in jq filter")
			}
			top := scopes[len(scopes)-1]
			if top.kind != precheckJQScopeParen && top.kind != precheckJQScopeInterp {
				return errors.New("unmatched closing parenthesis in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			if top.kind == precheckJQScopeInterp {
				inString = true
			}
			i++
		case ch == '$':
			consumeObjectKeySlot()
			i++
			for i < len(filter) {
				if filter[i] == ' ' || filter[i] == '\t' || filter[i] == '\n' || filter[i] == '\r' {
					i++
					continue
				}
				if filter[i] == '#' {
					next, err := skipPrecheckJQComment(filter, i)
					if err != nil {
						return err
					}
					i = next
					continue
				}
				break
			}
			if i < len(filter) && isPrecheckJQIdentStart(filter[i]) {
				start := i
				i++
				for i < len(filter) && isPrecheckJQIdentContinue(filter[i]) {
					i++
				}
				if filter[start:i] == "ENV" {
					return errors.New(`jq filter token "$ENV" is forbidden in read-only precheck`)
				}
			}
		case isPrecheckJQIdentStart(ch):
			start := i
			i++
			for i < len(filter) && isPrecheckJQIdentContinue(filter[i]) {
				i++
			}
			tok := filter[start:i]
			isFieldAccess := start > 0 && filter[start-1] == '.' && !(start >= 2 && filter[start-2] == '.')
			isObjectKey := false
			if n := len(scopes); n > 0 && scopes[n-1].kind == precheckJQScopeObject && scopes[n-1].expectKey {
				ok, err := isPrecheckJQObjectKeyFollow(filter, i)
				if err != nil {
					return err
				}
				isObjectKey = ok
			}
			consumeObjectKeySlot()
			if !isFieldAccess && !isObjectKey {
				if _, blocked := jqBlockedPrecheckTokens[tok]; blocked {
					return fmt.Errorf("jq filter token %q is forbidden in read-only precheck", tok)
				}
			}
		default:
			consumeObjectKeySlot()
			i++
		}
	}

	if inString || len(scopes) > 0 {
		return errors.New("unterminated jq string literal, interpolation, or container")
	}
	return nil
}

func isPrecheckJQObjectKeyFollow(filter string, pos int) (bool, error) {
	i := pos
	for i < len(filter) {
		switch filter[i] {
		case ' ', '\t', '\n', '\r':
			i++
		case '#':
			next, err := skipPrecheckJQComment(filter, i)
			if err != nil {
				return false, err
			}
			i = next
		case ':':
			if i+1 < len(filter) && filter[i+1] == ':' {
				return false, nil
			}
			return true, nil
		case ',', '}':
			return true, nil
		default:
			return false, nil
		}
	}
	return false, nil
}

func isValidPrecheckJQArgName(name string) bool {
	if name == "" || name == "ENV" || !isPrecheckJQIdentStart(name[0]) {
		return false
	}
	for i := 1; i < len(name); i++ {
		if !isPrecheckJQIdentContinue(name[i]) {
			return false
		}
	}
	return true
}

func skipPrecheckJQComment(filter string, start int) (int, error) {
	i := start
	for i < len(filter) && filter[i] != '\n' && filter[i] != '\r' {
		if filter[i] == '\\' && i+1 < len(filter) && (filter[i+1] == '\n' || filter[i+1] == '\r') {
			return 0, errors.New("jq comment line continuation is forbidden in read-only precheck")
		}
		i++
	}
	return i, nil
}

func isPrecheckJQIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isPrecheckJQIdentContinue(b byte) bool {
	return isPrecheckJQIdentStart(b) || (b >= '0' && b <= '9')
}
