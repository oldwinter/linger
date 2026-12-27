package lingerpack

import "strings"

// knownNetworkURLSchemes lists remote network URI schemes whose authority and
// path portion (stopping before query/fragment/delimiter characters) should
// not be misclassified as local host filesystem paths. Local/editor/custom
// schemes such as file://, vscode://, xfile://, or profile:// are intentionally
// excluded.
var knownNetworkURLSchemes = []string{
	"rediss",
	"https",
	"redis",
	"grpcs",
	"http",
	"ftps",
	"sftp",
	"grpc",
	"wss",
	"ftp",
	"ssh",
	"git",
	"ws",
}

func isKnownNetworkURLScheme(scheme string) bool {
	switch len(scheme) {
	case 2:
		return strings.EqualFold(scheme, "ws")
	case 3:
		return strings.EqualFold(scheme, "wss") ||
			strings.EqualFold(scheme, "ftp") ||
			strings.EqualFold(scheme, "ssh") ||
			strings.EqualFold(scheme, "git")
	case 4:
		return strings.EqualFold(scheme, "http") ||
			strings.EqualFold(scheme, "ftps") ||
			strings.EqualFold(scheme, "sftp") ||
			strings.EqualFold(scheme, "grpc")
	case 5:
		return strings.EqualFold(scheme, "https") ||
			strings.EqualFold(scheme, "redis") ||
			strings.EqualFold(scheme, "grpcs")
	case 6:
		return strings.EqualFold(scheme, "rediss")
	default:
		return false
	}
}

func findWindowsHostPathSpans(text string) [][2]int {
	driveSpans := findWindowsDrivePathSpans(text)
	uncSpans := findWindowsUNCPathSpans(text)
	return mergeSortedSpans(driveSpans, uncSpans)
}

func findWindowsDrivePathSpans(text string) [][2]int {
	var netSpans [][2]int
	netSpansComputed := false
	netIdx := 0
	var spans [][2]int

	for i := 0; i < len(text); {
		rel := strings.IndexByte(text[i:], ':')
		if rel < 0 {
			break
		}
		colonPos := i + rel
		if colonPos == 0 || !isASCIILetter(text[colonPos-1]) {
			i = colonPos + 1
			continue
		}
		driveStart := colonPos - 1
		sepStart := colonPos + 1
		afterSeps := sepStart
		for afterSeps < len(text) && (text[afterSeps] == '\\' || text[afterSeps] == '/') {
			afterSeps++
		}
		if afterSeps == sepStart || !hasASCIIFoldPrefix(text[afterSeps:], "users") {
			i = colonPos + 1
			continue
		}
		afterUsers := afterSeps + len("users")
		userStart := afterUsers
		for userStart < len(text) && (text[userStart] == '\\' || text[userStart] == '/') {
			userStart++
		}
		if userStart == afterUsers {
			i = afterUsers
			continue
		}
		userEnd := userStart
		for userEnd < len(text) && isUsernameByte(text[userEnd]) {
			userEnd++
		}
		if userEnd == userStart {
			i = userStart
			continue
		}
		end := scanWindowsPathTail(text, userEnd)

		start := driveStart
		fileURI := false
		if fileStart, ok := matchWindowsFileURIPrefixBefore(text, driveStart); ok {
			if len(spans) == 0 || fileStart >= spans[len(spans)-1][1] {
				start = fileStart
				fileURI = true
			}
		}

		if !fileURI {
			if !netSpansComputed {
				netSpans = findNetworkURLSpans(text)
				netSpansComputed = true
			}
			for netIdx < len(netSpans) && netSpans[netIdx][1] <= start {
				netIdx++
			}
			if netIdx < len(netSpans) && start >= netSpans[netIdx][0] && start < netSpans[netIdx][1] {
				i = end
				continue
			}
			// Skip only allowlisted remote network schemes (e.g. https://users/alice,
			// ssh://users/alice, ftp://users/alice) and Unix file:// URIs
			// (file:///users/..., xfile:///Users/...) while still catching
			// word-prefixed Windows double-slash paths such as prefixC://users/...
			// or 1C://users/... (F6).
			if strings.HasPrefix(text[sepStart:end], "//") && (hasKnownNetworkSchemeBeforeColon(text, colonPos) || hasFileSchemeBeforeColon(text, colonPos)) {
				i = end
				continue
			}
		}

		spans = appendOverlappingSpan(spans, start, end)
		i = end
	}
	return spans
}

