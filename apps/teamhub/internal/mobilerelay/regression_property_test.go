package mobilerelay

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Regression commits: d696855a7
func TestPropertyMobileRelayLegacyMainlandUpgradeAndTrustAnchors(t *testing.T) {
	// Not parallel because Part C temporarily hydrates compiled-in trust anchors on package var Officials.

	// Part A & B: upgradeLegacyOfficialURL and Service.Prepare invariants.
	rapid.Check(t, func(rt *rapid.T) {
		// 1. upgradeLegacyOfficialURL maps every official LegacyURL to its official URL,
		// leaves unrelated URLs unchanged, and is idempotent.
		for _, official := range Officials {
			for _, legacy := range official.LegacyURLs {
				if got := upgradeLegacyOfficialURL(legacy); got != official.URL {
					rt.Fatalf("upgradeLegacyOfficialURL(%q) = %q, want %q", legacy, got, official.URL)
				}
				if again := upgradeLegacyOfficialURL(official.URL); again != official.URL {
					rt.Fatalf("upgradeLegacyOfficialURL not idempotent on %q: got %q", official.URL, again)
				}
			}
		}
		unrelated := fmt.Sprintf("%s://relay-%s.example.com:%d",
			rapid.SampledFrom([]string{"ws", "wss"}).Draw(rt, "unrel_scheme"),
			rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(rt, "unrel_host"),
			rapid.IntRange(1000, 9999).Draw(rt, "unrel_port"),
		)
		if got := upgradeLegacyOfficialURL(unrelated); got != unrelated {
			rt.Fatalf("upgradeLegacyOfficialURL(%q) = %q, want unchanged", unrelated, got)
		}
		if again := upgradeLegacyOfficialURL(upgradeLegacyOfficialURL(unrelated)); again != unrelated {
			rt.Fatalf("upgradeLegacyOfficialURL not idempotent on %q", unrelated)
		}

		// 2. Service.Prepare across arbitrary initial tables of official/custom rows and environmentURL.
		usedURLs := map[string]struct{}{}
		initialRows := make([]store.MobileRelayNode, 0, 8)
		initialOfficialEnabled := map[string]bool{}
		initialOfficialPresent := map[string]bool{}
		pos := int32(1)

		for _, official := range Officials {
			if rapid.Bool().Draw(rt, "has_"+official.ID) {
				urlChoices := append([]string{official.URL}, official.LegacyURLs...)
				rowURL := rapid.SampledFrom(urlChoices).Draw(rt, "url_"+official.ID)
				enabled := rapid.Bool().Draw(rt, "en_"+official.ID)
				initialRows = append(initialRows, store.MobileRelayNode{
					ID:       official.ID,
					Url:      rowURL,
					Label:    official.Label,
					Kind:     KindOfficial,
					Enabled:  enabled,
					Position: pos,
				})
				pos++
				usedURLs[rowURL] = struct{}{}
				initialOfficialPresent[official.ID] = true
				initialOfficialEnabled[official.ID] = enabled
			}
		}

		// Collect candidate URLs for custom rows (current official, legacy official, and unrelated custom URLs).
		candidateCustomURLs := make([]string, 0, 8)
		for _, official := range Officials {
			candidateCustomURLs = append(candidateCustomURLs, official.URL)
			candidateCustomURLs = append(candidateCustomURLs, official.LegacyURLs...)
		}
		for i := range 3 {
			candidateCustomURLs = append(candidateCustomURLs, fmt.Sprintf("wss://custom-%d.example.com:7787", i))
		}

		displacedDisabled := map[string]bool{}
		unrelatedCustom := map[string]store.MobileRelayNode{}

		nCustom := rapid.IntRange(0, 5).Draw(rt, "n_custom")
		for i := range nCustom {
			rawURL := rapid.SampledFrom(candidateCustomURLs).Draw(rt, fmt.Sprintf("custom_url_%d", i))
			if _, dup := usedURLs[rawURL]; dup {
				continue
			}
			usedURLs[rawURL] = struct{}{}
			enabled := rapid.Bool().Draw(rt, fmt.Sprintf("custom_en_%d", i))
			row := store.MobileRelayNode{
				ID:       fmt.Sprintf("relay_custom_%d", i),
				Url:      rawURL,
				Label:    fmt.Sprintf("Custom %d", i),
				Kind:     KindCustom,
				Enabled:  enabled,
				Position: pos,
			}
			pos++
			initialRows = append(initialRows, row)

			matchedOfficial := ""
			for _, official := range Officials {
				if rawURL == official.URL || slices.Contains(official.LegacyURLs, rawURL) {
					matchedOfficial = official.ID
					break
				}
			}
			if matchedOfficial != "" {
				if !enabled {
					displacedDisabled[matchedOfficial] = true
				}
			} else {
				unrelatedCustom[row.ID] = row
			}
		}

		envURL := rapid.SampledFrom([]string{
			"",
			LegacyMainlandRelayURL,
			"wss://120.26.232.218:7787",
			"wss://relay.heylinger.com",
			"wss://env-extra.example.com:7787",
			"https://not-a-ws-origin.example.com",
		}).Draw(rt, "env_url")

		fake := newFakePrepareStore(initialRows...)
		svc := newTestPrepareService(fake)
		err := svc.Prepare(context.Background(), envURL)

		wantEnvErr := envURL != "" && func() bool {
			_, normErr := NormalizeURL(envURL)
			return normErr != nil
		}()
		if wantEnvErr {
			if err == nil {
				rt.Fatalf("Prepare(%q) succeeded, want error", envURL)
			}
		} else if err != nil {
			rt.Fatalf("Prepare(%q) unexpected error: %v", envURL, err)
		}

		// Official invariants MUST hold even if envURL was invalid (official tx commits first).
		seenURLs := map[string]string{}
		for id, row := range fake.rows {
			if prevID, dup := seenURLs[row.Url]; dup {
				rt.Fatalf("duplicate URL %q in rows %s and %s", row.Url, prevID, id)
			}
			seenURLs[row.Url] = id
			for _, official := range Officials {
				if slices.Contains(official.LegacyURLs, row.Url) {
					rt.Fatalf("legacy URL %q survived Prepare in row %+v", row.Url, row)
				}
				if row.Kind == KindCustom && row.Url == official.URL {
					rt.Fatalf("custom row %+v duplicates official URL %q", row, official.URL)
				}
			}
		}
		for _, official := range Officials {
			row, ok := fake.rows[official.ID]
			if !ok {
				rt.Fatalf("official %q missing after Prepare", official.ID)
			}
			if row.Kind != KindOfficial || row.Url != official.URL || !strings.HasPrefix(row.Url, "wss://") {
				rt.Fatalf("official row %+v does not match %+v", row, official)
			}
			var wantEnabled bool
			if initialOfficialPresent[official.ID] {
				wantEnabled = initialOfficialEnabled[official.ID]
			} else {
				// Newly seeded official rows default to disabled unless
				// explicitly opted in; displaced disabled legacy rows stay off.
				wantEnabled = false
				_ = displacedDisabled[official.ID]
			}
			if row.Enabled != wantEnabled {
				rt.Fatalf("official %q enabled=%v want %v (hadOfficial=%v displacedDisabled=%v)",
					official.ID, row.Enabled, wantEnabled, initialOfficialPresent[official.ID], displacedDisabled[official.ID])
			}
		}
		for id, orig := range unrelatedCustom {
			got, ok := fake.rows[id]
			if !ok || got.Url != orig.Url || got.Enabled != orig.Enabled {
				rt.Fatalf("unrelated custom row %s altered: got=%+v ok=%v want=%+v", id, got, ok, orig)
			}
		}

		// Second Prepare with valid/empty envURL must be idempotent.
		if !wantEnvErr {
			beforeSnapshot := make(map[string]store.MobileRelayNode, len(fake.rows))
			for k, v := range fake.rows {
				beforeSnapshot[k] = v
			}
			if err := svc.Prepare(context.Background(), envURL); err != nil {
				rt.Fatalf("second Prepare(%q) failed: %v", envURL, err)
			}
			if len(fake.rows) != len(beforeSnapshot) {
				rt.Fatalf("second Prepare changed row count: %d -> %d", len(beforeSnapshot), len(fake.rows))
			}
			for k, wantRow := range beforeSnapshot {
				if gotRow := fake.rows[k]; gotRow != wantRow {
					rt.Fatalf("second Prepare mutated row %s: %+v -> %+v", k, wantRow, gotRow)
				}
			}
		}
	})

	// Part C: fromRow attaches defensively cloned SPKIPins and StaticPublicKey exclusively to official rows.
	origOfficials := slices.Clone(Officials)
	defer func() { Officials = origOfficials }()

	rapid.Check(t, func(rt *rapid.T) {
		pinCount := rapid.IntRange(1, 3).Draw(rt, "pin_count")
		pins := make([]string, pinCount)
		for i := range pinCount {
			pins[i] = rapid.StringMatching(`[A-Za-z0-9_-]{43}`).Draw(rt, fmt.Sprintf("pin_%d", i))
		}
		staticPub := rapid.StringMatching(`[A-Za-z0-9_-]{43}`).Draw(rt, "static_pub")

		Officials = []Official{
			{
				ID:              "relay_official_mainland",
				URL:             "wss://120.26.232.218:7787",
				Label:           "Linger Mainland China",
				LegacyURLs:      []string{LegacyMainlandRelayURL},
				SPKIPins:        append([]string(nil), pins...),
				StaticPublicKey: staticPub,
			},
		}

		kind := rapid.SampledFrom([]string{KindOfficial, KindCustom}).Draw(rt, "row_kind")
		id := rapid.SampledFrom([]string{"relay_official_mainland", "relay_custom_other"}).Draw(rt, "row_id")
		node := fromRow(store.MobileRelayNode{
			ID:      id,
			Url:     "wss://120.26.232.218:7787",
			Label:   "Node",
			Kind:    kind,
			Enabled: rapid.Bool().Draw(rt, "row_enabled"),
		})

		if kind == KindOfficial && id == "relay_official_mainland" {
			if !slices.Equal(node.SPKIPins, pins) || node.StaticPublicKey != staticPub {
				rt.Fatalf("official fromRow anchors mismatch: got (%v, %q), want (%v, %q)", node.SPKIPins, node.StaticPublicKey, pins, staticPub)
			}
			node.SPKIPins[0] = "mutated_caller_pin"
			if Officials[0].SPKIPins[0] != pins[0] {
				rt.Fatal("fromRow did not defensively clone SPKIPins")
			}
		} else {
			if len(node.SPKIPins) != 0 || node.StaticPublicKey != "" {
				rt.Fatalf("non-official/unmatched row (kind=%q id=%q) leaked trust anchors: (%v, %q)", kind, id, node.SPKIPins, node.StaticPublicKey)
			}
		}
	})
}
