// Package mobilerelay owns the list of Relay nodes this computer keeps a link
// to. Every enabled node gets its own link, so a paired phone reaches the
// computer through whichever node is fastest where the phone is. The official
// nodes ship with Linger and can be turned off but not removed; the Human adds
// custom ones. A node only forwards end-to-end encrypted bytes, so adding one
// never exposes content.
package mobilerelay

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Kinds of node.
const (
	KindOfficial = "official"
	KindCustom   = "custom"
)

// Official is one Relay node Linger runs.
type Official struct {
	ID, URL, Label string
}

// Officials are the nodes every computer links to unless the Human turns
// them off: one abroad and one in mainland China, where the overseas path is
// slow. The mainland node serves plain ws on an IP address, which needs no
// domain filing; the Noise session through it stays end-to-end encrypted.
var Officials = []Official{
	{ID: "relay_official_global", URL: "wss://relay.heylinger.com", Label: "Linger Global"},
	{ID: "relay_official_mainland", URL: "ws://120.26.232.218:7787", Label: "Linger Mainland China"},
}

const maxLabelLength = 60

// Errors the API maps to codes.
var (
	ErrInvalidURL = errors.New("relay URL must be a ws or wss origin")
	ErrExists     = errors.New("relay node is already listed")
	ErrNotFound   = errors.New("relay node not found")
	ErrOfficial   = errors.New("official relay nodes cannot be removed")
	ErrTooMany    = errors.New("too many custom relay nodes")
	ErrPrivate    = errors.New("relay node is on a private network")
)

// MaxCustom bounds the custom nodes: the computer keeps a link open to each,
// and a phone ranks every one.
const MaxCustom = 8

// relayNodesLockKey serializes custom Relay node mutations in PostgreSQL so
// concurrent creates cannot bypass MaxCustom.
const relayNodesLockKey int64 = 0x6d6f6272656c6179

// Node is one listed Relay node.
type Node struct {
	ID, URL, Label, Kind string
	Enabled              bool
	// PublicOnly is true for custom nodes added from a phone; the Gateway
	// enforces public-only addresses on every dial so DNS rebinding cannot
	// redirect the computer to a private network.
	PublicOnly bool
}

// Service stores the node list.
type Service struct {
	pool    *pgxpool.Pool
	queries *store.Queries
}

// New builds the Service.
func New(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool, queries: store.New(pool)}
}

// NormalizeURL returns the canonical origin of a node URL: ws or wss, a host,
// and nothing after it, so the Gateway's fixed Relay paths are all it dials.
func NormalizeURL(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "ws" && parsed.Scheme != "wss") || parsed.Hostname() == "" ||
		parsed.User != nil || strings.Trim(parsed.Path, "/") != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", ErrInvalidURL
	}
	return parsed.Scheme + "://" + strings.ToLower(parsed.Host), nil
}

// nonPublicPrefixes lists special-use, shared, benchmarking, documentation,
// translated, tunneled, and reserved IP ranges excluded beyond netip's
// built-in global unicast and private checks.
var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // RFC 1122 "this network"
	netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 CGNAT / Tailscale
	netip.MustParsePrefix("169.254.0.0/16"),  // RFC 3927 link-local / IMDS
	netip.MustParsePrefix("192.0.0.0/24"),    // RFC 6890 IETF protocol assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // RFC 5737 TEST-NET-1
	netip.MustParsePrefix("192.88.99.0/24"),  // RFC 7526 deprecated 6to4 relay
	netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // RFC 5737 TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // RFC 5737 TEST-NET-3
	netip.MustParsePrefix("240.0.0.0/4"),     // RFC 1112 reserved / broadcast
	netip.MustParsePrefix("::/96"),           // deprecated IPv4-compatible IPv6
	netip.MustParsePrefix("::ffff:0:0:0/96"), // RFC 2765 IPv4-translated
	netip.MustParsePrefix("64:ff9b::/96"),    // RFC 6052 NAT64 well-known prefix
	netip.MustParsePrefix("64:ff9b:1::/48"),  // RFC 8215 NAT64 local-use prefix
	netip.MustParsePrefix("100::/64"),        // RFC 6666 discard-only
	netip.MustParsePrefix("2001::/32"),       // RFC 4380 Teredo tunneling
	netip.MustParsePrefix("2001:2::/48"),     // RFC 5180 benchmarking
	netip.MustParsePrefix("2001:10::/28"),    // RFC 4843 ORCHID
	netip.MustParsePrefix("2001:20::/28"),    // RFC 7343 ORCHIDv2
	netip.MustParsePrefix("2001:db8::/32"),   // RFC 3849 documentation
	netip.MustParsePrefix("2002::/16"),       // RFC 3056 6to4 tunneling
	netip.MustParsePrefix("3fff::/20"),       // RFC 9637 documentation
	netip.MustParsePrefix("5f00::/16"),       // RFC 9602 SRv6 SIDs
	netip.MustParsePrefix("fec0::/10"),       // deprecated IPv6 site-local
}