// findWindowsUNCPathSpans locates backslash UNC user paths such as
// \\server\Users\alice\.ssh\id_rsa (and JSON-escaped \\\\server\\Users\\...)
// in a single O(n) pass while avoiding false positives on regular non-UNC
// Windows backslash paths (e.g. "C:\\docs\\users\\guide.md" in raw JSON).
func findWindowsUNCPathSpans(text string) [][2]int {
	var spans [][2]int
	for i := 0; i < len(text); {
		rel := strings.Index(text[i:], `\\`)
		if rel < 0 {
			break
		}
		uncStart := i + rel
		if uncStart > 0 && (isWordByte(text[uncStart-1]) || text[uncStart-1] == ':') {
			i = uncStart + 2
			for i < len(text) && text[i] == '\\' {
				i++
			}
			continue
		}
		hostStart := uncStart + 2
		for hostStart < len(text) && text[hostStart] == '\\' {
			hostStart++
		}
		hostEnd := hostStart
		hasAlnum := false
		for hostEnd < len(text) && isUsernameByte(text[hostEnd]) {
			if isASCIILetterOrDigit(text[hostEnd]) {
				hasAlnum = true
			}
			hostEnd++
		}
		if hostEnd == hostStart || !hasAlnum || hostEnd >= len(text) || text[hostEnd] != '\\' {
			i = max(hostEnd, uncStart+2)
			continue
		}
		afterHostSep := hostEnd
		for afterHostSep < len(text) && text[afterHostSep] == '\\' {
			afterHostSep++
		}
		if !hasASCIIFoldPrefix(text[afterHostSep:], "users") {
			i = hostEnd
			continue
		}
		afterUsers := afterHostSep + len("users")
		userStart := afterUsers
		for userStart < len(text) && (text[userStart] == '\\' || text[userStart] == '/') {
			userStart++
		}
		if userStart == afterUsers {
			i = afterUsers
			continue
		}
		userEnd := userStart
		for userEnd < len(text) && isUsernameByte(text[userEnd]) {
			userEnd++
		}
		if userEnd == userStart {
			i = userStart
			continue
		}
		end := scanWindowsPathTail(text, userEnd)
		spans = appendOverlappingSpan(spans, uncStart, end)
		i = end
	}
	return spans
}

func appendOverlappingSpan(spans [][2]int, start, end int) [][2]int {
	if n := len(spans); n > 0 && start < spans[n-1][1] {
		if end > spans[n-1][1] {
			spans[n-1][1] = end
		}
		return spans
	}
	return append(spans, [2]int{start, end})
}

func mergeSortedSpans(a, b [][2]int) [][2]int {
	if len(a) == 0 {
		return b
	}
	if len(b) == 0 {
		return a
	}
	merged := make([][2]int, 0, len(a)+len(b))
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		if a[i][0] <= b[j][0] {
			merged = appendOverlappingSpan(merged, a[i][0], a[i][1])
			i++
		} else {
			merged = appendOverlappingSpan(merged, b[j][0], b[j][1])
			j++
		}
	}
	for ; i < len(a); i++ {
		merged = appendOverlappingSpan(merged, a[i][0], a[i][1])
	}
	for ; j < len(b); j++ {
		merged = appendOverlappingSpan(merged, b[j][0], b[j][1])
	}
	return merged
}

