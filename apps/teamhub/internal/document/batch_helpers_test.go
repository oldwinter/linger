package document

import (
	"slices"
	"strings"
	"testing"
)

func TestSortedUniqueNonEmpty(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{name: "nil", in: nil, want: nil},
		{name: "empty", in: []string{}, want: nil},
		{name: "only empty strings", in: []string{"", ""}, want: []string{}},
		{
			name: "sorts deduplicates and drops empty without mutating input",
			in:   []string{"doc_c", "", "doc_a", "doc_b", "doc_a", "", "doc_c"},
			want: []string{"doc_a", "doc_b", "doc_c"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			orig := slices.Clone(tc.in)
			got := sortedUniqueNonEmpty(tc.in)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("sortedUniqueNonEmpty(%v) = %v, want %v", tc.in, got, tc.want)
			}
			if !slices.Equal(tc.in, orig) {
				t.Fatalf("sortedUniqueNonEmpty mutated input: got %v, want %v", tc.in, orig)
			}
		})
	}
}

func TestListedDocumentIDsPreservesOrder(t *testing.T) {
	listed := []listedDocument{
		{ID: "doc_3"},
		{ID: "doc_1"},
		{ID: "doc_2"},
	}
	got := listedDocumentIDs(listed)
	want := []string{"doc_3", "doc_1", "doc_2"}
	if !slices.Equal(got, want) {
		t.Fatalf("listedDocumentIDs = %v, want %v", got, want)
	}
	if empty := listedDocumentIDs(nil); len(empty) != 0 {
		t.Fatalf("listedDocumentIDs(nil) = %v, want empty", empty)
	}
}

func TestEffectiveDocumentsSQLUsesUnnestWithOrdinality(t *testing.T) {
	if !strings.Contains(effectiveDocumentsSQL, "unnest($2::text[]) WITH ORDINALITY") {
		t.Fatalf("effectiveDocumentsSQL missing unnest WITH ORDINALITY")
	}
	if !strings.Contains(effectiveDocumentsSQL, "ORDER BY requested.ord") {
		t.Fatalf("effectiveDocumentsSQL missing ORDER BY requested.ord")
	}
}
