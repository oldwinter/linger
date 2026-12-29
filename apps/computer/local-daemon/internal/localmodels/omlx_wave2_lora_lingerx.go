package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// OMLXPerRequestLoRADegradation describes a structured graceful degradation
// returned when an older local oMLX server rejects per-request LoRA fields
// (HTTP 422 extra_forbidden or HTTP 400 unknown/unsupported adapter field).
type OMLXPerRequestLoRADegradation struct {
	Supported       bool   `json:"supported"`
	Code            string `json:"code"`
	StatusCode      int    `json:"status_code"`
	FallbackAllowed bool   `json:"fallback_allowed"`
	Message         string `json:"message"`
}

// OMLXPerRequestLoRAOptions configures zero-reload per-request LoRA validation
// and mutual-exclusion enforcement (oMLX v0.8.8 #6361, per-adapter SSD prefix
// cache isolation #6888).
type OMLXPerRequestLoRAOptions struct {
	Adapter            string
	Preset             *ModelPreset
	LiveConflicts      *OMLXLiveConflictSnapshot
	AllowedRoots       []string
	RegisteredAdapters []string
}

// ValidateOMLXPerRequestLoRA strictly validates an optional per-request LoRA
// adapter identifier or authorized relative path:
//  1. Enforces ValidateOMLXLoRAAdapter character/length/prefix/traversal rules.
//  2. Rejects absolute paths, Windows drive letters, NUL/control chars, and "..".
//  3. When registeredAdapters contains an exact match, accepts it immediately.
//  4. When allowedRoots is non-empty (and no registered match was found),
//     resolves the relative path under each authorized root via
//     filepath.EvalSymlinks and fails closed if it does not exist or escapes
//     the canonical root boundary.
//  5. When registeredAdapters is non-empty and allowedRoots is empty, fails
//     closed unless adapter matches a registered adapter identifier.
func ValidateOMLXPerRequestLoRA(
	raw string,
	allowedRoots []string,
	registeredAdapters []string,
) (string, error) {
	if raw == "" || raw == "." || raw == ".." {
		return "", ErrInvalidOMLXLoRAAdapter
	}
	if strings.ContainsAny(raw, "\x00\\?%#") || filepath.IsAbs(raw) || hasWindowsDrivePrefix(raw) {
		return "", ErrInvalidOMLXLoRAAdapter
	}
	validID, err := ValidateOMLXLoRAAdapter(raw)
	if err != nil || validID == "" {
		return "", ErrInvalidOMLXLoRAAdapter
	}
	if len(registeredAdapters) > 0 && slices.Contains(registeredAdapters, validID) {
		return validID, nil
	}
	if len(allowedRoots) > 0 {
		if !isContainedWithinAuthorizedLoRARoot(validID, allowedRoots) {
			return "", ErrInvalidOMLXLoRAAdapter
		}
		return validID, nil
	}
	if len(registeredAdapters) > 0 {
		return "", ErrInvalidOMLXLoRAAdapter
	}
	return validID, nil
}