func findUnixHostPathSpans(text string) [][2]int {
	var netSpans [][2]int
	netSpansComputed := false
	netIdx := 0
	var spans [][2]int
	cursor := unixTokenCursor{text: text}

	for i := 0; i < len(text); {
		rel := strings.IndexByte(text[i:], '/')
		if rel < 0 {
			break
		}
		slashStart := i + rel
		rootStart := slashStart
		for rootStart < len(text) && text[rootStart] == '/' {
			rootStart++
		}
		var rootLen int
		switch {
		case hasASCIIFoldPrefix(text[rootStart:], "users/"):
			rootLen = len("users")
		case hasASCIIFoldPrefix(text[rootStart:], "home/"):
			rootLen = len("home")
		default:
			i = rootStart
			continue
		}
		userStart := rootStart + rootLen
		for userStart < len(text) && text[userStart] == '/' {
			userStart++
		}
		userEnd := userStart
		for userEnd < len(text) && isUsernameByte(text[userEnd]) {
			userEnd++
		}
		if userEnd == userStart {
			i = userStart
			continue
		}
		end := scanUnixPathTail(text, userEnd)

		start := slashStart
		fileURI := false
		if fileStart, ok := matchFileURIPrefixBefore(text, slashStart, rootStart); ok {
			if len(spans) == 0 || fileStart >= spans[len(spans)-1][1] {
				start = fileStart
				fileURI = true
			}
		}

		match := text[start:end]
		if fileURI {
			// Defer file://C:/users/... to host_path_windows so ScanPack and
			// ScanPackJSON emit a single finding without a unix duplicate.
			if isWindowsDriveFileURI(match) {
				i = end
				continue
			}
			spans = appendOverlappingSpan(spans, start, end)
			i = end
			continue
		}

		if !netSpansComputed {
			netSpans = findNetworkURLSpans(text)
			netSpansComputed = true
		}
		for netIdx < len(netSpans) && netSpans[netIdx][1] <= start {
			netIdx++
		}
		if netIdx < len(netSpans) && start >= netSpans[netIdx][0] && start < netSpans[netIdx][1] {
			i = end
			continue
		}

		if start > 0 {
			prev := text[start-1]
			// Skip only allowlisted remote network schemes whose authority is
			// "users" or "home" (e.g. https://users/alice, ssh://users/alice,
			// ftp://users/alice), never scheme-less ://, :://, @://, C://home/...,
			// or unknown x://home/....
			if prev == ':' && strings.HasPrefix(match, "//") && !strings.HasPrefix(match, "///") && hasKnownNetworkSchemeBeforeColon(text, start-1) {
				i = end
				continue
			}
			// Defer Windows drive paths like c:/users/... and file:///C:/users/...
			// to host_path_windows when findWindowsDrivePathSpans actually owns
			// driveStart (i.e. driveStart is not inside netSpans, as in
			// https://example.com/a:/Users/alice/...).
			if prev == ':' && hasUsersPathPrefix(match) && isWindowsDriveMatchPrefix(text, start, match) && !offsetInAdjacentNetSpan(start-2, netSpans, netIdx) {
				i = end
				continue
			}
			cursor.advanceTo(start)
			if !cursor.allowsUnixHostPath(start) {
				i = end
				continue
			}
		}

		spans = appendOverlappingSpan(spans, start, end)
		i = end
	}
	return spans
}

func offsetInAdjacentNetSpan(offset int, netSpans [][2]int, netIdx int) bool {
	if netIdx > 0 {
		prev := netSpans[netIdx-1]
		if offset >= prev[0] && offset < prev[1] {
			return true
		}
	}
	if netIdx < len(netSpans) {
		cur := netSpans[netIdx]
		if offset >= cur[0] && offset < cur[1] {
			return true
		}
	}
	return false
}

// unixTokenCursor tracks the start and URI-scheme state of the current
// path/URI token in a strictly monotonic forward pass so findUnixHostPathSpans
// stays O(n) even on adversarial punctuation-dense payloads.
type unixTokenCursor struct {
	text         string
	pos          int
	tokStart     int
	tokHasScheme bool
	backslashRun int
}

