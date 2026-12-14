package workitem

import (
	"encoding/json"
	"strings"
	"unicode/utf8"
)

const (
	maxDeliverablesCount        = 30
	maxDeliverableLabelRunes    = 200
	maxDeliverableRefRunes      = 2048
	maxDeliverableSummaryRunes  = 500
	defaultDeliverablesJSONText = "[]"
)

// Deliverable describes a structured output produced by or attached to a Work Item.
type Deliverable struct {
	Kind    string `json:"kind"`
	Label   string `json:"label"`
	Ref     string `json:"ref,omitempty"`
	Summary string `json:"summary,omitempty"`
}

// NormalizeDeliverables validates and trims structured deliverables attached to a Work Item.
func NormalizeDeliverables(raw []Deliverable) ([]Deliverable, error) {
	if len(raw) == 0 {
		return []Deliverable{}, nil
	}
	if len(raw) > maxDeliverablesCount {
		return nil, ErrInvalid
	}
	normalized := make([]Deliverable, 0, len(raw))
	for _, item := range raw {
		kind := strings.TrimSpace(item.Kind)
		if !validDeliverableKind(kind) {
			return nil, ErrInvalid
		}
		label := strings.TrimSpace(item.Label)
		if label == "" || containsInvalidText(label) || utf8.RuneCountInString(label) > maxDeliverableLabelRunes {
			return nil, ErrInvalid
		}
		ref := strings.TrimSpace(item.Ref)
		if containsInvalidText(ref) || utf8.RuneCountInString(ref) > maxDeliverableRefRunes {
			return nil, ErrInvalid
		}
		summary := strings.TrimSpace(item.Summary)
		if containsInvalidText(summary) || utf8.RuneCountInString(summary) > maxDeliverableSummaryRunes {
			return nil, ErrInvalid
		}
		normalized = append(normalized, Deliverable{
			Kind:    kind,
			Label:   label,
			Ref:     ref,
			Summary: summary,
		})
	}
	return normalized, nil
}

// EncodeDeliverables serializes normalized deliverables for JSONB persistence.
func EncodeDeliverables(items []Deliverable) ([]byte, error) {
	normalized, err := NormalizeDeliverables(items)
	if err != nil {
		return nil, err
	}
	if len(normalized) == 0 {
		return []byte(defaultDeliverablesJSONText), nil
	}
	return json.Marshal(normalized)
}

// DecodeDeliverables parses persisted JSONB deliverables into a non-nil slice.
func DecodeDeliverables(raw []byte) []Deliverable {
	if len(raw) == 0 {
		return []Deliverable{}
	}
	var items []Deliverable
	if err := json.Unmarshal(raw, &items); err != nil || items == nil {
		return []Deliverable{}
	}
	return items
}

func resolveUpdatedDeliverablesJSON(existing []byte, updated *[]Deliverable) ([]byte, error) {
	if updated != nil {
		return EncodeDeliverables(*updated)
	}
	if len(existing) == 0 {
		return []byte(defaultDeliverablesJSONText), nil
	}
	return existing, nil
}

func validDeliverableKind(kind string) bool {
	switch kind {
	case "pr", "commit", "document", "report", "url", "artifact", "file", "other":
		return true
	default:
		return false
	}
}
