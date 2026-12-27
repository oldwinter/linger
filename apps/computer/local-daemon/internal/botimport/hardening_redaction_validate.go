package botimport

import "strings"

var nonSecretConstants = map[string]bool{
	"true":      true,
	"false":     true,
	"null":      true,
	"none":      true,
	"nil":       true,
	"undefined": true,
	"required":  true,
	"optional":  true,
	"disabled":  true,
	"enabled":   true,
	"string":    true,
	"number":    true,
	"boolean":   true,
}

var yamlDocSchemaWords = map[string]bool{
	"documentation":   true,
	"verification":    true,
	"authentication":  true,
	"authorization":   true,
	"configuration":   true,
	"description":     true,
	"explanation":     true,
	"confidential":    true,
	"confidentiality": true,
	"information":     true,
	"environment":     true,
	"production":      true,
	"development":     true,
	"unspecified":     true,
	"unavailable":     true,
	"recommended":     true,
	"deprecated":      true,
	"inherited":       true,
	"automatic":       true,
	"generated":       true,
	"encrypted":       true,
	"plaintext":       true,
	"anonymous":       true,
	"unchanged":       true,
}

var pascalPlaceholderWords = map[string]bool{
	"my":          true,
	"your":        true,
	"the":         true,
	"this":        true,
	"new":         true,
	"old":         true,
	"example":     true,
	"sample":      true,
	"demo":        true,
	"test":        true,
	"fake":        true,
	"dummy":       true,
	"mock":        true,
	"placeholder": true,
	"default":     true,
	"custom":      true,
	"api":         true,
	"app":         true,
	"auth":        true,
	"access":      true,
	"bot":         true,
	"client":      true,
	"user":        true,
	"service":     true,
	"bearer":      true,
	"oauth":       true,
	"jwt":         true,
	"session":     true,
	"signing":     true,
	"master":      true,
	"private":     true,
	"public":      true,
	"encryption":  true,
	"webhook":     true,
	"secret":      true,
	"token":       true,
	"key":         true,
	"keys":        true,
	"pass":        true,
	"password":    true,
	"passwd":      true,
	"passphrase":  true,
	"credential":  true,
	"credentials": true,
	"value":       true,
	"val":         true,
	"here":        true,
	"string":      true,
	"text":        true,
	"id":          true,
}

var nonSecretRefPrefixes = []string{
	"process.env.",
	"env.",
	"os.",
	"config.",
	"cfg.",
	"ctx.",
	"req.",
	"opts.",
	"self.",
	"this.",
}

var placeholderMarkers = []string{
	"placeholder", "example", "sample", "dummy",
	"changeme", "change_me", "change-me",
	"replaceme", "replace_me", "replace-me",
	"insert_here", "insert-here", "redacted",
}

func lookupLowerASCII(m map[string]bool, s string) bool {
	var buf [32]byte
	if len(s) == 0 || len(s) > len(buf) {
		return false
	}
	out := buf[:0]
	for i := range len(s) {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out = append(out, c)
	}
	return m[string(out)]
}

func hasPrefixASCIIFold(s, lowerPrefix string) bool {
	if len(s) < len(lowerPrefix) {
		return false
	}
	for i := range len(lowerPrefix) {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerPrefix[i] {
			return false
		}
	}
	return true
}

