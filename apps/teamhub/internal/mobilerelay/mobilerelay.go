// Package mobilerelay stores explicitly configured custom Relay nodes.
// Older deployments retain their official rows for rollback only.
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
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// Kinds of node.
const (
	KindOfficial = "official"
	KindCustom   = "custom"
)

const maxLabelLength = 60

// Errors the API maps to codes.
var (
	ErrInvalidURL = errors.New("relay URL must be a ws or wss origin")
	ErrRetired    = errors.New("retired built-in Relay address")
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

type nodeQueries interface {
	ListMobileRelayNodes(ctx context.Context) ([]store.MobileRelayNode, error)
	CreateMobileRelayNode(ctx context.Context, arg store.CreateMobileRelayNodeParams) (store.MobileRelayNode, error)
}

// Service stores the node list.
type Service struct {
	pool    *pgxpool.Pool
	queries *store.Queries
	direct  nodeQueries
}

// New builds the Service.
func New(pool *pgxpool.Pool) *Service {
	queries := store.New(pool)
	return &Service{pool: pool, queries: queries, direct: queries}
}

// NormalizeURL returns the canonical origin of a node URL: ws or wss, a host,
// and nothing after it, so the Gateway's fixed Relay paths are all it dials.
func NormalizeURL(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "ws" && parsed.Scheme != "wss") || parsed.Hostname() == "" ||
		parsed.User != nil || strings.Trim(parsed.Path, "/") != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", ErrInvalidURL
	}
	host := strings.ToLower(parsed.Host)
	if parsed.Scheme == "wss" {
		host = strings.TrimSuffix(host, ":443")
	} else {
		host = strings.TrimSuffix(host, ":80")
	}
	return parsed.Scheme + "://" + host, nil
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
	host := netaddr.NormalizeHost(parsed.Hostname())
	if host == "" {
		return ErrInvalidURL
	}
	if strings.Contains(host, "%") || netaddr.IsLocalOrInternalHostname(host) || netaddr.IsMetadataHostname(host) {
		return ErrPrivate
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !netaddr.IsPublicIP(addr) {
			return ErrPrivate
		}
		return nil
	}
	if netaddr.IsNonCanonicalNumericHost(host) {
		return ErrPrivate
	}
	resolved, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(resolved) == 0 {
		return ErrInvalidURL
	}
	for _, addr := range resolved {
		if !netaddr.IsPublicIP(addr) {
			return ErrPrivate
		}
	}
	return nil
}

// RetiredHost identifies origins shipped by older builds and .env templates.
// A custom row already saved by a user is classified by kind, never by host.
func RetiredHost(host string) bool {
	switch strings.ToLower(strings.TrimRight(host, ".")) {
	case "relay.heylinger.com", "120.26.232.218":
		return true
	}
	return false
}

// NewNodeURL excludes retired defaults before DNS or a uniqueness lookup.
// Previously saved custom rows remain editable regardless of their origin.
func NewNodeURL(raw string) (string, error) {
	normalized, err := NormalizeURL(raw)
	if err != nil {
		return "", err
	}
	origin, _ := url.Parse(normalized)
	if RetiredHost(origin.Hostname()) {
		return "", ErrRetired
	}
	return normalized, nil
}

// Prepare seeds only an explicit operator-provided custom origin. A URL
// conflict leaves the stored identity, provenance and enabled flag intact.
func (s *Service) Prepare(ctx context.Context, environmentURL string) error {
	if strings.TrimSpace(environmentURL) == "" {
		return nil
	}
	normalized, err := NewNodeURL(environmentURL)
	if errors.Is(err, ErrRetired) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("TEAMHUB_MOBILE_RELAY_URL: %w", err)
	}
	nodes, err := s.List(ctx)
	if err != nil {
		return err
	}
	for _, node := range nodes {
		if node.URL == normalized {
			return nil
		}
	}
	_, err = s.direct.CreateMobileRelayNode(ctx, store.CreateMobileRelayNodeParams{
		ID: idgen.New("relay"), Url: normalized, Label: labelFor("", normalized),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}

// List excludes retired built-ins even if a previous version enabled them.
func (s *Service) List(ctx context.Context) ([]Node, error) {
	rows, err := s.direct.ListMobileRelayNodes(ctx)
	if err != nil {
		return nil, err
	}
	nodes := make([]Node, 0, len(rows))
	for _, row := range rows {
		if row.Kind == KindCustom {
			nodes = append(nodes, fromRow(row))
		}
	}
	return nodes, nil
}

// Create adds an enabled custom node. Serialized with a transaction-scoped
// advisory lock so concurrent requests cannot exceed MaxCustom.
func (s *Service) Create(ctx context.Context, rawURL, label string, publicOnly bool) (Node, error) {
	normalized, err := NewNodeURL(rawURL)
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
			if existing, err := NormalizeURL(row.Url); err == nil && existing == normalized {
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

// Enabled reports whether outbound Relay links are enabled deployment-wide.
func (s *Service) Enabled(ctx context.Context) (bool, error) {
	return s.queries.GetMobileRelaysEnabled(ctx)
}

// SetAllEnabled changes only the master switch. Even an entirely disabled
// custom list is an explicit preference.
func (s *Service) SetAllEnabled(ctx context.Context, enabled bool) (bool, error) {
	return s.queries.SetMobileRelaysEnabled(ctx, enabled)
}

// SetEnabled turns a custom node on or off.
func (s *Service) SetEnabled(ctx context.Context, id string, enabled bool) (Node, error) {
	kind, err := s.queries.GetMobileRelayNodeKind(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && kind != KindCustom) {
		return Node{}, ErrNotFound
	}
	if err != nil {
		return Node{}, err
	}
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
	normalized, err := NormalizeURL(row.Url)
	if err != nil {
		normalized = row.Url
	}
	return Node{ID: row.ID, URL: normalized, Label: row.Label, Kind: row.Kind, Enabled: row.Enabled, PublicOnly: row.PublicOnly}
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
