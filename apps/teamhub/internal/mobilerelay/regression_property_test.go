package mobilerelay

import (
	"context"
	"maps"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Older builds upgraded the plaintext mainland row and could absorb a
// matching custom node. Classification must now rely on provenance alone.
func TestPropertyRetiredRelayRowsAreInertAndCustomRowsSurvive(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		ctx := context.Background()
		legacy := rapid.SampledFrom([]string{"ws://120.26.232.218:7787", "wss://120.26.232.218:7787", "wss://relay.heylinger.com"}).Draw(rt, "legacy")
		custom := store.MobileRelayNode{ID: "relay_custom", Kind: KindCustom, Url: legacy, Label: "My choice", Enabled: rapid.Bool().Draw(rt, "enabled"), PublicOnly: rapid.Bool().Draw(rt, "public_only")}
		f := newFakePrepareStore(custom)
		for id, url := range map[string]string{"relay_official_global": "wss://relay.heylinger.com", "relay_official_mainland": rapid.SampledFrom([]string{"ws://120.26.232.218:7787", "wss://120.26.232.218:7787"}).Draw(rt, "version")} {
			if url != legacy {
				f.rows[id] = store.MobileRelayNode{ID: id, Kind: KindOfficial, Url: url, Enabled: rapid.Bool().Draw(rt, id)}
			}
		}
		before := maps.Clone(f.rows)
		svc := newTestPrepareService(f)
		for _, seed := range []string{"", custom.Url, ""} {
			if err := svc.Prepare(ctx, seed); err != nil {
				rt.Fatal(err)
			}
			got, err := svc.List(ctx)
			if err != nil || len(got) != 1 || got[0].URL != legacy || got[0].ID != custom.ID || got[0].Enabled != custom.Enabled || got[0].PublicOnly != custom.PublicOnly || got[0].Label != custom.Label || !maps.Equal(before, f.rows) {
				rt.Fatalf("seed=%q visible=%+v rows=%+v err=%v", seed, got, f.rows, err)
			}
		}
	})
}