func hasSuffixASCIIFold(s, lowerSuffix string) bool {
	if len(s) < len(lowerSuffix) {
		return false
	}
	offset := len(s) - len(lowerSuffix)
	for i := range len(lowerSuffix) {
		c := s[offset+i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerSuffix[i] {
			return false
		}
	}
	return true
}

func isPascalCasePlaceholder(val string) bool {
	if len(val) < 2 || val[0] < 'A' || val[0] > 'Z' {
		return false
	}
	hasLower := false
	wordCount := 0
	start := 0
	for i := range len(val) {
		c := val[i]
		switch {
		case c >= 'A' && c <= 'Z':
			if i > start {
				if !lookupLowerASCII(pascalPlaceholderWords, val[start:i]) {
					return false
				}
				wordCount++
				start = i
			}
		case c >= 'a' && c <= 'z':
			hasLower = true
		default:
			return false
		}
	}
	if !hasLower || wordCount < 1 {
		return false
	}
	return lookupLowerASCII(pascalPlaceholderWords, val[start:])
}

func findClosingBracket(s string) int {
	if len(s) == 0 || s[0] != '[' {
		return -1
	}
	var quote byte
	for i := 1; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' || c == '`' {
			quote = c
			continue
		}
		if c == ']' {
			return i
		}
	}
	return -1
}

func isQuotedScalar(raw string) bool {
	if len(raw) < 2 {
		return false
	}
	q := raw[0]
	return (q == '"' || q == '\'' || q == '`') && raw[len(raw)-1] == q
}

func forEachBracketedItem(trimmed string, visit func(item string) bool) (count int, isBracketed bool) {
	if len(trimmed) < 2 || trimmed[0] != '[' || trimmed[len(trimmed)-1] != ']' {
		return 0, false
	}
	inner := strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	if inner == "" {
		return 0, true
	}
	var quote byte
	start := 0
	for i := range len(inner) {
		c := inner[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' || c == '`' {
			quote = c
			continue
		}
		if c == ',' {
			if part := strings.TrimSpace(inner[start:i]); part != "" {
				count++
				if !visit(part) {
					return count, true
				}
			}
			start = i + 1
		}
	}
	if part := strings.TrimSpace(inner[start:]); part != "" {
		count++
		visit(part)
	}
	return count, true
}

func isLowerAlphaWord(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := range len(s) {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

func isLowerSnakeCaseIdentifier(s string) bool {
	parts := 0
	start := 0
	for i := range len(s) {
		if s[i] == '_' {
			if !isLowerAlphaWord(s[start:i], 2, 16) {
				return false
			}
			parts++
			if parts >= 3 {
				return false
			}
			start = i + 1
		}
	}
	if parts == 0 {
		return false
	}
	return isLowerAlphaWord(s[start:], 2, 16)
}

func isCamelCaseIdentifier(s string) bool {
	if len(s) < 3 || len(s) >= 32 || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	humps := 0
	wordStart := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c >= 'a' && c <= 'z' {
			i++
			continue
		}
		if c < 'A' || c > 'Z' {
			return false
		}
		// Require at least two leading lowercase letters so alternating-case
		// tokens such as aBcDeFgH are never treated as identifiers.
		if humps == 0 && i-wordStart < 2 {
			return false
		}
		humps++
		if humps > 3 {
			return false
		}
		upperStart := i
		for i < len(s) && s[i] >= 'A' && s[i] <= 'Z' {
			i++
		}
		upperLen := i - upperStart
		if i == len(s) {
			return upperLen >= 2 && upperLen <= 3
		}
		if upperLen > 4 {
			return false
		}
		wordStart = i - 1
		lowerStart := i
		for i < len(s) && s[i] >= 'a' && s[i] <= 'z' {
			i++
		}
		if i-lowerStart < 1 {
			return false
		}
	}
	return humps >= 1
}

func isPascalIdentifierSegment(s string) bool {
	if len(s) < 2 || len(s) > 24 || s[0] < 'A' || s[0] > 'Z' {
		return false
	}
	humps := 0
	for i := 0; i < len(s); {
		if s[i] < 'A' || s[i] > 'Z' {
			return false
		}
		humps++
		if humps > 2 {
			return false
		}
		i++
		lowerStart := i
		for i < len(s) && s[i] >= 'a' && s[i] <= 'z' {
			i++
		}
		if i-lowerStart < 1 {
			return false
		}
	}
	return true
}

func isOrdinaryCodeIdentSegment(seg string) bool {
	if len(seg) < 1 || len(seg) > 24 {
		return false
	}
	if strings.IndexByte(seg, '_') >= 0 {
		return isLowerSnakeCaseIdentifier(seg)
	}
	if isLowerAlphaWord(seg, 1, 20) {
		return true
	}
	if isCamelCaseIdentifier(seg) {
		return true
	}
	return isPascalIdentifierSegment(seg)
}

// isCodeIdentifierOrPropertyAccess reports whether an unquoted single-element
// bracket item looks like an ordinary code variable or dotted property access
// (for example selectedIndex, selected_index, or options.current) rather than
// a secret token.
func isCodeIdentifierOrPropertyAccess(val string) bool {
	if len(val) < 2 || len(val) >= 32 {
		return false
	}
	if strings.IndexByte(val, '.') >= 0 {
		parts := 0
		start := 0
		for i := range len(val) {
			if val[i] == '.' {
				if !isOrdinaryCodeIdentSegment(val[start:i]) {
					return false
				}
				parts++
				if parts >= 5 {
					return false
				}
				start = i + 1
			}
		}
		return isOrdinaryCodeIdentSegment(val[start:])
	}
	if strings.IndexByte(val, '_') >= 0 {
		return isLowerSnakeCaseIdentifier(val)
	}
	return isCamelCaseIdentifier(val)
}

func isNonSecretBracketedValue(trimmed string, allowYAMLSchemaWords bool) (nonSecret bool, isBracketed bool) {
	if len(trimmed) < 2 || trimmed[0] != '[' || trimmed[len(trimmed)-1] != ']' {
		return false, false
	}
	if strings.Contains(trimmed, "[REDACTED:") {
		return true, true
	}
	inner := strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	if inner == "" {
		return true, true
	}
	itemCount := 0
	firstItem := ""
	allItemsSafe := true
	forEachBracketedItem(trimmed, func(item string) bool {
		itemCount++
		if itemCount == 1 {
			firstItem = item
		}
		itemQuoted := isQuotedScalar(item)
		if isPlaceholderOrNonSecretScalar(item, itemQuoted) {
			return true
		}
		if allowYAMLSchemaWords && !itemQuoted && lookupLowerASCII(yamlDocSchemaWords, item) {
			return true
		}
		allItemsSafe = false
		return itemCount == 1
	})
	if allItemsSafe {
		return true, true
	}
	if itemCount == 1 && !isQuotedScalar(firstItem) && isCodeIdentifierOrPropertyAccess(firstItem) {
		return true, true
	}
	return false, true
}

func isPlaceholderOrNonSecretScalar(rawVal string, quoted bool) bool {
	trimmed := strings.TrimSpace(rawVal)
	if strings.Contains(trimmed, "[REDACTED:") {
		return true
	}
	if !quoted {
		if trimmed == "" || strings.HasPrefix(trimmed, "$") || strings.ContainsAny(trimmed, "()[]{}<>") {
			return true
		}
		for _, prefix := range nonSecretRefPrefixes {
			if hasPrefixASCIIFold(trimmed, prefix) {
				return true
			}
		}
	}
	val := trimmed
	if quoted && len(val) >= 2 {
		val = val[1 : len(val)-1]
	}
	if len(val) < 8 || strings.Contains(val, "[REDACTED:") {
		return true
	}
	innerTrimmed := strings.TrimSpace(val)
	if lookupLowerASCII(nonSecretConstants, innerTrimmed) {
		return true
	}
	for _, marker := range placeholderMarkers {
		if containsASCIIFold(innerTrimmed, marker) {
			return true
		}
	}
	if hasPrefixASCIIFold(innerTrimmed, "your_") || hasPrefixASCIIFold(innerTrimmed, "your-") ||
		hasPrefixASCIIFold(innerTrimmed, "todo_") || hasPrefixASCIIFold(innerTrimmed, "todo-") ||
		hasSuffixASCIIFold(innerTrimmed, "_todo") || hasSuffixASCIIFold(innerTrimmed, "-todo") {
		return true
	}
	return isPascalCasePlaceholder(val)
}

func isPlaceholderOrNonSecretValue(rawVal string, quoted bool) bool {
	trimmed := strings.TrimSpace(rawVal)
	if strings.Contains(trimmed, "[REDACTED:") {
		return true
	}
	if !quoted {
		if nonSecret, isBracketed := isNonSecretBracketedValue(trimmed, false); isBracketed {
			return nonSecret
		}
	}
	return isPlaceholderOrNonSecretScalar(trimmed, quoted)
}

func isShortPlainWord(val string) bool {
	if len(val) >= 20 {
		return false
	}
	var upperCount, lowerCount int
	for i := range len(val) {
		c := val[i]
		switch {
		case c >= 'a' && c <= 'z':
			lowerCount++
		case c >= 'A' && c <= 'Z':
			upperCount++
		default:
			return false
		}
	}
	return !(upperCount >= 2 && lowerCount >= 2)
}

func validateAuthHeaderMatch(match string) bool {
	fields := strings.Fields(match)
	if len(fields) == 0 {
		return false
	}
	val := fields[len(fields)-1]
	if isPlaceholderOrNonSecretValue(val, false) {
		return false
	}
	return !isShortPlainWord(val)
}

func extractAssignmentValue(match string) (val string, quoted bool, ok bool) {
	cleaned := strings.TrimRight(match, "\r")
	idx := strings.IndexAny(cleaned, ":=")
	if idx < 0 || idx+1 >= len(cleaned) {
		return "", false, false
	}
	rhs := strings.TrimSpace(cleaned[idx+1:])
	if rhs == "" {
		return "", false, false
	}
	quote := rhs[0]
	if quote == '"' || quote == '\'' || quote == '`' {
		end := strings.IndexByte(rhs[1:], quote)
		if end < 0 {
			return "", false, false
		}
		return rhs[:end+2], true, true
	}
	if quote == '[' {
		if end := findClosingBracket(rhs); end >= 0 {
			return rhs[:end+1], false, true
		}
	}
	if commentIdx := strings.Index(rhs, " #"); commentIdx >= 0 {
		rhs = strings.TrimSpace(rhs[:commentIdx])
	} else if commentIdx := strings.Index(rhs, "\t#"); commentIdx >= 0 {
		rhs = strings.TrimSpace(rhs[:commentIdx])
	}
	return rhs, false, rhs != ""
}

func validateHighConfidenceAssignmentMatch(match string) bool {
	val, quoted, ok := extractAssignmentValue(match)
	if !ok {
		return false
	}
	return !isPlaceholderOrNonSecretValue(val, quoted)
}

func validateBaseInlineAssignmentMatch(match string) bool {
	val, quoted, ok := extractAssignmentValue(match)
	if !ok {
		return false
	}
	if !quoted {
		if nonSecret, isBracketed := isNonSecretBracketedValue(val, false); isBracketed {
			return !nonSecret
		}
		if isCodeIndexExpression(val) {
			return false
		}
	}
	return true
}

func isASCIIDigits(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isCodeIndexExpression(val string) bool {
	if len(val) < 4 || len(val) >= 48 || val[len(val)-1] != ']' {
		return false
	}
	lbrack := strings.IndexByte(val, '[')
	if lbrack <= 0 || lbrack+1 >= len(val)-1 {
		return false
	}
	base := val[:lbrack]
	idx := val[lbrack+1 : len(val)-1]
	if strings.ContainsAny(idx, "[]") {
		return false
	}
	if !isLowerAlphaWord(base, 1, 20) && !isCodeIdentifierOrPropertyAccess(base) {
		return false
	}
	return isASCIIDigits(idx, 1, 6) || isLowerAlphaWord(idx, 1, 20) || isCodeIdentifierOrPropertyAccess(idx)
}

func isTitleCaseWord(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen || s[0] < 'A' || s[0] > 'Z' {
		return false
	}
	return isLowerAlphaWord(s[1:], minLen-1, maxLen-1)
}

func isShortAllCapsWord(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := range len(s) {
		if s[i] < 'A' || s[i] > 'Z' {
			return false
		}
	}
	return true
}

func isShortVersionedWord(s string) bool {
	if len(s) < 2 || len(s) > 14 {
		return false
	}
	last := s[len(s)-1]
	if last < '0' || last > '9' {
		return false
	}
	return isLowerAlphaWord(s[:len(s)-1], 1, 13)
}

func isBenignMarkdownLinkSegment(seg string) bool {
	return isLowerAlphaWord(seg, 1, 20) ||
		isTitleCaseWord(seg, 2, 20) ||
		isShortAllCapsWord(seg, 1, 6) ||
		isShortVersionedWord(seg) ||
		isCodeIdentifierOrPropertyAccess(seg)
}

func isBenignMarkdownLinkToken(tok string) bool {
	if len(tok) == 0 {
		return false
	}
	if isLowerAlphaWord(tok, 1, 24) || isTitleCaseWord(tok, 2, 24) || isShortAllCapsWord(tok, 1, 6) {
		return true
	}
	if isCodeIdentifierOrPropertyAccess(tok) {
		return true
	}
	if len(tok) >= 48 || !strings.ContainsAny(tok, "-/.") {
		return false
	}
	seps := 0
	start := 0
	for i := range len(tok) {
		if tok[i] == '-' || tok[i] == '/' || tok[i] == '.' {
			if !isBenignMarkdownLinkSegment(tok[start:i]) {
				return false
			}
			seps++
			if seps > 5 {
				return false
			}
			start = i + 1
		}
	}
	return isBenignMarkdownLinkSegment(tok[start:])
}

// isBenignMarkdownLinkLabel reports whether the bracketed label of a Markdown
// link looks like ordinary documentation prose, a placeholder, a clean URL, or
// an identifier rather than a secret token disguised as a link label.
func isBenignMarkdownLinkLabel(rawLabel string) bool {
	label := strings.TrimSpace(rawLabel)
	if len(label) < 8 || strings.Contains(label, "[REDACTED:") {
		return true
	}
	if isQuotedScalar(label) {
		return isPlaceholderOrNonSecretScalar(label, true)
	}
	if isPlaceholderOrNonSecretScalar(label, false) || lookupLowerASCII(yamlDocSchemaWords, label) {
		return true
	}
	if (hasPrefixASCIIFold(label, "https://") || hasPrefixASCIIFold(label, "http://")) && strings.IndexByte(label, '@') < 0 {
		return true
	}
	words := 0
	for i := 0; i < len(label); {
		for i < len(label) && (label[i] == ' ' || label[i] == '\t') {
			i++
		}
		if i >= len(label) {
			break
		}
		start := i
		for i < len(label) && label[i] != ' ' && label[i] != '\t' {
			i++
		}
		tok := label[start:i]
		words++
		if len(tok) < 8 {
			continue
		}
		if !isPlaceholderOrNonSecretScalar(tok, false) &&
			!lookupLowerASCII(yamlDocSchemaWords, tok) &&
			!isBenignMarkdownLinkToken(tok) {
			return false
		}
	}
	return words > 0
}