// isPublicIP reports whether addr is a globally routable public unicast IP,
// rejecting invalid, zoned, loopback, private, CGNAT, link-local, multicast,
// unspecified, benchmarking, translated/tunneled (NAT64/6to4/Teredo),
// documentation, and reserved addresses.
func isPublicIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	unmapped := addr.Unmap()
	if !unmapped.IsValid() || !unmapped.IsGlobalUnicast() || unmapped.IsPrivate() ||
		unmapped.IsLoopback() || unmapped.IsLinkLocalUnicast() || unmapped.IsLinkLocalMulticast() ||
		unmapped.IsInterfaceLocalMulticast() || unmapped.IsMulticast() || unmapped.IsUnspecified() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(unmapped) {
			return false
		}
	}
	return true
}

func isAlternativeIPv4Host(host string) bool {
	parts := strings.Split(host, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		if strings.HasPrefix(part, "0x") {
			if len(part) == 2 {
				return false
			}
			for i := 2; i < len(part); i++ {
				c := part[i]
				if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
					return false
				}
			}
			continue
		}
		for i := 0; i < len(part); i++ {
			if part[i] < '0' || part[i] > '9' {
				return false
			}
		}
	}
	return true
}

func isBlockedLocalHost(host string) bool {
	return host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") ||
		host == "metadata.goog"
}

// CheckPublic refuses a node URL whose host is, or resolves to, a non-public,
// zoned, private, loopback, link-local, translated/tunneled, benchmarking,
// reserved, or non-canonical numeric address. Only the computer itself may add
// such a node; a phone may not point the computer into its network.
func CheckPublic(ctx context.Context, rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ErrInvalidURL
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	if host == "" {
		return ErrInvalidURL
	}
	if strings.Contains(host, "%") || isBlockedLocalHost(host) {
		return ErrPrivate
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !isPublicIP(addr) {
			return ErrPrivate
		}
		return nil
	}
	if isAlternativeIPv4Host(host) {
		return ErrPrivate
	}
	resolved, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(resolved) == 0 {
		return ErrInvalidURL
	}
	for _, addr := range resolved {
		if !isPublicIP(addr) {
			return ErrPrivate
		}
	}
	return nil
}