func (c *unixTokenCursor) advanceTo(target int) {
	for c.pos < target {
		i := c.pos
		b := c.text[i]
		if b == '\\' {
			if c.backslashRun%2 == 0 && i+1 < target {
				next := c.text[i+1]
				if next == 'n' || next == 'r' || next == 't' || next == 'b' || next == 'f' || next == '"' {
					c.pos = i + 2
					c.tokStart = c.pos
					c.tokHasScheme = false
					c.backslashRun = 0
					continue
				}
				if next == 'u' && i+6 <= target {
					if dec, ok := decodeJSONASCIIEscape(c.text[i : i+6]); ok && !isUnixPathTokenByte(dec) {
						c.pos = i + 6
						c.tokStart = c.pos
						c.tokHasScheme = false
						c.backslashRun = 0
						continue
					}
				}
			}
			c.pos = i + 1
			c.tokStart = c.pos
			c.tokHasScheme = false
			c.backslashRun++
			continue
		}
		c.backslashRun = 0

		// Keep ':' inside the token only when part of "://" (e.g. vscode://file/Users/...).
		if b == ':' {
			if i+2 < len(c.text) && c.text[i+1] == '/' && c.text[i+2] == '/' {
				c.tokHasScheme = true
				c.pos = i + 1
				continue
			}
			c.pos = i + 1
			c.tokStart = c.pos
			c.tokHasScheme = false
			continue
		}

		if isUnixPathTokenByte(b) {
			c.pos = i + 1
			continue
		}

		// Any other byte (whitespace, quotes, brackets, @, ~, $, !, +, &, %,
		// *, ^, ?, #, |, =, ,, ;, etc.) ends the current token.
		c.pos = i + 1
		c.tokStart = c.pos
		c.tokHasScheme = false
	}
}

func (c *unixTokenCursor) allowsUnixHostPath(start int) bool {
	if start == c.tokStart || c.tokHasScheme {
		return true
	}
	if c.tokStart < len(c.text) && c.text[c.tokStart] == '/' {
		return true
	}
	return start > 0 && !isUnixPathTokenByte(c.text[start-1])
}

// findNetworkURLSpans locates remote network URL spans (allowlisted scheme +
// authority + path, plus protocol-relative remote URLs //host.tld/path or
// //[ipv6]/path), stopping strictly before query/fragment/delimiter characters
// and raw backslashes so smuggled host paths are never exempt from redaction.
func findNetworkURLSpans(text string) [][2]int {
	var spans [][2]int
	for pos := 0; pos < len(text); {
		rel := strings.Index(text[pos:], "//")
		if rel < 0 {
			break
		}
		slashPos := pos + rel
		if slashPos > 0 && text[slashPos-1] == ':' {
			if schemeStart, ok := matchNetworkURLSchemeBefore(text, slashPos-1); ok {
				if end, ok := scanNetworkURLAuthorityAndPath(text, slashPos+2, false); ok {
					spans = appendOverlappingSpan(spans, schemeStart, end)
					pos = end
					continue
				}
			}
			pos = slashPos + 2
			continue
		}

		// Protocol-relative remote URL (e.g. //example.com/users/alice/profile,
		// //[2001:db8::1]/users/alice/profile). Reject runs of >=3 slashes and
		// non-remote hosts so //users/... and ///users/... are always redacted.
		if slashPos+2 < len(text) && text[slashPos+2] == '/' {
			pos = slashPos + 2
			for pos < len(text) && text[pos] == '/' {
				pos++
			}
			continue
		}
		if isProtocolRelativeBoundary(text, slashPos) {
			if end, ok := scanNetworkURLAuthorityAndPath(text, slashPos+2, true); ok {
				spans = appendOverlappingSpan(spans, slashPos, end)
				pos = end
				continue
			}
		}
		pos = slashPos + 2
	}
	return spans
}

