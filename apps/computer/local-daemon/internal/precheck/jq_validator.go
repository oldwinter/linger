package precheck

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

type jqScopeKind uint8

const (
	jqScopeInterp jqScopeKind = iota
	jqScopeParen
	jqScopeBracket
	jqScopeObject
)

type jqScope struct {
	kind      jqScopeKind
	expectKey bool
}

func validatePrecheckJQ(args []string, resolvedRoot string) error {
	nullInput := false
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
					return fmt.Errorf("jq %s requires a name and value", arg)
				}
				name := args[i+1]
				if !isValidJQArgName(name) {
					return fmt.Errorf("jq %s variable name %q is not allowed", arg, name)
				}
				i += 2
				continue
			default:
				return fmt.Errorf("jq flag %q is not allowed", arg)
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'e', 'r', 'c', 'S', 'M', 's':
				case 'n':
					nullInput = true
				default:
					return fmt.Errorf("jq flag %q is not allowed", arg)
				}
			}
			continue
		}
		positionals = append(positionals, arg)
	}
	if len(positionals) == 0 {
		return errors.New("jq requires a filter expression")
	}
	if err := validateJQFilter(positionals[0]); err != nil {
		return err
	}
	files := positionals[1:]
	if len(files) == 0 && !nullInput {
		return errors.New("jq requires at least one workspace file operand (or -n)")
	}
	for _, file := range files {
		if _, err := ConfinePath(resolvedRoot, file); err != nil {
			return fmt.Errorf("jq file %q rejected: %w", file, err)
		}
	}
	return nil
}

func isValidJQArgName(name string) bool {
	if name == "" || name == "ENV" || !isJQIdentStart(name[0]) {
		return false
	}
	for i := 1; i < len(name); i++ {
		if !isJQIdentContinue(name[i]) {
			return false
		}
	}
	return true
}

// validateJQFilter lexically scans a jq filter expression, tracking string
// literals, nested \(...) string interpolations, container scopes, and # line
// comments so module directives, file-loading metadata calls, and environment
// accessors cannot be smuggled while preserving legitimate string literals,
// .field accesses, and {key: val} / {key} object construction keys.
func validateJQFilter(filter string) error {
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
	var scopes []jqScope
	consumeObjectKeySlot := func() {
		if n := len(scopes); n > 0 && scopes[n-1].kind == jqScopeObject {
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
					scopes = append(scopes, jqScope{kind: jqScopeInterp})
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
			next, err := skipJQComment(filter, i)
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
			if n := len(scopes); n > 0 && scopes[n-1].kind == jqScopeObject {
				scopes[n-1].expectKey = true
			}
			i++
		case ch == '{':
			consumeObjectKeySlot()
			scopes = append(scopes, jqScope{kind: jqScopeObject, expectKey: true})
			i++
		case ch == '}':
			if len(scopes) == 0 || scopes[len(scopes)-1].kind != jqScopeObject {
				return errors.New("unmatched closing brace in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			i++
		case ch == '[':
			consumeObjectKeySlot()
			scopes = append(scopes, jqScope{kind: jqScopeBracket})
			i++
		case ch == ']':
			if len(scopes) == 0 || scopes[len(scopes)-1].kind != jqScopeBracket {
				return errors.New("unmatched closing bracket in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			i++
		case ch == '(':
			consumeObjectKeySlot()
			scopes = append(scopes, jqScope{kind: jqScopeParen})
			i++
		case ch == ')':
			if len(scopes) == 0 {
				return errors.New("unmatched closing parenthesis in jq filter")
			}
			top := scopes[len(scopes)-1]
			if top.kind != jqScopeParen && top.kind != jqScopeInterp {
				return errors.New("unmatched closing parenthesis in jq filter")
			}
			scopes = scopes[:len(scopes)-1]
			if top.kind == jqScopeInterp {
				inString = true
			}
			i++
		case ch == '$':
			consumeObjectKeySlot()
			i++
			// jq's parser accepts whitespace and comments between '$' and the
			// variable identifier (for example `$ ENV` or `$#comment\nENV`).
			for i < len(filter) {
				if filter[i] == ' ' || filter[i] == '\t' || filter[i] == '\n' || filter[i] == '\r' {
					i++
					continue
				}
				if filter[i] == '#' {
					next, err := skipJQComment(filter, i)
					if err != nil {
						return err
					}
					i = next
					continue
				}
				break
			}
			if i < len(filter) && isJQIdentStart(filter[i]) {
				start := i
				i++
				for i < len(filter) && isJQIdentContinue(filter[i]) {
					i++
				}
				if filter[start:i] == "ENV" {
					return errors.New(`jq filter token "$ENV" is forbidden in read-only precheck`)
				}
			}
		case isJQIdentStart(ch):
			start := i
			i++
			for i < len(filter) && isJQIdentContinue(filter[i]) {
				i++
			}
			tok := filter[start:i]
			isFieldAccess := start > 0 && filter[start-1] == '.' && !(start >= 2 && filter[start-2] == '.')
			isObjectKey := false
			if n := len(scopes); n > 0 && scopes[n-1].kind == jqScopeObject && scopes[n-1].expectKey {
				ok, err := isJQObjectKeyFollow(filter, i)
				if err != nil {
					return err
				}
				isObjectKey = ok
			}
			consumeObjectKeySlot()
			if !isFieldAccess && !isObjectKey {
				if _, blocked := jqBlockedFilterTokens[tok]; blocked {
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

// isJQObjectKeyFollow reports whether an identifier at object-key position is
// immediately followed (ignoring whitespace and comments) by a single ':'
// (object entry key `{ident: expr}`) or by ',' / '}' (shorthand `{ident}`,
// which jq evaluates as `{"ident": .ident}`).
func isJQObjectKeyFollow(filter string, pos int) (bool, error) {
	i := pos
	for i < len(filter) {
		switch filter[i] {
		case ' ', '\t', '\n', '\r':
			i++
		case '#':
			next, err := skipJQComment(filter, i)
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

func skipJQComment(filter string, start int) (int, error) {
	i := start
	for i < len(filter) && filter[i] != '\n' && filter[i] != '\r' {
		if filter[i] == '\\' && i+1 < len(filter) && (filter[i+1] == '\n' || filter[i+1] == '\r') {
			return 0, errors.New("jq comment line continuation is forbidden in read-only precheck")
		}
		i++
	}
	return i, nil
}

func isJQIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isJQIdentContinue(b byte) bool {
	return isJQIdentStart(b) || (b >= '0' && b <= '9')
}
