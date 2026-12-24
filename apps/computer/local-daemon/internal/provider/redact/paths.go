package redact

import "regexp"

var (
	unixHomePathPattern        = regexp.MustCompile(`/(?:Users|home)/[^/\s'"<>)}\]]+/`)
	windowsHomePathPattern     = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\\\s'"<>)}\]]+\\`)
	windowsUNCPathPattern      = regexp.MustCompile(`\\\\[^\\\s'"<>)}\]]+\\[^\s'"<>)}\]]+`)
	windowsAbsolutePathPattern = regexp.MustCompile(`[A-Za-z]:\\[^\s'"<>)}\]]+`)
	unixAbsolutePathPattern    = regexp.MustCompile(`(^|[\s('"={\[,;])/(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]*`)
)

// FailureText removes credentials and absolute filesystem paths from a
// runtime failure before it reaches diagnostics or a public error detail.
func FailureText(raw string) string {
	raw = Text(raw)
	redacted := windowsHomePathPattern.ReplaceAllString(
		unixHomePathPattern.ReplaceAllString(raw, "~/"),
		`~\`,
	)
	redacted = windowsUNCPathPattern.ReplaceAllString(redacted, "[redacted-path]")
	redacted = windowsAbsolutePathPattern.ReplaceAllString(redacted, "[redacted-path]")
	redacted = unixAbsolutePathPattern.ReplaceAllString(redacted, "${1}[redacted-path]")
	return redacted
}