// Prepare adds the official nodes and the node the environment names, once
// each. A custom node with an official node's URL gives way to it and hands
// on whether the Human had turned it off. The official nodes are committed
// before the environment's node is read, so a bad environment URL cannot
// undo them.
func (s *Service) Prepare(ctx context.Context, environmentURL string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, relayNodesLockKey); err != nil {
			return err
		}
		queries := s.queries.WithTx(tx)
		rows, err := queries.ListMobileRelayNodes(ctx)
		if err != nil {
			return err
		}
		for index, official := range Officials {
			turnedOff := false
			for _, row := range rows {
				if row.Url == official.URL && row.Kind != KindOfficial && !row.Enabled {
					turnedOff = true
				}
			}
			if err := queries.DeleteCustomMobileRelayNodeByURL(ctx, official.URL); err != nil {
				return err
			}
			if err := queries.EnsureOfficialMobileRelayNode(ctx, store.EnsureOfficialMobileRelayNodeParams{
				ID: official.ID, Url: official.URL, Label: official.Label, Position: int32(index + 1),
			}); err != nil {
				return err
			}
			if turnedOff {
				if _, err := queries.SetMobileRelayNodeEnabled(ctx, store.SetMobileRelayNodeEnabledParams{ID: official.ID}); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil || environmentURL == "" {
		return err
	}
	normalized, err := NormalizeURL(environmentURL)
	if err != nil {
		return fmt.Errorf("TEAMHUB_MOBILE_RELAY_URL: %w", err)
	}
	_, err = s.queries.CreateMobileRelayNode(ctx, store.CreateMobileRelayNodeParams{
		ID: idgen.New("relay"), Url: normalized, Label: labelFor("", normalized),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}

// List returns every node, official ones first.
func (s *Service) List(ctx context.Context) ([]Node, error) {
	rows, err := s.queries.ListMobileRelayNodes(ctx)
	if err != nil {
		return nil, err
	}
	nodes := make([]Node, 0, len(rows))
	for _, row := range rows {
		nodes = append(nodes, fromRow(row))
	}
	return nodes, nil
}

// Create adds an enabled custom node. Serialized with a transaction-scoped
// advisory lock so concurrent requests cannot exceed MaxCustom.
func (s *Service) Create(ctx context.Context, rawURL, label string, publicOnly bool) (Node, error) {
	normalized, err := NormalizeURL(rawURL)
	if err != nil {
		return Node{}, err
	}
	var created store.MobileRelayNode
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, relayNodesLockKey); err != nil {
			return err
		}
		queries := s.queries.WithTx(tx)
		rows, err := queries.ListMobileRelayNodes(ctx)
		if err != nil {
			return err
		}
		custom := 0
		for _, row := range rows {
			if row.Url == normalized {
				return ErrExists
			}
			if row.Kind != KindOfficial {
				custom++
			}
		}
		if custom >= MaxCustom {
			return ErrTooMany
		}
		row, err := queries.CreateMobileRelayNode(ctx, store.CreateMobileRelayNodeParams{
			ID: idgen.New("relay"), Url: normalized, Label: labelFor(label, normalized), PublicOnly: publicOnly,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrExists
		}
		if err != nil {
			return err
		}
		created = row
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	return fromRow(created), nil
}

// SetEnabled turns a node on or off.
func (s *Service) SetEnabled(ctx context.Context, id string, enabled bool) (Node, error) {
	row, err := s.queries.SetMobileRelayNodeEnabled(ctx, store.SetMobileRelayNodeEnabledParams{ID: id, Enabled: enabled})
	if errors.Is(err, pgx.ErrNoRows) {
		return Node{}, ErrNotFound
	}
	if err != nil {
		return Node{}, err
	}
	return fromRow(row), nil
}

// Remove deletes a custom node; a missing one is already gone.
func (s *Service) Remove(ctx context.Context, id string) error {
	deleted, err := s.queries.DeleteCustomMobileRelayNode(ctx, id)
	if err != nil || deleted > 0 {
		return err
	}
	kind, err := s.queries.GetMobileRelayNodeKind(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if kind == KindOfficial {
		return ErrOfficial
	}
	return nil
}

func fromRow(row store.MobileRelayNode) Node {
	return Node{ID: row.ID, URL: row.Url, Label: row.Label, Kind: row.Kind, Enabled: row.Enabled, PublicOnly: row.PublicOnly}
}

// labelFor is the Human's label, or the node's host when they gave none.
func labelFor(label, normalized string) string {
	label = strings.TrimSpace(label)
	if label == "" {
		label = strings.SplitN(normalized, "://", 2)[1]
	}
	if utf8.RuneCountInString(label) > maxLabelLength {
		label = string([]rune(label)[:maxLabelLength])
	}
	return label
}
