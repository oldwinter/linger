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
		"wss://RELAY.example:443/":   "wss://relay.example",
		"ws://RELAY.example:80":      "ws://relay.example",
		"wss://RELAY.example:444":    "wss://relay.example:444",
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
	return &Service{direct: fake}
}

func TestPrepareOnlyExplicitCustomNodes(t *testing.T) {
	ctx := context.Background()
	f := newFakePrepareStore()
	s := newTestPrepareService(f)
	if err := s.Prepare(ctx, ""); err != nil || len(f.rows) != 0 {
		t.Fatalf("fresh install: %v, %v", f.rows, err)
	}
	for _, old := range []string{"wss://relay.heylinger.com", "ws://120.26.232.218:7787", "wss://120.26.232.218:7787"} {
		if err := s.Prepare(ctx, old); err != nil || len(f.rows) != 0 {
			t.Fatalf("seeded a former default: %v, %v", f.rows, err)
		}
	}
	if err := s.Prepare(ctx, "https://bad.example"); !errors.Is(err, ErrInvalidURL) {
		t.Errorf("invalid operator setting: %v", err)
	}
	for range 2 {
		if err := s.Prepare(ctx, "wss://own.example/"); err != nil {
			t.Fatal(err)
		}
	}
	nodes, err := s.List(ctx)
	if err != nil || len(nodes) != 1 || nodes[0].URL != "wss://own.example" || !nodes[0].Enabled || nodes[0].Kind != KindCustom {
		t.Fatalf("operator seed: %v, %v", nodes, err)
	}
}

func TestRetiredAddressCreationAndDisabledSeed(t *testing.T) {
	ctx := t.Context()
	for _, raw := range []string{"wss://RELAY.heylinger.com:443", "ws://120.26.232.218:7787", "wss://120.26.232.218"} {
		for _, rows := range [][]store.MobileRelayNode{nil, {{ID: "relay_official_mainland", Url: raw, Kind: KindOfficial}}} {
			svc := newTestPrepareService(newFakePrepareStore(rows...))
			if _, err := svc.Create(ctx, raw, "", false); !errors.Is(err, ErrRetired) {
				t.Fatalf("new retired address %q: %v", raw, err)
			}
		}
	}
	db := newFakePrepareStore(store.MobileRelayNode{ID: "relay_custom", Kind: KindCustom, Url: "wss://Custom.example:443", Enabled: false})
	svc := newTestPrepareService(db)
	if err := svc.Prepare(ctx, "wss://custom.example"); err != nil {
		t.Fatal(err)
	}
	if len(db.rows) != 1 || db.rows["relay_custom"].Enabled {
		t.Fatal("operator seed undid disabled preference")
	}
}
