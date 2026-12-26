package daemon

import (
	"bytes"
	"encoding/json"
)

// The hello and legacy diagnostics envelopes reject unknown fields. Strip
// only the catalog, leaving the retained inventory intact for post-welcome
// replay. Work on the wire payload so provider-specific fields survive.
func omitGatewayCommands(raw json.RawMessage, changed bool) (json.RawMessage, bool) {
	if !bytes.Contains(raw, []byte(`"available_commands"`)) {
		return raw, changed
	}
	var diagnostics []map[string]json.RawMessage
	if json.Unmarshal(raw, &diagnostics) != nil {
		return raw, changed
	}
	for _, diagnostic := range diagnostics {
		delete(diagnostic, "available_commands")
	}
	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		return raw, changed
	}
	return encoded, true
}