func hasWindowsDrivePrefix(raw string) bool {
	if len(raw) < 2 || raw[1] != ':' {
		return false
	}
	c := raw[0]
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isContainedWithinAuthorizedLoRARoot(relPath string, allowedRoots []string) bool {
	if relPath == "" || filepath.IsAbs(relPath) || strings.HasPrefix(relPath, "/") || strings.Contains(relPath, "..") {
		return false
	}
	relOS := filepath.FromSlash(relPath)
	for _, root := range allowedRoots {
		trimmedRoot := strings.TrimSpace(root)
		if trimmedRoot == "" {
			continue
		}
		absRoot, err := filepath.Abs(trimmedRoot)
		if err != nil {
			continue
		}
		realRoot, err := filepath.EvalSymlinks(absRoot)
		if err != nil {
			continue
		}
		candidate := filepath.Join(realRoot, relOS)
		if _, statErr := os.Lstat(candidate); statErr != nil {
			continue
		}
		realCandidate, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(realRoot, realCandidate)
		if err != nil {
			continue
		}
		if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		return true
	}
	return false
}

// BuildOMLXPerRequestLoRAPayload returns a cloned chat/completions request
// payload with per-request "lora_adapter" attached for zero-reload switching
// on a loaded base model (preserving independent SSD prefix caches #6888).
//
// Enforces PR-OM3 mutual exclusion: if the model preset or live oMLX settings
// enable DFlash/MTP speculative decoding, returns ErrSpeculativeLoRAConflict
// instead of silently overriding speculative decoding.
func BuildOMLXPerRequestLoRAPayload(
	basePayload map[string]any,
	opts OMLXPerRequestLoRAOptions,
) (map[string]any, error) {
	if basePayload == nil {
		return nil, errors.New("base chat completion payload is required")
	}
	validAdapter, err := ValidateOMLXPerRequestLoRA(opts.Adapter, opts.AllowedRoots, opts.RegisteredAdapters)
	if err != nil {
		return nil, err
	}
	if opts.Preset != nil {
		mode := strings.ToLower(strings.TrimSpace(opts.Preset.SpeculativeDecoding))
		if mode == ModelPresetSpeculativeDecodingDFlash || mode == ModelPresetSpeculativeDecodingMTP {
			return nil, ErrSpeculativeLoRAConflict
		}
	}
	if opts.LiveConflicts != nil {
		if !opts.LiveConflicts.Readable {
			return nil, ErrSpeculativeConflictStateUnknown
		}
		if opts.LiveConflicts.ActiveSpeculative == OMLXConflictStatusTrue {
			return nil, ErrSpeculativeLoRAConflict
		}
	}
	out := make(map[string]any, len(basePayload)+1)
	maps.Copy(out, basePayload)
	out["lora_adapter"] = validAdapter
	return out, nil
}

// ClassifyOMLXPerRequestLoRAError inspects an HTTP 422/400 response returned
// by an older oMLX server when a per-request lora_adapter field is rejected,
// yielding a structured capability degradation instead of silent drop or hang.
func ClassifyOMLXPerRequestLoRAError(statusCode int, body []byte) (OMLXPerRequestLoRADegradation, bool) {
	if statusCode != http.StatusUnprocessableEntity && statusCode != http.StatusBadRequest {
		return OMLXPerRequestLoRADegradation{}, false
	}
	isLoRAFieldKey := func(k string) bool {
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "lora_adapter", "lora", "adapter", "adapter_path", "lora_path":
			return true
		default:
			return false
		}
	}
	for _, key := range ParseOMLX422ExtraForbiddenKeys(body) {
		if isLoRAFieldKey(key) {
			return OMLXPerRequestLoRADegradation{
				Supported:       false,
				Code:            OMLXDegradeReasonPerRequestLoRAUnsupp,
				StatusCode:      statusCode,
				FallbackAllowed: true,
				Message:         "This local oMLX server version does not support per-request LoRA switching (upgrade to oMLX >= v0.8.8).",
			}, true
		}
	}

	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXPerRequestLoRADegradation{}, false
	}
	var doc map[string]any
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXPerRequestLoRADegradation{}, false
	}
	isStructuredLoRACode := func(raw string) bool {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "unsupported_lora_adapter", "lora_not_supported", "per_request_lora_unsupported", "extra_forbidden", "unknown_field":
			return true
		default:
			return false
		}
	}
	checkObj := func(obj map[string]any) bool {
		if obj == nil {
			return false
		}
		if param, ok := obj["param"].(string); ok && isLoRAFieldKey(param) {
			return true
		}
		if field, ok := obj["field"].(string); ok && isLoRAFieldKey(field) {
			return true
		}
		for _, k := range []string{"code", "error_code", "type", "reason"} {
			if s, ok := obj[k].(string); ok && isStructuredLoRACode(s) {
				if s == "extra_forbidden" || s == "unknown_field" {
					// Require explicit field/param match for generic unknown_field.
					continue
				}
				return true
			}
		}
		return false
	}
	if checkObj(doc) {
		return OMLXPerRequestLoRADegradation{
			Supported:       false,
			Code:            OMLXDegradeReasonPerRequestLoRAUnsupp,
			StatusCode:      statusCode,
			FallbackAllowed: true,
			Message:         "This local oMLX server version does not support per-request LoRA switching (upgrade to oMLX >= v0.8.8).",
		}, true
	}
	if nested, ok := doc["error"].(map[string]any); ok && checkObj(nested) {
		return OMLXPerRequestLoRADegradation{
			Supported:       false,
			Code:            OMLXDegradeReasonPerRequestLoRAUnsupp,
			StatusCode:      statusCode,
			FallbackAllowed: true,
			Message:         "This local oMLX server version does not support per-request LoRA switching (upgrade to oMLX >= v0.8.8).",
		}, true
	}
	if detailList, ok := doc["detail"].([]any); ok {
		for _, item := range detailList {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			locList, ok := m["loc"].([]any)
			if !ok {
				continue
			}
			for _, seg := range locList {
				if s, ok := seg.(string); ok && isLoRAFieldKey(s) {
					return OMLXPerRequestLoRADegradation{
						Supported:       false,
						Code:            OMLXDegradeReasonPerRequestLoRAUnsupp,
						StatusCode:      statusCode,
						FallbackAllowed: true,
						Message:         "This local oMLX server version does not support per-request LoRA switching (upgrade to oMLX >= v0.8.8).",
					}, true
				}
			}
		}
	}
	return OMLXPerRequestLoRADegradation{}, false
}

