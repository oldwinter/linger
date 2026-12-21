package main

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakePiSpecLookup struct {
	specs map[string]localmodels.DirectPiModelSpec
}

func (f fakePiSpecLookup) PiSpecForModel(piModel string) (localmodels.DirectPiModelSpec, bool) {
	spec, ok := f.specs[strings.ToLower(localmodels.NormalizeLocalPiModel(piModel))]
	return spec, ok
}

func TestBuildGatewayModelInfoSharedOMLXBaseURLIsolation(t *testing.T) {
	const sharedURL = "http://127.0.0.1:8000/v1"
	lookup := fakePiSpecLookup{
		specs: map[string]localmodels.DirectPiModelSpec{
			"localmodels-omlx/alpha-hidden": {
				PiModel: "localmodels-omlx/alpha-hidden",
				Model:   "alpha-served",
				BaseURL: sharedURL,
			},
			"localmodels-omlx/beta-exposed": {
				PiModel: "localmodels-omlx/beta-exposed",
				Model:   "beta-served",
				BaseURL: sharedURL,
			},
		},
	}

	alpha := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-alpha",
		Name:     "Alpha",
		PiModel:  "localmodels-omlx/alpha-hidden",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)
	beta := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-beta",
		Name:     "Beta",
		PiModel:  "localmodels-omlx/beta-exposed",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)

	if alpha.ServedModel != "alpha-served" || beta.ServedModel != "beta-served" {
		t.Fatalf("expected distinct ServedModels on shared BaseURL, got alpha=%q beta=%q", alpha.ServedModel, beta.ServedModel)
	}

	// A third row sharing the exact same BaseURL without a matching PiSpec MUST
	// fail closed (empty BaseURL & ServedModel) rather than borrowing alpha's spec!
	orphan := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-orphan",
		Name:     "Orphan",
		PiModel:  "localmodels-omlx/gamma-missing",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)
	if orphan.BaseURL != "" || orphan.ServedModel != "" {
		t.Fatalf("expected fail-closed empty BaseURL/ServedModel when PiSpec missing, got BaseURL=%q ServedModel=%q", orphan.BaseURL, orphan.ServedModel)
	}
}