func matchNetworkURLSchemeBefore(text string, colonPos int) (int, bool) {
	for _, scheme := range knownNetworkURLSchemes {
		n := len(scheme)
		if colonPos < n {
			continue
		}
		start := colonPos - n
		if !strings.EqualFold(text[start:colonPos], scheme) {
			continue
		}
		if start == 0 || isNetworkURLPrefixBoundary(text, start) {
			return start, true
		}
	}
	return 0, false
}

func isNetworkURLPrefixBoundary(text string, start int) bool {
	if start == 0 {
		return true
	}
	prev := text[start-1]
	if !isWordByte(prev) && prev != '+' && prev != '.' && prev != '-' {
		return true
	}
	return isJSONNonWordEscapeBefore(text, start)
}

func isProtocolRelativeBoundary(text string, slashPos int) bool {
	if slashPos == 0 {
		return true
	}
	prev := text[slashPos-1]
	if prev == '/' || prev == ':' {
		return false
	}
	if !isWordByte(prev) && prev != '.' && prev != '-' {
		return true
	}
	return isJSONProtocolRelativeBoundaryBefore(text, slashPos)
}

func scanNetworkURLAuthorityAndPath(text string, i int, requireRemoteHost bool) (int, bool) {
	if i >= len(text) {
		return 0, false
	}
	if text[i] == '[' {
		endBracket, ok := scanIPv6BracketHost(text, i)
		if !ok {
			return 0, false
		}
		i = endBracket
	} else {
		hostStart := i
		for i < len(text) && text[i] != '/' && text[i] != ':' && text[i] != '\\' && !isPathEndDelimiter(text[i]) {
			i++
		}
		if i == hostStart {
			return 0, false
		}
		if requireRemoteHost && !isRemoteProtocolRelativeHost(text[hostStart:i]) {
			return 0, false
		}
	}
	// Accept optional port including empty port (https://example.com:/users/...,
	// https://[::1]:/users/...) when followed by '/' or a token boundary.
	if i < len(text) && text[i] == ':' {
		p := i + 1
		for p < len(text) && text[p] >= '0' && text[p] <= '9' {
			p++
		}
		if p > i+1 || p == len(text) || text[p] == '/' || text[p] == '\\' || isPathEndDelimiter(text[p]) {
			i = p
		}
	}
	if requireRemoteHost && (i >= len(text) || text[i] != '/') {
		return 0, false
	}
	// Align URL path bytes strictly with unixTokenCursor path-token bytes
	// ([A-Za-z0-9._/-]) so punctuation glue like /a=/Users/..., /a@/Users/...,
	// or /a:/Users/... terminates URL exemption cleanly.
	if i < len(text) && text[i] == '/' {
		i++
		for i < len(text) && isUnixPathTokenByte(text[i]) {
			i++
		}
	}
	return i, true
}

// scanIPv6BracketHost parses a bracketed IPv6 literal with an optional zone
// identifier (e.g. [::1], [2001:db8::1], [fe80::1%25eth0], [fe80::1%eth0])
// and returns the index immediately after the closing ']'.
func scanIPv6BracketHost(text string, i int) (int, bool) {
	if i >= len(text) || text[i] != '[' {
		return 0, false
	}
	j := i + 1
	hasColon := false
	for j < len(text) && isIPv6LiteralByte(text[j]) {
		if text[j] == ':' {
			hasColon = true
		}
		j++
	}
	if j == i+1 || !hasColon || j >= len(text) {
		return 0, false
	}
	if text[j] == '%' {
		zoneStart := j + 1
		j = zoneStart
		for j < len(text) && isIPv6ZoneByte(text[j]) {
			j++
		}
		if j == zoneStart || j >= len(text) {
			return 0, false
		}
	}
	if text[j] != ']' {
		return 0, false
	}
	return j + 1, true
}

