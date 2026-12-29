package mobilegateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxVoiceSettingsPatchBytes = 256 * 1024
	maxVoiceSettingsArrayItems = 2000
)

type voiceSettingsGuardError struct {
	status  int
	code    string
	message string
}

func (e *voiceSettingsGuardError) Error() string {
	return e.message
}

func isVoiceSettingsPatchRoute(method, path string) bool {
	if method != http.MethodPatch {
		return false
	}
	trimmed := strings.TrimPrefix(path, "/")
	parts := strings.Split(trimmed, "/")
	return len(parts) == 4 &&
		parts[0] == "v0" &&
		parts[1] == "tenants" &&
		parts[2] != "" &&
		parts[3] == "voice-settings"
}

// sanitizeMobileVoiceSettingsPatch enforces the strict mobile field allowlist on
// PATCH /v0/tenants/:tenantId/voice-settings so phones can only update personal
// vocabulary, spoken languages, and summary output language, never provider,
// local model, computer, STT, or TTS configuration. It rejects non-identity
// Content-Encoding, oversized/non-UTF-8/NUL/BOM bodies, non-object bodies,
// escaped keys, duplicate keys, unknown or mixed-case keys, wrong value types,
// and trailing tokens, then re-serializes canonical JSON containing only the
// allowlisted fields.
func sanitizeMobileVoiceSettingsPatch(body io.Reader, headers http.Header) ([]byte, *voiceSettingsGuardError) {
	for _, enc := range headers.Values("Content-Encoding") {
		for _, part := range strings.Split(enc, ",") {
			trimmed := strings.TrimSpace(part)
			if trimmed != "" && !strings.EqualFold(trimmed, "identity") {
				return nil, &voiceSettingsGuardError{
					status:  http.StatusBadRequest,
					code:    "INVALID_REQUEST",
					message: "Content-Encoding is not supported for mobile voice settings updates.",
				}
			}
		}
	}
	for _, clRaw := range headers.Values("Content-Length") {
		if cl, err := strconv.ParseInt(strings.TrimSpace(clRaw), 10, 64); err == nil && cl > maxVoiceSettingsPatchBytes {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusBadRequest,
				code:    "INVALID_REQUEST",
				message: "Voice settings update body exceeds the maximum allowed size.",
			}
		}
	}

	raw, err := io.ReadAll(io.LimitReader(body, maxVoiceSettingsPatchBytes+1))
	if err != nil {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Failed to read voice settings update body.",
		}
	}
	if len(raw) > maxVoiceSettingsPatchBytes {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update body exceeds the maximum allowed size.",
		}
	}
	return validateAndCanonicalizeVoiceSettingsPatch(raw)
}

func validateAndCanonicalizeVoiceSettingsPatch(raw []byte) ([]byte, *voiceSettingsGuardError) {
	if len(raw) == 0 || !utf8.Valid(raw) {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update body must be valid UTF-8 JSON.",
		}
	}
	if bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) || bytes.IndexByte(raw, 0x00) >= 0 {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update body contains disallowed byte sequences.",
		}
	}

	p := &strictVoicePatchParser{data: raw}
	p.skipWS()
	if p.pos >= len(p.data) || p.data[p.pos] != '{' {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update body must be a JSON object.",
		}
	}
	p.pos++
	p.skipWS()

	if p.pos < len(p.data) && p.data[p.pos] == '}' {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update must include at least one allowed field.",
		}
	}

	seen := map[string]bool{}
	var (
		hasCustomVocab bool
		customVocab    []string
		hasSpoken      bool
		spoken         []string
		hasSummary     bool
		summary        string
	)

	for {
		p.skipWS()
		key, hadEscape, keyErr := p.readString()
		if keyErr != nil {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusBadRequest,
				code:    "INVALID_REQUEST",
				message: "Voice settings update contains malformed JSON.",
			}
		}
		if hadEscape {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusForbidden,
				code:    "FORBIDDEN_FIELD",
				message: "Escaped property names are not allowed in mobile voice settings updates.",
			}
		}
		switch key {
		case "custom_vocabulary", "spoken_languages", "summary_output_language":
		default:
			return nil, &voiceSettingsGuardError{
				status:  http.StatusForbidden,
				code:    "FORBIDDEN_FIELD",
				message: "This voice settings field cannot be modified from mobile.",
			}
		}
		if seen[key] {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusBadRequest,
				code:    "INVALID_REQUEST",
				message: "Duplicate JSON keys are not allowed in voice settings updates.",
			}
		}
		seen[key] = true

		p.skipWS()
		if p.pos >= len(p.data) || p.data[p.pos] != ':' {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusBadRequest,
				code:    "INVALID_REQUEST",
				message: "Voice settings update contains malformed JSON.",
			}
		}
		p.pos++
		p.skipWS()

		switch key {
		case "custom_vocabulary":
			arr, arrErr := p.readStringArray()
			if arrErr != nil {
				return nil, &voiceSettingsGuardError{
					status:  http.StatusBadRequest,
					code:    "INVALID_REQUEST",
					message: "custom_vocabulary must be an array of strings.",
				}
			}
			hasCustomVocab = true
			customVocab = arr
		case "spoken_languages":
			arr, arrErr := p.readStringArray()
			if arrErr != nil {
				return nil, &voiceSettingsGuardError{
					status:  http.StatusBadRequest,
					code:    "INVALID_REQUEST",
					message: "spoken_languages must be an array of strings.",
				}
			}
			hasSpoken = true
			spoken = arr
		case "summary_output_language":
			val, _, valErr := p.readString()
			if valErr != nil || strings.TrimSpace(val) == "" || strings.EqualFold(strings.TrimSpace(val), "auto") {
				return nil, &voiceSettingsGuardError{
					status:  http.StatusBadRequest,
					code:    "INVALID_REQUEST",
					message: "summary_output_language must be a valid non-empty language string.",
				}
			}
			hasSummary = true
			summary = val
		}

		p.skipWS()
		if p.pos >= len(p.data) {
			return nil, &voiceSettingsGuardError{
				status:  http.StatusBadRequest,
				code:    "INVALID_REQUEST",
				message: "Voice settings update contains truncated JSON.",
			}
		}
		if p.data[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.data[p.pos] == '}' {
			p.pos++
			break
		}
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update contains malformed JSON.",
		}
	}

	p.skipWS()
	if p.pos != len(p.data) {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Voice settings update must not contain trailing tokens.",
		}
	}

	type canonicalPatch struct {
		CustomVocabulary      *[]string `json:"custom_vocabulary,omitempty"`
		SpokenLanguages       *[]string `json:"spoken_languages,omitempty"`
		SummaryOutputLanguage *string   `json:"summary_output_language,omitempty"`
	}
	var out canonicalPatch
	if hasCustomVocab {
		if customVocab == nil {
			customVocab = []string{}
		}
		out.CustomVocabulary = &customVocab
	}
	if hasSpoken {
		if spoken == nil {
			spoken = []string{}
		}
		out.SpokenLanguages = &spoken
	}
	if hasSummary {
		out.SummaryOutputLanguage = &summary
	}
	canonical, err := json.Marshal(out)
	if err != nil {
		return nil, &voiceSettingsGuardError{
			status:  http.StatusBadRequest,
			code:    "INVALID_REQUEST",
			message: "Failed to encode voice settings update.",
		}
	}
	return canonical, nil
}