// PostChatCompletionWithLoRA issues a bounded loopback /v1/chat/completions
// request with per-request LoRA switching, checking both preset and live
// speculative-decoding mutual exclusion before sending, and classifying older
// oMLX HTTP 422/400 rejections into OMLXPerRequestLoRADegradation.
func (b *OMLXBackend) PostChatCompletionWithLoRA(
	ctx context.Context,
	modelID string,
	basePayload map[string]any,
	opts OMLXPerRequestLoRAOptions,
) ([]byte, *OMLXPerRequestLoRADegradation, error) {
	if b == nil || b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return nil, nil, errors.New("omlx backend is not running")
	}
	if !ValidOMLXServedModelPathSegment(modelID) {
		return nil, nil, ErrInvalidOMLXModelPathSegment
	}
	if opts.LiveConflicts == nil {
		snap := b.ProbeModelLiveConflicts(ctx, modelID)
		if snap.Readable {
			opts.LiveConflicts = &snap
		} else if snap.Reason != OMLXDegradeReasonEndpointUnsupported && snap.Reason != OMLXDegradeReasonAdminAuthRequired {
			opts.LiveConflicts = &snap
		}
	}
	payload, err := BuildOMLXPerRequestLoRAPayload(basePayload, opts)
	if err != nil {
		return nil, nil, err
	}
	if _, hasModel := payload["model"]; !hasModel {
		payload["model"] = b.resolveServedModelID(modelID)
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, nil, errors.New("failed to encode omlx per-request lora payload")
	}
	endpoint := strings.TrimSuffix(omlxPublishedOpenAIBaseURL(b.currentBaseURL()), "/v1") + "/v1/chat/completions"
	body, statusCode, reqErr := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodPost,
		endpoint,
		b.apiKey,
		encoded,
		b.client,
		maxOMLXWave2Timeout,
		maxOMLXWave2ResponseBytes,
	)
	if reqErr != nil {
		return nil, nil, reqErr
	}
	if statusCode >= 200 && statusCode < 300 {
		return body, nil, nil
	}
	if deg, ok := ClassifyOMLXPerRequestLoRAError(statusCode, body); ok {
		return nil, &deg, fmt.Errorf("%s: %s", deg.Code, deg.Message)
	}
	return nil, nil, &omlxHTTPStatusError{
		op:         "chat completion",
		statusCode: statusCode,
		body:       body[:min(len(body), maxOMLXErrorBodyCaptureBytes)],
	}
}
