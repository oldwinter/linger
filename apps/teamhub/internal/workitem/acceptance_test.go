package workitem

import (
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestAcceptanceLifecycle(t *testing.T) {
	review := Acceptance{}
	if review.ready() {
		t.Fatal("empty checklist was ready")
	}
	add := func(text string) error { return review.changeRow(AcceptanceChange{Action: "add", Text: text}) }
	for _, invalid := range []string{"    ", "invalid\x00", strings.Repeat("x", 201)} {
		if !errors.Is(add(invalid), ErrInvalid) {
			t.Fatalf("accepted invalid criterion %q", invalid)
		}
	}
	if add("  Summary  ") != nil || !errors.Is(add("Summary"), ErrConflict) || add("Tests") != nil {
		t.Fatal("criterion normalization failed")
	}
	row := review.Rows[0]
	if !errors.Is(review.changeRow(AcceptanceChange{Action: "remove", RowID: row.ID}), ErrConflict) {
		t.Fatal("unconfirmed removal")
	}
	if review.changeRow(AcceptanceChange{Action: "remove", RowID: row.ID, Confirmed: true}) != nil {
		t.Fatal("confirmed removal failed")
	}
	row = review.Rows[0]
	if !errors.Is(review.changeRow(AcceptanceChange{Action: "remove", RowID: row.ID, Confirmed: true}), ErrConflict) {
		t.Fatal("last removal bypassed completion guard")
	}
	if !errors.Is(review.changeRow(AcceptanceChange{Action: "missing", RowID: row.ID, Text: "  "}), ErrInvalid) {
		t.Fatal("missing reason was accepted")
	}
	review.Evidence = []acceptanceEvidence{{Key: "evidence-1"}, {Key: "evidence-2"}}
	bind := func(key string) error {
		return review.changeRow(AcceptanceChange{Action: "bind", RowID: row.ID, EvidenceKey: key})
	}
	pass := func() error {
		return review.changeRow(AcceptanceChange{Action: "pass", RowID: row.ID, Confirmed: true})
	}
	if bind("evidence-1") != nil || pass() != nil || !review.ready() {
		t.Fatal("valid review not ready")
	}
	if bind("evidence-2") != nil || review.ready() || pass() != nil {
		t.Fatal("new evidence must be reviewed again")
	}
	if review.changeRow(AcceptanceChange{Action: "edit", RowID: row.ID, Text: "Release checks"}) != nil || review.ready() || review.Rows[0].EvidenceKey != "" {
		t.Fatal("editing must start a fresh review")
	}
	if review.History[6].Row.Status != "passed" || review.History[6].Row.Label != "Tests" {
		t.Fatal("editing rewrote past decisions")
	}
}

func TestAcceptanceDeliverableRevision(t *testing.T) {
	review := Acceptance{}
	item := store.WorkItem{ID: "item", DeliverablesJson: []byte(`[{"kind":"file","label":"Empty"},{"kind":"report","label":"Tests","summary":"Old"}]`)}
	review.addOutputs(item)
	if len(review.Evidence) != 1 || review.Evidence[0].Kind != "check" {
		t.Fatalf("invalid sources %+v", review.Evidence)
	}
	review.Rows = []acceptanceRow{{Status: "passed", EvidenceKey: review.Evidence[0].Key}}
	review.Evidence = nil
	item.DeliverablesJson = []byte(`[{"kind":"report","label":"Tests","summary":"New"}]`)
	review.addOutputs(item)
	if review.ready() {
		t.Fatal("replaced report still counted as passed")
	}
}
