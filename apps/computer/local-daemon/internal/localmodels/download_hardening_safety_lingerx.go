package localmodels

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const maxSanitizedTransportErrorRunes = 400

var (
	htmlScriptOrStylePattern       = regexp.MustCompile(`(?is)<(?:script|style)\b[^>]*>.*?</(?:script|style)>`)
	htmlDocSignaturePattern        = regexp.MustCompile(`(?is)<!doctype\s+html\b|</?(?:html|head|body)\b`)
	htmlDoctypeOrElementTagPattern = regexp.MustCompile(`(?is)<!doctype\b[^>]*>|<!--.*?-->|</?(?:html|head|body|title|meta|link|base|noscript|script|style|div|span|p|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|form|input|button|select|option|textarea|label|iframe|frame|frameset|svg|img|a|br|hr|center|font|b|i|u|strong|em|small|code|pre|blockquote|section|article|aside|header|footer|nav|main)\b[^>]*>`)
	ansiOSCSequencePattern         = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)`)
	ansiCSISequencePattern         = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]?`)
	ansiTwoByteEscPattern          = regexp.MustCompile(`\x1b[@-Z\\-_]?`)
	modelHubTokenPattern           = regexp.MustCompile(`\b(?:hf_[A-Za-z0-9_-]{4,}|ms[-_][A-Za-z0-9_-]{4,})\b`)
)

func relocationRequiredFreeBytes(bytesTotal int64, marginBytes uint64) (uint64, error) {
	if bytesTotal < 0 {
		return 0, fmt.Errorf("%w: negative relocation byte total", ErrRelocationInvalidPath)
	}
	base := uint64(bytesTotal)
	if base > math.MaxUint64-marginBytes {
		return math.MaxUint64, nil
	}
	return base + marginBytes, nil
}

func stripANSIEscapesAndControls(raw string) string {
	cleaned := ansiOSCSequencePattern.ReplaceAllString(raw, " ")
	cleaned = ansiCSISequencePattern.ReplaceAllString(cleaned, " ")
	cleaned = ansiTwoByteEscPattern.ReplaceAllString(cleaned, " ")
	return strings.Map(func(r rune) rune {
		if r == 0x7f || (r >= 0x80 && r <= 0x9f) || (r < 0x20 && r != '\t' && r != '\n' && r != '\r') {
			return ' '
		}
		return r
	}, cleaned)
}

func sanitizeDiagnosticBodySnippet(raw string, maxRunes int, extraTokens ...string) string {
	scrubbed := raw
	for _, token := range extraTokens {
		token = strings.TrimSpace(token)
		if len(token) < 4 {
			continue
		}
		scrubbed = strings.ReplaceAll(scrubbed, "Bearer "+token, "Bearer [REDACTED]")
		scrubbed = strings.ReplaceAll(scrubbed, token, "[REDACTED]")
	}
	scrubbed = htmlScriptOrStylePattern.ReplaceAllString(scrubbed, " ")
	if !isStructuredXMLPayload(scrubbed) {
		scrubbed = htmlDoctypeOrElementTagPattern.ReplaceAllString(scrubbed, " ")
	}
	scrubbed = stripANSIEscapesAndControls(scrubbed)
	scrubbed = urlQueryCredential.ReplaceAllString(scrubbed, "$1?[REDACTED]")
	scrubbed = modelHubTokenPattern.ReplaceAllString(scrubbed, "[REDACTED API KEY]")
	scrubbed = redact.Text(scrubbed)
	scrubbed = strings.Join(strings.Fields(scrubbed), " ")
	if maxRunes > 0 && utf8.RuneCountInString(scrubbed) > maxRunes {
		runes := []rune(scrubbed)
		scrubbed = string(runes[:maxRunes]) + "..."
	}
	return scrubbed
}

func isStructuredXMLPayload(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return len(trimmed) >= 5 && strings.EqualFold(trimmed[:5], "<?xml") && !htmlDocSignaturePattern.MatchString(trimmed)
}

func sanitizeTransportErrorText(err error) string {
	if err == nil {
		return ""
	}
	return sanitizeDiagnosticBodySnippet(err.Error(), maxSanitizedTransportErrorRunes)
}

func hasSingleHardLink(info os.FileInfo) bool {
	if nlink, known := fileLinkCount(info); known && nlink > 1 {
		return false
	}
	return true
}

func hasPathTraversalOrNul(raw string) bool {
	if strings.ContainsRune(raw, 0) {
		return true
	}
	return rawPathHasParentSegment(raw)
}

func verifyConfinedDiskJobsDir(stateDir, namespace string) (string, bool) {
	trimmedState := strings.TrimSpace(stateDir)
	if trimmedState == "" || !filepath.IsAbs(trimmedState) || hasPathTraversalOrNul(trimmedState) {
		return "", false
	}
	cleanState := filepath.Clean(trimmedState)
	stateInfo, err := os.Lstat(cleanState)
	if err != nil || stateInfo.Mode()&os.ModeSymlink != 0 || !stateInfo.IsDir() {
		return "", false
	}
	nsDir := filepath.Join(cleanState, namespace)
	nsInfo, err := os.Lstat(nsDir)
	if err != nil || nsInfo.Mode()&os.ModeSymlink != 0 || !nsInfo.IsDir() {
		return "", false
	}
	jobsDir := filepath.Join(nsDir, "jobs")
	jobsInfo, err := os.Lstat(jobsDir)
	if err != nil || jobsInfo.Mode()&os.ModeSymlink != 0 || !jobsInfo.IsDir() {
		return "", false
	}
	return jobsDir, true
}

func isModelBusyWithAdoptedDiskJob(l *Library, modelID string) bool {
	if l == nil || !ValidModelID(modelID) {
		return false
	}
	tool := l.currentTool()
	if tool == nil {
		return false
	}
	trimmedState := strings.TrimSpace(tool.StateDirectory)
	if trimmedState == "" || !filepath.IsAbs(trimmedState) || hasPathTraversalOrNul(trimmedState) {
		return false
	}
	cleanState := filepath.Clean(trimmedState)
	nsDir := filepath.Join(cleanState, "library")
	if nsInfo, err := os.Lstat(nsDir); err != nil {
		return !errors.Is(err, os.ErrNotExist)
	} else if nsInfo.Mode()&os.ModeSymlink != 0 || !nsInfo.IsDir() {
		return true
	}
	jobsDir := filepath.Join(nsDir, "jobs")
	if jobsInfo, err := os.Lstat(jobsDir); err != nil {
		return !errors.Is(err, os.ErrNotExist)
	} else if jobsInfo.Mode()&os.ModeSymlink != 0 || !jobsInfo.IsDir() {
		return true
	}
	safe := sanitizeModelFilename(modelID)
	jobPath := filepath.Join(jobsDir, safe+".json")
	if _, err := os.Lstat(jobPath); err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	_, st := readDiskLibraryJob(cleanState, modelID)
	return st != diskJobInactive
}
