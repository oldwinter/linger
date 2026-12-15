package localtools

import "encoding/json"

// attachBotWallResult merges _meta.bot_wall and its COMPUTER_BOT_WALL hint
// onto result idempotently (skipping if _meta.bot_wall is already attached).
// It also attaches to isError:true replies (e.g. a run_script whose waitFor
// failed after redirecting to a challenge page) when the caller observed a
// bot wall from a separate successful read.
func attachBotWallResult(result json.RawMessage, signal *botWallSignal, hint string) json.RawMessage {
	if signal == nil || len(result) == 0 {
		return result
	}
	var reply map[string]any
	if json.Unmarshal(result, &reply) != nil {
		return result
	}
	meta, _ := reply["_meta"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	if _, exists := meta["bot_wall"]; exists {
		return result
	}
	meta["bot_wall"] = signal
	reply["_meta"] = meta
	content, _ := reply["content"].([]any)
	hintBlock := map[string]any{"type": "text", "text": hint}
	reply["content"] = append(content, hintBlock)
	encoded, err := json.Marshal(reply)
	if err != nil {
		return result
	}
	return encoded
}