func isRemoteProtocolRelativeHost(host string) bool {
	if len(host) < 3 || !isASCIILetterOrDigit(host[0]) || !isASCIILetterOrDigit(host[len(host)-1]) {
		return false
	}
	hasDot := false
	prevDot := false
	for i := range len(host) {
		b := host[i]
		if b == '.' {
			if prevDot {
				return false
			}
			hasDot = true
			prevDot = true
			continue
		}
		prevDot = false
		if !isASCIILetterOrDigit(b) && b != '-' {
			return false
		}
	}
	return hasDot
}

func scanUnixPathTail(text string, pos int) int {
	for pos < len(text) && text[pos] == '/' {
		pos++
		for pos < len(text) && text[pos] != '/' && !isPathEndDelimiter(text[pos]) {
			pos++
		}
	}
	return pos
}

func scanWindowsPathTail(text string, pos int) int {
	for pos < len(text) && (text[pos] == '\\' || text[pos] == '/') {
		pos++
		for pos < len(text) && text[pos] != '\\' && text[pos] != '/' && !isPathEndDelimiter(text[pos]) {
			pos++
		}
	}
	return pos
}

func matchFileURIPrefixBefore(text string, slashStart, rootStart int) (int, bool) {
	// Empty-authority file:///users/... has >=3 slashes starting at slashStart.
	if rootStart-slashStart >= 3 && slashStart >= len("file:") && strings.EqualFold(text[slashStart-len("file:"):slashStart], "file:") {
		return slashStart - len("file:"), true
	}
	// Named or IPv6 authority file://<host>/users/... precedes slashStart.
	authStart := walkFileURIAuthorityBack(text, slashStart)
	if authStart >= len("file://") && strings.EqualFold(text[authStart-len("file://"):authStart], "file://") {
		return authStart - len("file://"), true
	}
	return 0, false
}

func matchWindowsFileURIPrefixBefore(text string, driveStart int) (int, bool) {
	if driveStart >= len("file://") && strings.EqualFold(text[driveStart-len("file://"):driveStart], "file://") {
		return driveStart - len("file://"), true
	}
	slashPos := driveStart
	for slashPos > 0 && text[slashPos-1] == '/' {
		slashPos--
	}
	if slashPos == driveStart {
		return 0, false
	}
	if slashPos >= len("file:") && driveStart-slashPos >= 2 && strings.EqualFold(text[slashPos-len("file:"):slashPos], "file:") {
		return slashPos - len("file:"), true
	}
	authStart := walkFileURIAuthorityBack(text, slashPos)
	if authStart >= len("file://") && strings.EqualFold(text[authStart-len("file://"):authStart], "file://") {
		return authStart - len("file://"), true
	}
	return 0, false
}

func walkFileURIAuthorityBack(text string, end int) int {
	if end > 0 && text[end-1] == ']' {
		j := end - 2
		for j >= 0 && (isIPv6LiteralByte(text[j]) || isIPv6ZoneByte(text[j])) {
			j--
		}
		if j >= 0 && text[j] == '[' {
			if closeIdx, ok := scanIPv6BracketHost(text, j); ok && closeIdx == end {
				return j
			}
		}
	}
	authStart := end
	for authStart > 0 && text[authStart-1] != '/' && !isPathEndDelimiter(text[authStart-1]) {
		authStart--
	}
	return authStart
}

func hasKnownNetworkSchemeBeforeColon(text string, colonPos int) bool {
	start := colonPos
	limit := max(0, colonPos-16)
	for start > limit && isURLSchemeChar(text[start-1]) {
		start--
	}
	if start > 0 && isURLSchemeChar(text[start-1]) {
		return false
	}
	return isKnownNetworkURLScheme(text[start:colonPos])
}

func hasFileSchemeBeforeColon(text string, colonPos int) bool {
	return colonPos >= len("file") && strings.EqualFold(text[colonPos-len("file"):colonPos], "file")
}

func isWindowsDriveFileURI(match string) bool {
	rest := match[len("file://"):]
	slash := strings.IndexByte(rest, '/')
	if slash != 2 || !isASCIILetter(rest[0]) || rest[1] != ':' {
		return false
	}
	return hasUsersPathPrefix(rest[slash:])
}

