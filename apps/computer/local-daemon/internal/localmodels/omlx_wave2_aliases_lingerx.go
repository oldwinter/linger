package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

var omlxReservedAliasNames = map[string]struct{}{
	"default":    {},
	"pi-default": {},
	"auto":       {},
	"all":        {},
	"none":       {},
	"off":        {},
	"null":       {},
	"undefined":  {},
	"admin":      {},
	"health":     {},
	"status":     {},
	"models":     {},
	"v1":         {},
	"system":     {},
	"bench":      {},
	"usage":      {},
	"cache":      {},
}

// OMLXAliasModelActionRequest is the control-socket request body for
// POST /v1/local-models/omlx/models/load and /v1/local-models/omlx/models/unload.
type OMLXAliasModelActionRequest struct {
	ModelID string `json:"model_id,omitempty"`
	Alias   string `json:"alias,omitempty"`
}

// OMLXAliasModelActionResult is the control-socket response payload for
// loading or unloading a managed oMLX model by canonical ID or semantic alias
// (oMLX v0.8.10.dev1 #7056).
type OMLXAliasModelActionResult struct {
	Supported       bool   `json:"supported"`
	Reason          string `json:"reason,omitempty"`
	Action          string `json:"action"`
	Target          string `json:"target"`
	ResolvedModelID string `json:"resolved_model_id,omitempty"`
	Accepted        bool   `json:"accepted"`
	Status          string `json:"status,omitempty"`
	ObservedAt      string `json:"observed_at,omitempty"`
}

// ValidateOMLXAlias validates a single semantic model alias strictly against
// ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$ while rejecting path traversal (".."),
// double/trailing slashes, control characters, whitespace, reserved names, and
// collisions with canonicalModelID.
func ValidateOMLXAlias(raw string, canonicalModelID string) (string, error) {
	if raw == "" || raw != strings.TrimSpace(raw) {
		return "", fmt.Errorf("%w: alias must be non-empty without surrounding whitespace", ErrInvalidOMLXAdditionalAliases)
	}
	if len(raw) > MaxOMLXAliasLen {
		return "", fmt.Errorf("%w: alias exceeds maximum length of %d bytes", ErrInvalidOMLXAdditionalAliases, MaxOMLXAliasLen)
	}
	first := raw[0]
	if !isASCIIAlphaNum(first) {
		return "", fmt.Errorf("%w: alias must start with an ASCII letter or digit", ErrInvalidOMLXAdditionalAliases)
	}
	if strings.HasSuffix(raw, "/") || strings.Contains(raw, "..") || strings.Contains(raw, "//") {
		return "", fmt.Errorf("%w: alias contains disallowed path traversal or slash sequence", ErrInvalidOMLXAdditionalAliases)
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !isASCIIAlphaNum(c) && c != '.' && c != '_' && c != ':' && c != '@' && c != '/' && c != '-' {
			return "", fmt.Errorf("%w: alias contains disallowed character", ErrInvalidOMLXAdditionalAliases)
		}
	}
	lower := strings.ToLower(raw)
	if _, reserved := omlxReservedAliasNames[lower]; reserved {
		return "", fmt.Errorf("%w: alias %q is reserved", ErrInvalidOMLXAdditionalAliases, raw)
	}
	if canon := strings.TrimSpace(canonicalModelID); canon != "" && strings.EqualFold(raw, canon) {
		return "", fmt.Errorf("%w: alias conflicts with canonical model identifier", ErrInvalidOMLXAdditionalAliases)
	}
	return raw, nil
}

// ValidateOMLXAdditionalAliases validates an array of semantic model aliases,
// enforcing MaxOMLXAdditionalAliases (16), per-alias character/traversal/reserved
// safety rules, canonical collision rejection, and case-insensitive duplicate
// rejection.
func ValidateOMLXAdditionalAliases(raw []string, canonicalModelID string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > MaxOMLXAdditionalAliases {
		return nil, fmt.Errorf("%w: at most %d aliases are allowed", ErrTooManyOMLXAliases, MaxOMLXAdditionalAliases)
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		valid, err := ValidateOMLXAlias(entry, canonicalModelID)
		if err != nil {
			return nil, err
		}
		key := strings.ToLower(valid)
		if _, dup := seen[key]; dup {
			return nil, fmt.Errorf("%w: %q", ErrDuplicateOMLXAlias, valid)
		}
		seen[key] = struct{}{}
		out = append(out, valid)
	}
	return out, nil
}

