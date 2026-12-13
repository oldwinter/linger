package localtools

import (
	"context"
	"strings"
	"testing"
)

func TestSetComputerAutomationEnabledGatesCuaAndInvalidatesCatalog(t *testing.T) {
	m := &Manager{
		cached: &toolCatalog{
			computer: []tool{{Name: "list_windows"}},
		},
	}
	op := &operation{manager: m}

	m.SetComputerAutomationEnabled(false)
	if !m.computerAutomationDisabled.Load() {
		t.Fatal("expected computerAutomationDisabled=true after disable")
	}
	if m.cached != nil {
		t.Fatal("expected cached toolCatalog to be invalidated on disable")
	}
	if _, err := op.ensureCua(context.Background()); err == nil || !strings.Contains(err.Error(), "disabled") {
		t.Fatalf("expected disabled error from ensureCua, got %v", err)
	}

	m.SetComputerAutomationEnabled(true)
	if m.computerAutomationDisabled.Load() {
		t.Fatal("expected computerAutomationDisabled=false after re-enable")
	}
}