func isWindowsDriveMatchPrefix(text string, slashIdx int, match string) bool {
	if slashIdx < 2 || text[slashIdx-1] != ':' || !isASCIILetter(text[slashIdx-2]) {
		return false
	}
	if strings.HasPrefix(match, "//") && (hasKnownNetworkSchemeBeforeColon(text, slashIdx-1) || hasFileSchemeBeforeColon(text, slashIdx-1)) {
		return false
	}
	return true
}

func isJSONNonWordEscapeBefore(text string, pos int) bool {
	if pos >= 2 && isUnescapedBackslash(text, pos-2) {
		switch text[pos-1] {
		case 'n', 'r', 't', 'b', 'f', '"':
			return true
		}
	}
	if pos >= 6 && isUnescapedBackslash(text, pos-6) {
		if dec, ok := decodeJSONASCIIEscape(text[pos-6 : pos]); ok {
			return !isWordByte(dec) && dec != '+' && dec != '.' && dec != '-'
		}
	}
	return false
}

func isJSONProtocolRelativeBoundaryBefore(text string, pos int) bool {
	if pos >= 2 && isUnescapedBackslash(text, pos-2) {
		switch text[pos-1] {
		case 'n', 'r', 't', 'b', 'f', '"':
			return true
		}
	}
	if pos >= 6 && isUnescapedBackslash(text, pos-6) {
		if dec, ok := decodeJSONASCIIEscape(text[pos-6 : pos]); ok {
			return !isWordByte(dec) && dec != '/' && dec != ':' && dec != '.' && dec != '-'
		}
	}
	return false
}

func isUnescapedBackslash(text string, bsIdx int) bool {
	if bsIdx < 0 || bsIdx >= len(text) || text[bsIdx] != '\\' {
		return false
	}
	count := 0
	for i := bsIdx; i >= 0 && text[i] == '\\'; i-- {
		count++
	}
	return count%2 == 1
}

func decodeJSONASCIIEscape(s string) (byte, bool) {
	if len(s) != 6 || s[0] != '\\' || s[1] != 'u' || s[2] != '0' || s[3] != '0' {
		return 0, false
	}
	hi, ok1 := fromHexDigit(s[4])
	lo, ok2 := fromHexDigit(s[5])
	if !ok1 || !ok2 {
		return 0, false
	}
	b := hi<<4 | lo
	if b >= 0x80 {
		return 0, false
	}
	return b, true
}

func fromHexDigit(b byte) (byte, bool) {
	switch {
	case b >= '0' && b <= '9':
		return b - '0', true
	case b >= 'a' && b <= 'f':
		return b - 'a' + 10, true
	case b >= 'A' && b <= 'F':
		return b - 'A' + 10, true
	default:
		return 0, false
	}
}

func hasASCIIFoldPrefix(s, lowerPrefix string) bool {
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

func hasUsersPathPrefix(s string) bool {
	return hasASCIIFoldPrefix(strings.TrimLeft(s, "/"), "users/")
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isASCIILetterOrDigit(b byte) bool {
	return isASCIILetter(b) || (b >= '0' && b <= '9')
}

func isWordByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '_'
}

func isUnixPathTokenByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '.' || b == '_' || b == '-' || b == '/'
}

func isUsernameByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '.' || b == '_' || b == '-'
}

func isIPv6LiteralByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F') || b == ':' || b == '.'
}

func isIPv6ZoneByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '.' || b == '_' || b == '~' || b == '%' || b == '-'
}

func isURLSchemeChar(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '+' || b == '.' || b == '-'
}

func isPathEndDelimiter(b byte) bool {
	switch b {
	case ' ', '\t', '\n', '\r', '\v', '\f',
		'"', '\'', '`',
		'<', '>', ')', ']', ',', ';', '|', '{', '}', '[', '?', '#':
		return true
	default:
		return false
	}
}
