package localmodels

import "encoding/json"

func equalInt64Ptr(a, b *int64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func parseIdleTTLSecondsPatch(nested, top map[string]json.RawMessage, req putModelPresetRequest, incoming *ModelPreset, presence *ModelPresetFieldPresence) {
	_, nestedPresent := nested["idle_ttl_seconds"]
	_, topPresent := top["idle_ttl_seconds"]
	if !nestedPresent && !topPresent {
		return
	}
	presence.IdleTTLSeconds = true
	if nestedPresent {
		if req.Preset != nil && req.Preset.IdleTTLSeconds != nil {
			value := *req.Preset.IdleTTLSeconds
			incoming.IdleTTLSeconds = &value
		}
		return
	}
	if req.IdleTTLSeconds != nil {
		value := *req.IdleTTLSeconds
		incoming.IdleTTLSeconds = &value
	}
}
