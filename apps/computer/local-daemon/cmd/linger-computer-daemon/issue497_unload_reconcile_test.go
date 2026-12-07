package main

import (
	"context"
	"path/filepath"
	"testing"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestReconcilePiProviderAfterUnloadClearsManagedDirAndLocalDefault(t *testing.T) {
	stateDir := t.TempDir()
	managedDir := localmodels.ManagedPiDir(stateDir)
	personalDir := filepath.Join(t.TempDir(), ".pi", "agent")

	catalog := lingercontext.NewProviderCatalog(map[string]lingercontext.ProviderInstallation{
		"pi": {
			Type:         "pi",
			ModelGateway: true,
			DefaultModel: "localmodels-lib-inkling/inkling",
			Environment: map[string]string{
				"PI_CODING_AGENT_DIR": managedDir,
			},
			Models: []provider.RuntimeModel{
				{ID: "magpie/cursor/grok-4.7@500k", Label: "Grok 4.7", IsDefault: true, Link: "api"},
				{ID: "localmodels-lib-inkling/inkling", Label: "Inkling", Link: "api"},
			},
		},
	})

	reconcilePiProviderAfterUnload(catalog, map[string]string{
		"PI_CODING_AGENT_DIR": personalDir,
	}, stateDir, "inkling")

	got, ok, err := catalog.Lookup(context.Background(), "pi")
	if err != nil || !ok {
		t.Fatalf("catalog.Lookup(pi) ok=%v err=%v", ok, err)
	}
	if got.ModelGateway {
		t.Fatal("ModelGateway remained true after local model unload")
	}
	if dir := got.Environment["PI_CODING_AGENT_DIR"]; dir != personalDir {
		t.Fatalf("PI_CODING_AGENT_DIR = %q, want %q", dir, personalDir)
	}
	if got.DefaultModel != "magpie/cursor/grok-4.7@500k" {
		t.Fatalf("DefaultModel = %q, want magpie/cursor/grok-4.7@500k", got.DefaultModel)
	}

	// Also verify nil/empty nextPiDir deletes stale managed PI_CODING_AGENT_DIR completely.
	catalog.Update("pi", func(install *lingercontext.ProviderInstallation) {
		install.Environment["PI_CODING_AGENT_DIR"] = managedDir
		install.ModelGateway = true
		install.DefaultModel = "localmodels-lib-inkling/inkling"
	})
	reconcilePiProviderAfterUnload(catalog, map[string]string{}, stateDir, "inkling")
	got, ok, err = catalog.Lookup(context.Background(), "pi")
	if err != nil || !ok {
		t.Fatalf("catalog.Lookup(pi) second check ok=%v err=%v", ok, err)
	}
	if _, exists := got.Environment["PI_CODING_AGENT_DIR"]; exists {
		t.Fatalf("expected stale managed PI_CODING_AGENT_DIR to be removed, got %q", got.Environment["PI_CODING_AGENT_DIR"])
	}
}
