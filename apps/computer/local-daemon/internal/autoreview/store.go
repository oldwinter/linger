package autoreview

import (
	"encoding/json"
	"path/filepath"

	arfs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	stateFileName   = "autoreview-state.json"
	stateFileSchema = "lingerx.autoreview/v1"
)

type persistedState struct {
	Schema         string                 `json:"schema"`
	Config         GateConfig             `json:"config"`
	PersonalRules  []PersonalRule         `json:"personal_rules,omitempty"`
	CircuitBreaker CircuitBreakerSnapshot `json:"circuit_breaker,omitempty"`
	Autonomy       AutonomySnapshot       `json:"autonomy,omitempty"`
}

func stateFilePath(stateDir string) string {
	return filepath.Join(stateDir, "autoreview", stateFileName)
}

func loadPersistedState(stateDir string) (persistedState, bool) {
	if stateDir == "" {
		return persistedState{}, false
	}
	raw, err := arfs.ReadFile(stateFilePath(stateDir), 2<<20)
	if err != nil {
		return persistedState{}, false
	}
	var state persistedState
	if json.Unmarshal(raw, &state) != nil {
		return persistedState{}, false
	}
	return state, true
}

func savePersistedState(stateDir string, state persistedState) error {
	if stateDir == "" {
		return nil
	}
	state.Schema = stateFileSchema
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return arfs.WriteFile(stateFilePath(stateDir), encoded, false)
}
