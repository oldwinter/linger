package typedcard

import (
	"strings"
	"unicode/utf8"
)

// HasInvalidNULOrUTF8 reports whether s contains a NUL byte or invalid UTF-8
// that PostgreSQL text/jsonb columns reject.
func HasInvalidNULOrUTF8(s string) bool {
	return strings.IndexByte(s, 0) >= 0 || !utf8.ValidString(s)
}

func hasInvalidNULOrUTF8Value(v any) bool {
	switch x := v.(type) {
	case string:
		return HasInvalidNULOrUTF8(x)
	case []string:
		for _, item := range x {
			if HasInvalidNULOrUTF8(item) {
				return true
			}
		}
	case []any:
		for _, item := range x {
			if hasInvalidNULOrUTF8Value(item) {
				return true
			}
		}
	case map[string]any:
		for k, val := range x {
			if HasInvalidNULOrUTF8(k) || hasInvalidNULOrUTF8Value(val) {
				return true
			}
		}
	case map[string]string:
		for k, val := range x {
			if HasInvalidNULOrUTF8(k) || HasInvalidNULOrUTF8(val) {
				return true
			}
		}
	}
	return false
}

// HasInvalidDecisionCommandStrings reports whether decisionID or any string
// field or nested answer value in cmd contains a NUL byte or invalid UTF-8.
func HasInvalidDecisionCommandStrings(decisionID string, cmd DecisionAnswerCommand) bool {
	if HasInvalidNULOrUTF8(decisionID) ||
		HasInvalidNULOrUTF8(cmd.Decision) ||
		HasInvalidNULOrUTF8(cmd.Comment) ||
		HasInvalidNULOrUTF8(cmd.ConnectionID) ||
		HasInvalidNULOrUTF8(cmd.ApprovalScope) ||
		HasInvalidNULOrUTF8(cmd.SavedVaultRef) ||
		HasInvalidNULOrUTF8(cmd.ExpectedPayloadDigest) {
		return true
	}
	if cmd.EditedBody != nil && HasInvalidNULOrUTF8(*cmd.EditedBody) {
		return true
	}
	if cmd.EditedSubject != nil && HasInvalidNULOrUTF8(*cmd.EditedSubject) {
		return true
	}
	return hasInvalidNULOrUTF8Value(cmd.Links) ||
		hasInvalidNULOrUTF8Value(cmd.AttachmentUploadIDs) ||
		hasInvalidNULOrUTF8Value(cmd.Answers)
}
