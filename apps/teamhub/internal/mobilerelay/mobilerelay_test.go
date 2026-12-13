package mobilerelay

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeURLKeepsOnlyAWebSocketOrigin(t *testing.T) {
	for raw, want := range map[string]string{
		"ws://120.26.232.218:7787":   "ws://120.26.232.218:7787",
		"wss://120.26.232.218:7787":  "wss://120.26.232.218:7787",
		" wss://Relay.Example.com/ ": "wss://relay.example.com",
	} {
		got, err := NormalizeURL(raw)
		if err != nil || got != want {
			t.Fatalf("NormalizeURL(%q) = %q, %v; want %q", raw, got, err, want)
		}
	}
	for _, raw := range []string{
		"https://relay.example.com", "ws://", "ws://user:pass@relay.example.com",
		"wss://relay.example.com/v1/host", "wss://relay.example.com?x=1", "relay.example.com",
	} {
		if _, err := NormalizeURL(raw); err == nil {
			t.Fatalf("NormalizeURL(%q) accepted a URL that is not a bare origin", raw)
		}
	}
}

func TestLabelForFallsBackToTheHost(t *testing.T) {
	if got := labelFor("  ", "ws://203.0.113.7:7787"); got != "203.0.113.7:7787" {
		t.Fatalf("labelFor = %q", got)
	}
	if got := labelFor("Office", "ws://203.0.113.7:7787"); got != "Office" {
		t.Fatalf("labelFor = %q", got)
	}
}

func TestCheckPublicRefusesPrivateAddresses(t *testing.T) {
	for raw, want := range map[string]error{
		"ws://127.0.0.1:7787":           ErrPrivate,
		"ws://10.0.0.8:7787":            ErrPrivate,
		"ws://192.168.1.20":             ErrPrivate,
		"ws://169.254.169.254":          ErrPrivate,
		"ws://[::1]:7787":               ErrPrivate,
		"ws://100.64.0.1:7787":          ErrPrivate,
		"ws://100.100.100.200:7787":     ErrPrivate,
		"ws://[::ffff:100.101.2.3]":     ErrPrivate,
		"ws://[fd00:ec2::254%25en0]:80": ErrPrivate,
		"ws://[fe80::1%25en0]:7787":     ErrPrivate,
		"ws://2852039166:80":            ErrPrivate,
		"ws://0xa9fea9fe:80":            ErrPrivate,
		"ws://0177.0.0.1:7787":          ErrPrivate,
		"ws://0.1.2.3:7787":             ErrPrivate,
		"ws://[64:ff9b::7f00:1]:7787":   ErrPrivate,
		"ws://[64:ff9b:1::1]:7787":      ErrPrivate,
		"ws://[2002:7f00:1::]:7787":     ErrPrivate,
		"ws://[2001::1]:7787":           ErrPrivate,
		"ws://198.18.0.1:7787":          ErrPrivate,
		"ws://240.0.0.1:7787":           ErrPrivate,
		"ws://255.255.255.255:7787":     ErrPrivate,
		"ws://[100::1]:7787":            ErrPrivate,
		"ws://[fec0::1]:7787":           ErrPrivate,
		"ws://[2001:db8::1]:7787":       ErrPrivate,
		"ws://metadata.google.internal": ErrPrivate,
		"ws://localhost:7787":           ErrPrivate,
		"ws://120.26.232.218:7787":      nil,
		"wss://120.26.232.218:7787":     nil,
		"wss://[2606:4700:4700::1111]":  nil,
	} {
		if err := CheckPublic(context.Background(), raw); !errors.Is(err, want) {
			t.Errorf("CheckPublic(%q) = %v, want %v", raw, err, want)
		}
	}
}

func TestOfficialsUseWSSOnly(t *testing.T) {
	if len(Officials) == 0 {
		t.Fatal("Officials must not be empty")
	}
	seenIDs := map[string]struct{}{}
	seenURLs := map[string]struct{}{}
	foundMainland := false
	for _, official := range Officials {
		if !strings.HasPrefix(official.URL, "wss://") {
			t.Errorf("official node %s uses non-TLS URL %q; all official nodes must use wss://", official.ID, official.URL)
		}
		if _, err := NormalizeURL(official.URL); err != nil {
			t.Errorf("official node %s has invalid URL %q: %v", official.ID, official.URL, err)
		}
		if _, dup := seenIDs[official.ID]; dup {
			t.Errorf("duplicate official node ID %q", official.ID)
		}
		seenIDs[official.ID] = struct{}{}
		if _, dup := seenURLs[official.URL]; dup {
			t.Errorf("duplicate official node URL %q", official.URL)
		}
		seenURLs[official.URL] = struct{}{}
		if official.ID == "relay_official_mainland" {
			foundMainland = true
			if official.URL != "wss://120.26.232.218:7787" {
				t.Errorf("relay_official_mainland URL = %q, want wss://120.26.232.218:7787", official.URL)
			}
			if !slices.Contains(official.LegacyURLs, LegacyMainlandRelayURL) {
				t.Errorf("relay_official_mainland LegacyURLs = %v, want %q", official.LegacyURLs, LegacyMainlandRelayURL)
			}
		}
	}
	if !foundMainland {
		t.Fatal("relay_official_mainland missing from Officials")
	}
}

