package agentpackage

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// snapshotSkillMetadata keeps the manifest independent of editable Skills.
// Read only the metadata from the encoded snapshot so typed containers in
// BindingConfig and raw JSON fields never share storage with the caller.
func snapshotSkillMetadata(manifest *Manifest, encoded []byte) error {
	if len(manifest.Agent.SkillsMeta) == 0 {
		return nil
	}
	var snapshot struct {
		Agent struct {
			SkillsMeta []ManifestSkillMeta `json:"skills_meta"`
		} `json:"agent"`
	}
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	if err := decoder.Decode(&snapshot); err != nil {
		return fmt.Errorf("snapshot skill metadata: %w", err)
	}
	manifest.Agent.SkillsMeta = snapshot.Agent.SkillsMeta
	return nil
}
