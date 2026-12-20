package agentregistry

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
)

func TestLocalSkillRequiresScriptConfirmation(t *testing.T) {
	plainPkg := skill.Package{
		Files: []skill.PackageFile{
			{Path: "SKILL.md"},
			{Path: "references/notes.md"},
		},
	}
	if localSkillRequiresScriptConfirmation(plainPkg, nil) {
		t.Fatal("plain Skill without scripts should not require script confirmation")
	}
	if !localSkillRequiresScriptConfirmation(plainPkg, []string{"contains_scripts"}) {
		t.Fatal("contains_scripts risk flag must require script confirmation")
	}
	if !localSkillRequiresScriptConfirmation(plainPkg, []string{"contains_executables"}) {
		t.Fatal("contains_executables risk flag must require script confirmation")
	}
	scriptPkg := skill.Package{
		Files: []skill.PackageFile{
			{Path: "SKILL.md"},
			{Path: "scripts/run.sh"},
		},
	}
	if !localSkillRequiresScriptConfirmation(scriptPkg, nil) {
		t.Fatal("Skill package containing scripts/ file must require script confirmation even without risk flags")
	}
}