// ValidOMLXAliasOrModelTarget validates an identifier passed to alias-aware
// load/unload endpoints. It accepts either a valid served model path segment
// or a valid semantic alias (escaped via url.PathEscape before hitting oMLX).
func ValidOMLXAliasOrModelTarget(raw string) bool {
	if raw == "" || raw != strings.TrimSpace(raw) || len(raw) > 256 {
		return false
	}
	if ValidOMLXServedModelPathSegment(raw) {
		return true
	}
	_, err := ValidateOMLXAlias(raw, "")
	return err == nil
}

func isASCIIAlphaNum(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

func equalStringSlices(a, b []string) bool {
	return slices.Equal(a, b)
}

func cloneStringSlice(src []string) []string {
	if len(src) == 0 {
		return nil
	}
	return slices.Clone(src)
}

func appendOMLXAdditionalAliasesGroup(
	groups []OMLXSettingsFieldGroup,
	target *ModelPreset,
	prev *ModelPreset,
	clears OMLXV2ExplicitClears,
) []OMLXSettingsFieldGroup {
	var targetAliases, prevAliases []string
	if target != nil {
		targetAliases = target.AdditionalAliases
	}
	if prev != nil {
		prevAliases = prev.AdditionalAliases
	}
	if len(targetAliases) == 0 && len(prevAliases) == 0 && !clears.ClearAdditionalAliases {
		return groups
	}
	out := targetAliases
	if out == nil {
		out = []string{}
	}
	return append(groups, OMLXSettingsFieldGroup{
		PresetField: "additional_aliases",
		Capability:  "additional_aliases",
		APIKeys:     []string{"additional_aliases"},
		Patch:       map[string]any{"additional_aliases": out},
	})
}

func parseOMLXAdditionalAliasesPatch(
	nested map[string]json.RawMessage,
	top map[string]json.RawMessage,
	req putModelPresetRequest,
	incoming *ModelPreset,
	presence *ModelPresetFieldPresence,
	clears *OMLXV2ExplicitClears,
) error {
	var rawVal json.RawMessage
	var found bool
	var fromNested bool
	if nested != nil {
		if v, ok := nested["additional_aliases"]; ok {
			rawVal, found, fromNested = v, true, true
		}
	}
	if !found && top != nil {
		if v, ok := top["additional_aliases"]; ok {
			rawVal, found = v, true
		}
	}
	if !found {
		return nil
	}
	if strings.TrimSpace(string(rawVal)) == "null" {
		return errors.New("additional_aliases must be an array of strings and cannot be null")
	}
	presence.AdditionalAliases = true
	if fromNested && req.Preset != nil {
		incoming.AdditionalAliases = cloneStringSlice(req.Preset.AdditionalAliases)
	} else {
		incoming.AdditionalAliases = cloneStringSlice(req.AdditionalAliases)
	}
	if len(incoming.AdditionalAliases) == 0 {
		clears.ClearAdditionalAliases = true
	}
	return nil
}

func (b *OMLXBackend) mergeModelAliasesLocked(aliases map[string]string) {
	if len(aliases) == 0 {
		return
	}
	if b.modelAliases == nil {
		b.modelAliases = make(map[string]string, len(aliases))
	}
	for k, v := range aliases {
		b.modelAliases[k] = v
	}
}

// ResolveAliasToServedID resolves an alias or model ID to its known served
// model identifier when discovered in the catalog or persisted presets.
func (b *OMLXBackend) ResolveAliasToServedID(aliasOrID string) string {
	if b == nil {
		return ""
	}
	trimmed := strings.TrimSpace(aliasOrID)
	if trimmed == "" {
		return ""
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if served, ok := b.servedModels[trimmed]; ok && served != "" {
		return served
	}
	if served, ok := b.modelAliases[strings.ToLower(trimmed)]; ok && served != "" {
		return served
	}
	return ""
}

// LoadModelByAlias invokes POST /admin/api/models/{url.PathEscape(target)}/load
// on a managed writable loopback oMLX server (oMLX v0.8.10.dev1 #7056).
// External read-only engines fail closed with ErrReadOnlyExternalEngine before
// any HTTP request is constructed.
func (b *OMLXBackend) LoadModelByAlias(ctx context.Context, target string) (OMLXAliasModelActionResult, error) {
	return b.invokeAliasModelAction(ctx, "load", target)
}

// UnloadModelByAlias invokes POST /admin/api/models/{url.PathEscape(target)}/unload
// on a managed writable loopback oMLX server (oMLX v0.8.10.dev1 #7056).
// External read-only engines fail closed with ErrReadOnlyExternalEngine before
// any HTTP request is constructed.
func (b *OMLXBackend) UnloadModelByAlias(ctx context.Context, target string) (OMLXAliasModelActionResult, error) {
	return b.invokeAliasModelAction(ctx, "unload", target)
}

func (b *OMLXBackend) invokeAliasModelAction(ctx context.Context, action, target string) (OMLXAliasModelActionResult, error) {
	if action != "load" && action != "unload" {
		return OMLXAliasModelActionResult{Action: action, Target: target}, errors.New("invalid alias model action")
	}
	if !ValidOMLXAliasOrModelTarget(target) {
		return OMLXAliasModelActionResult{Action: action, Target: target}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil {
		return OMLXAliasModelActionResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Action:    action,
			Target:    target,
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXAliasModelActionResult{
			Supported: false,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
			Action:    action,
			Target:    target,
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXAliasModelActionResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Action:    action,
			Target:    target,
		}, nil
	}

	reqCtx, expectGen, exited, rawBaseURL, done, genErr := b.beginCurrentManagedRequest(ctx)
	if genErr != nil {
		if errors.Is(genErr, errOMLXBackendClosed) || errors.Is(genErr, errOMLXDeliberateStop) || errors.Is(genErr, errOMLXProcessExited) {
			return OMLXAliasModelActionResult{
				Supported: false,
				Reason:    OMLXDegradeReasonNotRunning,
				Action:    action,
				Target:    target,
			}, genErr
		}
		return OMLXAliasModelActionResult{Action: action, Target: target}, genErr
	}
	defer done()

	publishedBase := omlxPublishedOpenAIBaseURL(rawBaseURL)
	if validatedLoopbackURL(publishedBase) == "" {
		return OMLXAliasModelActionResult{Action: action, Target: target}, errors.New("omlx alias action requires a loopback HTTP URL with an explicit port")
	}

	escaped := url.PathEscape(target)
	escapedPath := "/admin/api/models/" + escaped + "/" + action

	body, statusCode, err := doOMLXWave2LoopbackRequestParts(
		reqCtx,
		http.MethodPost,
		publishedBase,
		escapedPath,
		"",
		b.apiKey,
		[]byte("{}"),
		b.client,
		maxOMLXWave2Timeout,
		maxOMLXCacheOpResponseBytes,
	)
	if cause := b.terminationCauseForBaseURL(expectGen, exited, rawBaseURL); cause != nil {
		return OMLXAliasModelActionResult{Action: action, Target: target}, cause
	}
	if err != nil {
		return OMLXAliasModelActionResult{Action: action, Target: target}, err
	}

	resolvedID := b.ResolveAliasToServedID(target)
	if statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusNotImplemented {
		return OMLXAliasModelActionResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonEndpointUnsupported,
			Action:          action,
			Target:          target,
			ResolvedModelID: resolvedID,
			Accepted:        false,
		}, nil
	}
	if statusCode == http.StatusNotFound {
		return OMLXAliasModelActionResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonEndpointUnsupported,
			Action:          action,
			Target:          target,
			ResolvedModelID: resolvedID,
			Accepted:        false,
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXAliasModelActionResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonAdminAuthRequired,
			Action:          action,
			Target:          target,
			ResolvedModelID: resolvedID,
			Accepted:        false,
		}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return OMLXAliasModelActionResult{Action: action, Target: target}, &omlxHTTPStatusError{
			op:         "alias/" + action,
			statusCode: statusCode,
			body:       body[:min(len(body), maxOMLXErrorBodyCaptureBytes)],
		}
	}

	statusLabel := "loaded"
	if action == "unload" {
		statusLabel = "unloaded"
	}
	if statusCode == http.StatusAccepted {
		statusLabel = "accepted"
	}
	var doc struct {
		ModelID string `json:"model_id"`
		Model   string `json:"model"`
		Status  string `json:"status"`
	}
	if len(body) > 0 && json.Unmarshal(body, &doc) == nil {
		if mid := sanitizeOMLXDisplayString(doc.ModelID, 256); mid != "" {
			resolvedID = mid
		} else if mid := sanitizeOMLXDisplayString(doc.Model, 256); mid != "" {
			resolvedID = mid
		}
		if st := sanitizeOMLXDisplayString(doc.Status, 64); st != "" {
			statusLabel = strings.ToLower(st)
		}
	}
	return OMLXAliasModelActionResult{
		Supported:       true,
		Action:          action,
		Target:          target,
		ResolvedModelID: resolvedID,
		Accepted:        true,
		Status:          statusLabel,
		ObservedAt:      time.Now().UTC().Format(time.RFC3339),
	}, nil
}