type fakePrepareStore struct {
	rows map[string]store.MobileRelayNode
}

func newFakePrepareStore(initial ...store.MobileRelayNode) *fakePrepareStore {
	s := &fakePrepareStore{rows: map[string]store.MobileRelayNode{}}
	for _, r := range initial {
		s.rows[r.ID] = r
	}
	return s
}

func (f *fakePrepareStore) ListMobileRelayNodes(context.Context) ([]store.MobileRelayNode, error) {
	out := make([]store.MobileRelayNode, 0, len(f.rows))
	for _, row := range f.rows {
		out = append(out, row)
	}
	slices.SortFunc(out, func(a, b store.MobileRelayNode) int {
		if a.Position != b.Position {
			return int(a.Position - b.Position)
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out, nil
}

func (f *fakePrepareStore) DeleteCustomMobileRelayNodeByURL(_ context.Context, rawURL string) error {
	for id, row := range f.rows {
		if row.Url == rawURL && row.Kind == KindCustom {
			delete(f.rows, id)
		}
	}
	return nil
}

func (f *fakePrepareStore) EnsureOfficialMobileRelayNode(_ context.Context, arg store.EnsureOfficialMobileRelayNodeParams) error {
	for id, row := range f.rows {
		if row.Url == arg.Url && id != arg.ID {
			return errors.New("unique constraint violation on mobile_relay_nodes.url")
		}
	}
	if existing, ok := f.rows[arg.ID]; ok {
		existing.Url = arg.Url
		existing.Label = arg.Label
		existing.Position = arg.Position
		f.rows[arg.ID] = existing
		return nil
	}
	f.rows[arg.ID] = store.MobileRelayNode{
		ID:       arg.ID,
		Url:      arg.Url,
		Label:    arg.Label,
		Kind:     KindOfficial,
		Enabled:  false,
		Position: arg.Position,
	}
	return nil
}

func (f *fakePrepareStore) SetMobileRelayNodeEnabled(_ context.Context, arg store.SetMobileRelayNodeEnabledParams) (store.MobileRelayNode, error) {
	row, ok := f.rows[arg.ID]
	if !ok {
		return store.MobileRelayNode{}, pgx.ErrNoRows
	}
	row.Enabled = arg.Enabled
	f.rows[arg.ID] = row
	return row, nil
}

func (f *fakePrepareStore) CreateMobileRelayNode(_ context.Context, arg store.CreateMobileRelayNodeParams) (store.MobileRelayNode, error) {
	maxPos := int32(0)
	for _, row := range f.rows {
		if row.Url == arg.Url {
			return store.MobileRelayNode{}, pgx.ErrNoRows
		}
		if row.Position > maxPos {
			maxPos = row.Position
		}
	}
	row := store.MobileRelayNode{
		ID:         arg.ID,
		Url:        arg.Url,
		Label:      arg.Label,
		Kind:       KindCustom,
		Enabled:    true,
		Position:   maxPos + 1,
		PublicOnly: arg.PublicOnly,
	}
	f.rows[arg.ID] = row
	return row, nil
}

func newTestPrepareService(fake *fakePrepareStore) *Service {
	return &Service{
		direct: fake,
		runTx: func(_ context.Context, fn func(prepareQueries) error) error {
			return fn(fake)
		},
	}
}

func TestServicePrepareUpgradesLegacyMainlandPreservingEnabled(t *testing.T) {
	t.Run("upgrades enabled legacy mainland row in place", func(t *testing.T) {
		fake := newFakePrepareStore(
			store.MobileRelayNode{ID: "relay_official_global", Url: "wss://relay.heylinger.com", Label: "Linger Global", Kind: KindOfficial, Enabled: true, Position: 1},
			store.MobileRelayNode{ID: "relay_official_mainland", Url: LegacyMainlandRelayURL, Label: "Linger Mainland China", Kind: KindOfficial, Enabled: true, Position: 2},
		)
		svc := newTestPrepareService(fake)
		if err := svc.Prepare(context.Background(), ""); err != nil {
			t.Fatalf("Prepare: %v", err)
		}
		got := fake.rows["relay_official_mainland"]
		if got.Url != "wss://120.26.232.218:7787" || !got.Enabled {
			t.Fatalf("mainland row after upgrade = %+v, want wss://120.26.232.218:7787 enabled=true", got)
		}
		// Idempotent on second Prepare.
		if err := svc.Prepare(context.Background(), ""); err != nil {
			t.Fatalf("second Prepare: %v", err)
		}
		got = fake.rows["relay_official_mainland"]
		if got.Url != "wss://120.26.232.218:7787" || !got.Enabled {
			t.Fatalf("mainland row after second Prepare = %+v", got)
		}
	})

	t.Run("preserves user disabled preference when upgrading legacy mainland row", func(t *testing.T) {
		fake := newFakePrepareStore(
			store.MobileRelayNode{ID: "relay_official_global", Url: "wss://relay.heylinger.com", Label: "Linger Global", Kind: KindOfficial, Enabled: true, Position: 1},
			store.MobileRelayNode{ID: "relay_official_mainland", Url: LegacyMainlandRelayURL, Label: "Linger Mainland China", Kind: KindOfficial, Enabled: false, Position: 2},
		)
		svc := newTestPrepareService(fake)
		if err := svc.Prepare(context.Background(), ""); err != nil {
			t.Fatalf("Prepare: %v", err)
		}
		got := fake.rows["relay_official_mainland"]
		if got.Url != "wss://120.26.232.218:7787" || got.Enabled {
			t.Fatalf("mainland row after upgrade = %+v, want wss://120.26.232.218:7787 enabled=false", got)
		}
	})

	t.Run("displaces conflicting custom wss row without violating unique url", func(t *testing.T) {
		fake := newFakePrepareStore(
			store.MobileRelayNode{ID: "relay_official_mainland", Url: LegacyMainlandRelayURL, Label: "Linger Mainland China", Kind: KindOfficial, Enabled: true, Position: 2},
			store.MobileRelayNode{ID: "relay_custom_1", Url: "wss://120.26.232.218:7787", Label: "Custom TLS", Kind: KindCustom, Enabled: false, Position: 3},
		)
		svc := newTestPrepareService(fake)
		if err := svc.Prepare(context.Background(), LegacyMainlandRelayURL); err != nil {
			t.Fatalf("Prepare: %v", err)
		}
		if _, exists := fake.rows["relay_custom_1"]; exists {
			t.Fatal("expected conflicting custom node to be removed")
		}
		got := fake.rows["relay_official_mainland"]
		if got.Url != "wss://120.26.232.218:7787" || !got.Enabled {
			t.Fatalf("mainland row = %+v, want upgraded wss:// keeping official enabled=true", got)
		}
		for _, row := range fake.rows {
			if row.Url == LegacyMainlandRelayURL {
				t.Fatalf("legacy plaintext URL %q leaked back into store via env URL: %+v", LegacyMainlandRelayURL, row)
			}
		}
	})

	t.Run("carries disabled preference from legacy custom node when official row absent", func(t *testing.T) {
		fake := newFakePrepareStore(
			store.MobileRelayNode{ID: "relay_custom_legacy", Url: LegacyMainlandRelayURL, Label: "Old Mainland", Kind: KindCustom, Enabled: false, Position: 1},
		)
		svc := newTestPrepareService(fake)
		if err := svc.Prepare(context.Background(), ""); err != nil {
			t.Fatalf("Prepare: %v", err)
		}
		if _, exists := fake.rows["relay_custom_legacy"]; exists {
			t.Fatal("expected legacy custom node to be displaced by official node")
		}
		got := fake.rows["relay_official_mainland"]
		if got.Url != "wss://120.26.232.218:7787" || got.Enabled {
			t.Fatalf("mainland row = %+v, want wss://120.26.232.218:7787 enabled=false", got)
		}
	})
}

func TestFromRowHydratesOfficialTrustAnchors(t *testing.T) {
	orig := slices.Clone(Officials)
	t.Cleanup(func() { Officials = orig })

	Officials = []Official{
		{
			ID:              "relay_official_mainland",
			URL:             "wss://120.26.232.218:7787",
			Label:           "Linger Mainland China",
			SPKIPins:        []string{"pin_primary", "pin_backup"},
			StaticPublicKey: "static_pub_key",
		},
	}

	node := fromRow(store.MobileRelayNode{
		ID:      "relay_official_mainland",
		Url:     "wss://120.26.232.218:7787",
		Label:   "Linger Mainland China",
		Kind:    KindOfficial,
		Enabled: true,
	})
	if !slices.Equal(node.SPKIPins, []string{"pin_primary", "pin_backup"}) || node.StaticPublicKey != "static_pub_key" {
		t.Fatalf("fromRow official trust anchors = (%v, %q)", node.SPKIPins, node.StaticPublicKey)
	}
	// Mutating returned slice must not mutate Officials.
	node.SPKIPins[0] = "mutated"
	if Officials[0].SPKIPins[0] != "pin_primary" {
		t.Fatal("fromRow did not copy SPKIPins defensively")
	}
}

func TestServicePrepareDefaultsNewOfficialRelaysDisabled(t *testing.T) {
	fake := newFakePrepareStore()
	svc := newTestPrepareService(fake)
	if err := svc.Prepare(context.Background(), ""); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	for _, official := range Officials {
		row, ok := fake.rows[official.ID]
		if !ok {
			t.Fatalf("official relay %s not seeded", official.ID)
		}
		if row.Enabled {
			t.Fatalf("fresh official relay %s (%s) defaulted enabled=true, want false", official.ID, row.Url)
		}
	}
}