type strictVoicePatchParser struct {
	data []byte
	pos  int
}

var errMalformedStrictJSON = errors.New("malformed strict JSON")

func (p *strictVoicePatchParser) skipWS() {
	for p.pos < len(p.data) {
		switch p.data[p.pos] {
		case ' ', '\t', '\r', '\n':
			p.pos++
		default:
			return
		}
	}
}

func (p *strictVoicePatchParser) readStringArray() ([]string, error) {
	if p.pos >= len(p.data) || p.data[p.pos] != '[' {
		return nil, errMalformedStrictJSON
	}
	p.pos++
	p.skipWS()
	if p.pos >= len(p.data) {
		return nil, errMalformedStrictJSON
	}
	if p.data[p.pos] == ']' {
		p.pos++
		return []string{}, nil
	}
	out := make([]string, 0, 8)
	for {
		p.skipWS()
		val, _, err := p.readString()
		if err != nil {
			return nil, err
		}
		if len(out) >= maxVoiceSettingsArrayItems {
			return nil, errMalformedStrictJSON
		}
		out = append(out, val)
		p.skipWS()
		if p.pos >= len(p.data) {
			return nil, errMalformedStrictJSON
		}
		if p.data[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.data[p.pos] == ']' {
			p.pos++
			return out, nil
		}
		return nil, errMalformedStrictJSON
	}
}

func (p *strictVoicePatchParser) readString() (string, bool, error) {
	if p.pos >= len(p.data) || p.data[p.pos] != '"' {
		return "", false, errMalformedStrictJSON
	}
	p.pos++
	var buf strings.Builder
	hadEscape := false
	for p.pos < len(p.data) {
		b := p.data[p.pos]
		if b == '"' {
			p.pos++
			return buf.String(), hadEscape, nil
		}
		if b < 0x20 {
			return "", false, errMalformedStrictJSON
		}
		if b == '\\' {
			hadEscape = true
			p.pos++
			if p.pos >= len(p.data) {
				return "", false, errMalformedStrictJSON
			}
			esc := p.data[p.pos]
			p.pos++
			switch esc {
			case '"', '\\', '/':
				buf.WriteByte(esc)
			case 'b':
				buf.WriteByte('\b')
			case 'f':
				buf.WriteByte('\f')
			case 'n':
				buf.WriteByte('\n')
			case 'r':
				buf.WriteByte('\r')
			case 't':
				buf.WriteByte('\t')
			case 'u':
				r, err := p.readHex4()
				if err != nil {
					return "", false, err
				}
				if r == 0 {
					return "", false, errMalformedStrictJSON
				}
				if utf16.IsSurrogate(r) {
					if r >= 0xDC00 || p.pos+6 > len(p.data) || p.data[p.pos] != '\\' || p.data[p.pos+1] != 'u' {
						return "", false, errMalformedStrictJSON
					}
					p.pos += 2
					low, err := p.readHex4()
					if err != nil || low < 0xDC00 || low > 0xDFFF {
						return "", false, errMalformedStrictJSON
					}
					buf.WriteRune(utf16.DecodeRune(r, low))
				} else {
					buf.WriteRune(r)
				}
			default:
				return "", false, errMalformedStrictJSON
			}
			continue
		}
		r, size := utf8.DecodeRune(p.data[p.pos:])
		if r == utf8.RuneError && size == 1 {
			return "", false, errMalformedStrictJSON
		}
		buf.WriteRune(r)
		p.pos += size
	}
	return "", false, errMalformedStrictJSON
}

func (p *strictVoicePatchParser) readHex4() (rune, error) {
	if p.pos+4 > len(p.data) {
		return 0, errMalformedStrictJSON
	}
	var val rune
	for i := 0; i < 4; i++ {
		c := p.data[p.pos+i]
		val <<= 4
		switch {
		case c >= '0' && c <= '9':
			val |= rune(c - '0')
		case c >= 'a' && c <= 'f':
			val |= rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			val |= rune(c-'A') + 10
		default:
			return 0, errMalformedStrictJSON
		}
	}
	p.pos += 4
	return val, nil
}
