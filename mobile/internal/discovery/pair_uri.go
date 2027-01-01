// Package discovery handles LAN mDNS discovery (_linger._tcp.local.),
// linger://pair URI parsing and validation, SPKI fingerprint formatting,
// and LAN-to-Tailscale endpoint failover probing.
package discovery

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const (
	// DefaultCompanionPort is the locked Companion Gateway default port.
	DefaultCompanionPort = 48210
	// PairingScheme is the registered custom URL scheme for LingerX Mobile.
	PairingScheme = "lingerx"
	// LegacyPairingScheme keeps pairing links from earlier Linger builds accepted.
	LegacyPairingScheme = "linger"
	// PairingHost is the authority component of lingerx://pair URIs.
	PairingHost = "pair"
	// CompanionProtocolVersion is the locked Companion wire protocol version.
	CompanionProtocolVersion = 1
	// MaxPairingURILength bounds incoming pairing URIs (pre-trim UTF-8 bytes)
	// to match mobile/internal/deeplink and Android/iOS preview parsers.
	MaxPairingURILength           = 4096
	maxPairingQueryParams         = 32
	maxPairingQueryKeyBytes       = 64
	maxPairingQueryValueBytes     = 2048
	maxPairingRelayDataValueBytes = MaxPairingURILength
)

// PairingPayload represents a validated linger://pair?... deep-link or QR payload.
type PairingPayload struct {
	Version        int
	Host           string
	Port           int
	TLS            bool
	TLSFingerprint string
	Code           string
	Name           string
	TailscaleHost  string
	RelayURL       string
	HostKey        string
}

// RelayEndpoint describes one Relay node advertised in a Noise_XK pairing URI,
// including optional leaf TLS SPKI pins and Ed25519 static identity public key.
type RelayEndpoint = relaytransport.RelayEndpoint

// RelayPairingPayload represents TeamHub's Noise_XK pairing URI format
// (`linger://pair?d=<base64url(JSON)>` or `lingerx://pair?d=<base64url(JSON)>`).
type RelayPairingPayload struct {
	Version   int             `json:"v"`
	Name      string          `json:"name"`
	HostKey   string          `json:"host_key"`
	Invite    string          `json:"invite"`
	ExpiresAt string          `json:"expires_at,omitempty"`
	Relay     string          `json:"relay,omitempty"`
	Relays    []RelayEndpoint `json:"relays,omitempty"`
	LAN       []string        `json:"lan,omitempty"`
	VPN       []string        `json:"vpn,omitempty"`
}

// PublicKeyBytes decodes the 32-byte X25519 computer static public key.
func (p RelayPairingPayload) PublicKeyBytes() ([]byte, error) {
	return relaytransport.ParseKey(p.HostKey)
}

// HostID returns the 32-char lowercase hex Relay Host ID for this computer.
func (p RelayPairingPayload) HostID() string {
	pub, err := p.PublicKeyBytes()
	if err != nil {
		return ""
	}
	return relaytransport.HostIDOf(pub)
}

// RelayURLs returns all unique advertised relay WebSocket URLs in priority order.
func (p RelayPairingPayload) RelayURLs() []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(raw string) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	for _, r := range relaytransport.AdvertisedRelays(p.Relays, p.Relay) {
		add(r.URL)
	}
	return out
}

type strictNonNullStringSlice []string

func (s *strictNonNullStringSlice) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		*s = nil
		return nil
	}
	var rawElems []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawElems); err != nil {
		return err
	}
	out := make([]string, 0, len(rawElems))
	for _, elem := range rawElems {
		elemTrim := bytes.TrimSpace(elem)
		if bytes.Equal(elemTrim, []byte("null")) {
			return errors.New("discovery: endpoint array must not contain null elements")
		}
		var str string
		if err := json.Unmarshal(elemTrim, &str); err != nil {
			return err
		}
		out = append(out, str)
	}
	*s = out
	return nil
}

type strictNonNullRelaySlice []RelayEndpoint

func (s *strictNonNullRelaySlice) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		*s = nil
		return nil
	}
	var rawElems []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawElems); err != nil {
		return err
	}
	out := make([]RelayEndpoint, 0, len(rawElems))
	for _, elem := range rawElems {
		elemTrim := bytes.TrimSpace(elem)
		if bytes.Equal(elemTrim, []byte("null")) {
			return errors.New("discovery: relays array must not contain null elements")
		}
		var ep RelayEndpoint
		if err := json.Unmarshal(elemTrim, &ep); err != nil {
			return err
		}
		out = append(out, ep)
	}
	*s = out
	return nil
}

type wireParseRelayPairingPayload struct {
	Version   int                      `json:"v"`
	Name      string                   `json:"name"`
	HostKey   string                   `json:"host_key"`
	Invite    string                   `json:"invite"`
	ExpiresAt string                   `json:"expires_at,omitempty"`
	Relay     string                   `json:"relay,omitempty"`
	Relays    strictNonNullRelaySlice  `json:"relays,omitempty"`
	LAN       strictNonNullStringSlice `json:"lan,omitempty"`
	VPN       strictNonNullStringSlice `json:"vpn,omitempty"`
}

type wireFormatRelayPairingPayload struct {
	Version   int              `json:"v"`
	Name      string           `json:"name"`
	HostKey   string           `json:"host_key"`
	Invite    string           `json:"invite"`
	ExpiresAt string           `json:"expires_at,omitempty"`
	Relay     string           `json:"relay,omitempty"`
	Relays    *[]RelayEndpoint `json:"relays,omitempty"`
	LAN       []string         `json:"lan,omitempty"`
	VPN       []string         `json:"vpn,omitempty"`
}

// ExtractRelaySecurity extracts validated per-endpoint SPKI pin lists and
// canonical Ed25519 static public keys from the payload's advertised relays,
// failing closed if equivalent endpoint aliases carry conflicting pins or keys.
func (p RelayPairingPayload) ExtractRelaySecurity() (map[string][]string, map[string]string, error) {
	return relaytransport.ExtractRelaySecurityBatch(relaytransport.AdvertisedRelays(p.Relays, p.Relay))
}

// RelaySPKIPins returns the normalized URL -> SPKI pins map advertised in the
// pairing URI's relay list, skipping endpoints with no pins. Returns nil if the
// relay list contains conflicting pins for the same canonical endpoint.
func (p RelayPairingPayload) RelaySPKIPins() map[string][]string {
	pins, _, err := p.ExtractRelaySecurity()
	if err != nil {
		return nil
	}
	return pins
}

// RelayStaticPublicKeys returns the normalized URL -> canonical base64url
// 32-byte Ed25519 static identity public key map advertised in the pairing
// URI's relay list, skipping endpoints with no pinned static key. Returns nil
// if the relay list contains conflicting keys for the same canonical endpoint.
func (p RelayPairingPayload) RelayStaticPublicKeys() map[string]string {
	_, keys, err := p.ExtractRelaySecurity()
	if err != nil {
		return nil
	}
	return keys
}

// LANEndpoints returns direct RFC 1918 / loopback LAN Noise WebSocket URLs.
func (p RelayPairingPayload) LANEndpoints() []string {
	out := []string{}
	seen := map[string]struct{}{}
	for _, raw := range p.LAN {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" || isTailscaleHostURL(trimmed) {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// TailscaleEndpoints returns direct RFC 6598 (100.64.0.0/10) or *.ts.net Noise
// WebSocket URLs from the pairing payload's lan or vpn lists.
func (p RelayPairingPayload) TailscaleEndpoints() []string {
	out := []string{}
	seen := map[string]struct{}{}
	for _, raw := range append(append([]string{}, p.LAN...), p.VPN...) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" || !isTailscaleHostURL(trimmed) {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// VPNEndpoints returns direct virtual LAN (EasyTier, ZeroTier, WireGuard,
// NetBird, Nebula, or host-configured) Noise WebSocket URLs from the optional
// vpn list, excluding Tailscale URLs and any URL already present in lan.
func (p RelayPairingPayload) VPNEndpoints() []string {
	lanSet := map[string]struct{}{}
	for _, ep := range p.LANEndpoints() {
		lanSet[ep] = struct{}{}
	}
	out := []string{}
	seen := map[string]struct{}{}
	for _, raw := range p.VPN {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" || isTailscaleHostURL(trimmed) {
			continue
		}
		if _, inLAN := lanSet[trimmed]; inLAN {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// Expired reports whether the pairing payload carries an expires_at timestamp
// that has already elapsed relative to now.
func (p RelayPairingPayload) Expired(now time.Time) bool {
	if strings.TrimSpace(p.ExpiresAt) == "" {
		return false
	}
	t, err := time.Parse(time.RFC3339, p.ExpiresAt)
	if err != nil {
		return false
	}
	return now.After(t)
}

// IsRelayPairingURI reports whether raw looks like a TeamHub Noise_XK pairing
// URI (`linger://pair?d=...` or `lingerx://pair?d=...`).
func IsRelayPairingURI(raw string) bool {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if !strings.EqualFold(u.Scheme, PairingScheme) && !strings.EqualFold(u.Scheme, LegacyPairingScheme) {
		return false
	}
	if !strings.EqualFold(u.Host, PairingHost) || (u.Path != "" && u.Path != "/") {
		return false
	}
	return strings.TrimSpace(u.Query().Get("d")) != ""
}

var (
	relayPairingRootAllowedKeys = map[string]struct{}{
		"v":          {},
		"name":       {},
		"host_key":   {},
		"invite":     {},
		"expires_at": {},
		"relay":      {},
		"relays":     {},
		"lan":        {},
		"vpn":        {},
	}
	relayEndpointAllowedKeys = map[string]struct{}{
		"id":                {},
		"url":               {},
		"label":             {},
		"spki_pins":         {},
		"static_public_key": {},
	}
)

// validateStrictJSONStringSurrogates scans every JSON string literal in raw and
// rejects unpaired UTF-16 surrogate escapes (\uD800..\uDFFF) as well as
// malformed \uXXXX escapes, matching mobile strict RFC 8259 parsers instead of
// letting encoding/json silently substitute U+FFFD. Valid surrogate pairs,
// genuine U+FFFD, and escaped literal backslashes (e.g. "\\uD800") remain accepted.
func validateStrictJSONStringSurrogates(raw []byte) error {
	for i := 0; i < len(raw); i++ {
		if raw[i] != '"' {
			continue
		}
		i++ // advance past opening quote
		closed := false
		for i < len(raw) {
			b := raw[i]
			if b == '"' {
				closed = true
				break
			}
			if b < 0x20 {
				return errors.New("unescaped control character in JSON string")
			}
			if b != '\\' {
				i++
				continue
			}
			i++
			if i >= len(raw) {
				return errors.New("unterminated escape sequence in JSON string")
			}
			switch raw[i] {
			case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
				i++
			case 'u':
				unit, nextIdx, err := parseStrictJSONHex4(raw, i+1)
				if err != nil {
					return err
				}
				i = nextIdx
				if unit >= 0xD800 && unit <= 0xDBFF {
					if i+1 >= len(raw) || raw[i] != '\\' || raw[i+1] != 'u' {
						return fmt.Errorf("unpaired high UTF-16 surrogate \\u%04X in JSON string", unit)
					}
					low, afterLow, err := parseStrictJSONHex4(raw, i+2)
					if err != nil {
						return err
					}
					if low < 0xDC00 || low > 0xDFFF {
						return fmt.Errorf("unpaired high UTF-16 surrogate \\u%04X followed by \\u%04X in JSON string", unit, low)
					}
					i = afterLow
				} else if unit >= 0xDC00 && unit <= 0xDFFF {
					return fmt.Errorf("unpaired low UTF-16 surrogate \\u%04X in JSON string", unit)
				}
			default:
				return errors.New("invalid escape sequence in JSON string")
			}
		}
		if !closed {
			return errors.New("unterminated JSON string literal")
		}
	}
	return nil
}

func parseStrictJSONHex4(raw []byte, start int) (uint16, int, error) {
	if start+4 > len(raw) {
		return 0, 0, errors.New("truncated \\uXXXX escape in JSON string")
	}
	var val uint16
	for k := 0; k < 4; k++ {
		b := raw[start+k]
		var nibble uint16
		switch {
		case b >= '0' && b <= '9':
			nibble = uint16(b - '0')
		case b >= 'a' && b <= 'f':
			nibble = uint16(b - 'a' + 10)
		case b >= 'A' && b <= 'F':
			nibble = uint16(b - 'A' + 10)
		default:
			return 0, 0, errors.New("invalid hex digit in \\uXXXX escape in JSON string")
		}
		val = (val << 4) | nibble
	}
	return val, start + 4, nil
}

// validateStrictRelayPairingJSON enforces exact canonical lowercase keys,
// zero duplicate or case-colliding keys, strict schema value types, and zero
// trailing tokens before json.Unmarshal so Go matches mobile preview parsers.
func validateStrictRelayPairingJSON(raw []byte) error {
	if !utf8.Valid(raw) {
		return errors.New("relay pairing JSON is not valid UTF-8")
	}
	if err := validateStrictJSONStringSurrogates(raw); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()

	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("root JSON value must be an object")
	}

	seen := make(map[string]struct{}, len(relayPairingRootAllowedKeys))
	seenFolded := make(map[string]struct{}, len(relayPairingRootAllowedKeys))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, ok := keyTok.(string)
		if !ok {
			return errors.New("expected JSON object key string")
		}
		folded := strings.ToLower(key)
		if _, dup := seen[key]; dup {
			return fmt.Errorf("duplicate JSON key %q", key)
		}
		if _, dup := seenFolded[folded]; dup {
			return fmt.Errorf("case-colliding JSON key %q", key)
		}
		if _, allowed := relayPairingRootAllowedKeys[key]; !allowed {
			return fmt.Errorf("disallowed JSON key %q", key)
		}
		seen[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		switch key {
		case "v":
			valTok, err := dec.Token()
			if err != nil {
				return err
			}
			num, ok := valTok.(json.Number)
			if !ok {
				return errors.New("field v must be an integer")
			}
			if _, err := strconv.Atoi(string(num)); err != nil {
				return fmt.Errorf("field v must be an integer: %w", err)
			}
		case "name", "host_key", "invite", "expires_at", "relay":
			if err := expectJSONStringOrNull(dec, key); err != nil {
				return err
			}
		case "lan", "vpn":
			if err := expectJSONStringArrayOrNull(dec, key); err != nil {
				return err
			}
		case "relays":
			if err := expectJSONRelayArrayOrNull(dec); err != nil {
				return err
			}
		}
	}

	endTok, err := dec.Token()
	if err != nil {
		return err
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return errors.New("expected closing brace for root JSON object")
	}
	if extraTok, err := dec.Token(); err != io.EOF {
		if err != nil {
			return fmt.Errorf("trailing data after JSON object: %w", err)
		}
		return fmt.Errorf("unexpected trailing JSON token %v", extraTok)
	}
	return nil
}

func expectJSONStringOrNull(dec *json.Decoder, field string) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok == nil {
		return nil
	}
	if _, ok := tok.(string); !ok {
		return fmt.Errorf("field %s must be a string or null", field)
	}
	return nil
}

func expectJSONStringArrayOrNull(dec *json.Decoder, field string) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok == nil {
		return nil
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '[' {
		return fmt.Errorf("field %s must be an array of strings or null", field)
	}
	for dec.More() {
		elemTok, err := dec.Token()
		if err != nil {
			return err
		}
		if _, ok := elemTok.(string); !ok {
			return fmt.Errorf("field %s elements must be non-null strings", field)
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return err
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
		return fmt.Errorf("expected closing bracket for field %s", field)
	}
	return nil
}

func expectJSONRelayArrayOrNull(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok == nil {
		return nil
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '[' {
		return errors.New("field relays must be an array of objects or null")
	}
	for dec.More() {
		if err := expectJSONRelayObject(dec); err != nil {
			return err
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return err
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
		return errors.New("expected closing bracket for field relays")
	}
	return nil
}

func expectJSONRelayObject(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("relays elements must be JSON objects")
	}
	seen := make(map[string]struct{}, len(relayEndpointAllowedKeys))
	seenFolded := make(map[string]struct{}, len(relayEndpointAllowedKeys))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, ok := keyTok.(string)
		if !ok {
			return errors.New("expected JSON object key string in relays element")
		}
		folded := strings.ToLower(key)
		if _, dup := seen[key]; dup {
			return fmt.Errorf("duplicate JSON key %q in relays element", key)
		}
		if _, dup := seenFolded[folded]; dup {
			return fmt.Errorf("case-colliding JSON key %q in relays element", key)
		}
		if _, allowed := relayEndpointAllowedKeys[key]; !allowed {
			return fmt.Errorf("disallowed JSON key %q in relays element", key)
		}
		seen[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		switch key {
		case "id", "url", "label", "static_public_key":
			if err := expectJSONStringOrNull(dec, "relays."+key); err != nil {
				return err
			}
		case "spki_pins":
			if err := expectJSONStringArrayOrNull(dec, "relays.spki_pins"); err != nil {
				return err
			}
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return err
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return errors.New("expected closing brace for relays object")
	}
	return nil
}

// ParseRelayPairingURI parses and validates a TeamHub Noise_XK pairing URI
// (`linger://pair?d=<base64url(JSON)>` or `lingerx://pair?d=...`).
func ParseRelayPairingURI(raw string) (RelayPairingPayload, error) {
	rawQuery, err := parsePairingURIEnvelope(raw)
	if err != nil {
		return RelayPairingPayload{}, err
	}
	params, err := parseStrictPairQuery(rawQuery)
	if err != nil {
		return RelayPairingPayload{}, err
	}
	encoded, hasD := params["d"]
	if !hasD || encoded == "" {
		return RelayPairingPayload{}, errors.New("discovery: missing relay pairing data parameter d")
	}
	if len(params) != 1 {
		return RelayPairingPayload{}, errors.New("discovery: unexpected extra query parameters in relay pairing URI")
	}
	decoded, err := decodeStrictBase64URL(encoded)
	if err != nil {
		return RelayPairingPayload{}, fmt.Errorf("discovery: decode relay pairing data: %w", err)
	}
	if err := validateStrictRelayPairingJSON(decoded); err != nil {
		return RelayPairingPayload{}, fmt.Errorf("discovery: strict relay pairing JSON validation: %w", err)
	}
	var wire wireParseRelayPairingPayload
	if err := json.Unmarshal(decoded, &wire); err != nil {
		return RelayPairingPayload{}, fmt.Errorf("discovery: parse relay pairing JSON: %w", err)
	}
	if containsUnsafeChars(wire.HostKey) ||
		containsUnsafeChars(wire.Invite) ||
		containsUnsafeChars(wire.Name) ||
		containsUnsafeChars(wire.ExpiresAt) ||
		containsUnsafeChars(wire.Relay) {
		return RelayPairingPayload{}, errors.New("discovery: relay pairing payload contains unsafe or control characters")
	}
	payload := RelayPairingPayload{
		Version:   wire.Version,
		Name:      wire.Name,
		HostKey:   wire.HostKey,
		Invite:    wire.Invite,
		ExpiresAt: wire.ExpiresAt,
		Relay:     wire.Relay,
		Relays:    []RelayEndpoint(wire.Relays),
		LAN:       []string(wire.LAN),
		VPN:       []string(wire.VPN),
	}
	if payload.Version != CompanionProtocolVersion {
		return RelayPairingPayload{}, fmt.Errorf("discovery: unsupported relay pairing version %d", payload.Version)
	}
	pub, err := relaytransport.ParseKey(payload.HostKey)
	if err != nil {
		return RelayPairingPayload{}, fmt.Errorf("discovery: invalid host_key: %w", err)
	}
	payload.HostKey = relaytransport.EncodeKey(pub)
	payload.Invite = strings.TrimSpace(payload.Invite)
	if payload.Invite == "" || len(payload.Invite) > 256 || !isSafeToken(payload.Invite) {
		return RelayPairingPayload{}, errors.New("discovery: invalid relay pairing invite")
	}
	payload.Name = strings.TrimSpace(payload.Name)
	if payload.Name == "" {
		payload.Name = "Desktop"
	}
	payload.Name = truncateUTF8Bytes(payload.Name, 128)
	for i := range payload.Relays {
		if err := validateAndNormalizeRelayEndpoint(&payload.Relays[i]); err != nil {
			return RelayPairingPayload{}, err
		}
	}
	if _, _, err := relaytransport.ExtractRelaySecurityBatch(payload.Relays); err != nil {
		return RelayPairingPayload{}, err
	}
	payload.Relay = strings.TrimRight(strings.TrimSpace(payload.Relay), "/")
	if payload.Relay != "" {
		if err := ValidateRelayURL(payload.Relay); err != nil {
			return RelayPairingPayload{}, err
		}
	}
	cleanLAN := make([]string, 0, len(payload.LAN))
	for _, ep := range payload.LAN {
		if containsUnsafeChars(ep) {
			return RelayPairingPayload{}, errors.New("discovery: relay pairing LAN endpoint contains unsafe or control characters")
		}
		trimmed := strings.TrimRight(strings.TrimSpace(ep), "/")
		if trimmed == "" {
			continue
		}
		if err := ValidateRelayURL(trimmed); err != nil {
			return RelayPairingPayload{}, err
		}
		cleanLAN = append(cleanLAN, trimmed)
	}
	payload.LAN = cleanLAN
	var cleanVPN []string
	if len(payload.VPN) > 0 {
		cleanVPN = make([]string, 0, len(payload.VPN))
		seenVPN := make(map[string]struct{}, len(payload.VPN))
		for _, ep := range payload.VPN {
			if containsUnsafeChars(ep) {
				return RelayPairingPayload{}, errors.New("discovery: relay pairing VPN endpoint contains unsafe or control characters")
			}
			trimmed := strings.TrimRight(strings.TrimSpace(ep), "/")
			if trimmed == "" {
				continue
			}
			if err := ValidateRelayURL(trimmed); err != nil {
				return RelayPairingPayload{}, err
			}
			if _, dup := seenVPN[trimmed]; dup {
				continue
			}
			seenVPN[trimmed] = struct{}{}
			cleanVPN = append(cleanVPN, trimmed)
		}
	}
	payload.VPN = cleanVPN
	if len(payload.RelayURLs()) == 0 && len(payload.LAN) == 0 && len(payload.VPN) == 0 {
		return RelayPairingPayload{}, errors.New("discovery: relay pairing URI has no relay, LAN, or virtual LAN endpoints")
	}
	return payload, nil
}

// FormatRelayPairingURI serializes a RelayPairingPayload into a canonical
// `lingerx://pair?d=<base64url(JSON)>` URI.
func FormatRelayPairingURI(p RelayPairingPayload) (string, error) {
	if p.Version == 0 {
		p.Version = CompanionProtocolVersion
	}
	if p.Version != CompanionProtocolVersion {
		return "", fmt.Errorf("discovery: unsupported relay pairing version %d", p.Version)
	}
	if containsUnsafeChars(p.HostKey) ||
		containsUnsafeChars(p.Invite) ||
		containsUnsafeChars(p.Name) ||
		containsUnsafeChars(p.ExpiresAt) ||
		containsUnsafeChars(p.Relay) {
		return "", errors.New("discovery: relay pairing payload contains unsafe or control characters")
	}
	pub, err := relaytransport.ParseKey(p.HostKey)
	if err != nil {
		return "", fmt.Errorf("discovery: invalid host_key: %w", err)
	}
	p.HostKey = relaytransport.EncodeKey(pub)
	p.Invite = strings.TrimSpace(p.Invite)
	if p.Invite == "" || len(p.Invite) > 256 || !isSafeToken(p.Invite) {
		return "", errors.New("discovery: invalid relay pairing invite")
	}
	if len(p.Relays) > 0 {
		relaysCopy := make([]RelayEndpoint, len(p.Relays))
		for i, r := range p.Relays {
			if len(r.SPKIPins) > 0 {
				r.SPKIPins = append([]string(nil), r.SPKIPins...)
			}
			if err := validateAndNormalizeRelayEndpoint(&r); err != nil {
				return "", err
			}
			relaysCopy[i] = r
		}
		p.Relays = relaysCopy
		if _, _, err := relaytransport.ExtractRelaySecurityBatch(p.Relays); err != nil {
			return "", err
		}
	}
	p.Relay = strings.TrimRight(strings.TrimSpace(p.Relay), "/")
	if p.Relay != "" {
		if err := ValidateRelayURL(p.Relay); err != nil {
			return "", err
		}
	}
	if len(p.LAN) > 0 {
		cleanLAN := make([]string, 0, len(p.LAN))
		for _, ep := range p.LAN {
			if containsUnsafeChars(ep) {
				return "", errors.New("discovery: relay pairing LAN endpoint contains unsafe or control characters")
			}
			trimmed := strings.TrimRight(strings.TrimSpace(ep), "/")
			if trimmed == "" {
				continue
			}
			if err := ValidateRelayURL(trimmed); err != nil {
				return "", err
			}
			cleanLAN = append(cleanLAN, trimmed)
		}
		p.LAN = cleanLAN
	}
	if len(p.VPN) > 0 {
		cleanVPN := make([]string, 0, len(p.VPN))
		seenVPN := make(map[string]struct{}, len(p.VPN))
		for _, ep := range p.VPN {
			if containsUnsafeChars(ep) {
				return "", errors.New("discovery: relay pairing VPN endpoint contains unsafe or control characters")
			}
			trimmed := strings.TrimRight(strings.TrimSpace(ep), "/")
			if trimmed == "" {
				continue
			}
			if err := ValidateRelayURL(trimmed); err != nil {
				return "", err
			}
			if _, dup := seenVPN[trimmed]; dup {
				continue
			}
			seenVPN[trimmed] = struct{}{}
			cleanVPN = append(cleanVPN, trimmed)
		}
		p.VPN = cleanVPN
	}
	if len(p.RelayURLs()) == 0 && len(p.LAN) == 0 && len(p.VPN) == 0 {
		return "", errors.New("discovery: relay pairing payload requires at least one endpoint")
	}
	wire := wireFormatRelayPairingPayload{
		Version:   p.Version,
		Name:      p.Name,
		HostKey:   p.HostKey,
		Invite:    p.Invite,
		ExpiresAt: p.ExpiresAt,
		Relay:     p.Relay,
		LAN:       p.LAN,
		VPN:       p.VPN,
	}
	if p.Relays != nil {
		relays := p.Relays
		wire.Relays = &relays
	}
	raw, err := json.Marshal(wire)
	if err != nil {
		return "", err
	}
	q := url.Values{}
	q.Set("d", base64.RawURLEncoding.EncodeToString(raw))
	formatted := (&url.URL{
		Scheme:   PairingScheme,
		Host:     PairingHost,
		RawQuery: q.Encode(),
	}).String()
	if len(formatted) > MaxPairingURILength {
		return "", fmt.Errorf("discovery: formatted relay pairing URI length %d exceeds max %d bytes", len(formatted), MaxPairingURILength)
	}
	if _, err := ParseRelayPairingURI(formatted); err != nil {
		return "", fmt.Errorf("discovery: formatted relay pairing URI failed validation: %w", err)
	}
	return formatted, nil
}

// ValidateRelayURL checks that raw is a valid ws://, wss://, http://, or
// https:// endpoint with a validated host, optional valid port (1..65535), no
// embedded credentials, no fragments, and no control or BiDi characters.
func ValidateRelayURL(raw string) error {
	if containsUnsafeChars(raw) {
		return errors.New("discovery: relay URL contains unsafe or control characters")
	}
	trimmed := strings.Trim(raw, " ")
	if trimmed == "" {
		return errors.New("discovery: relay URL is empty")
	}
	if strings.ContainsAny(trimmed, " \t\r\n\\#") {
		return errors.New("discovery: relay URL contains forbidden characters")
	}
	schemeSep := strings.Index(trimmed, "://")
	if schemeSep <= 0 {
		return errors.New("discovery: relay URL is missing scheme")
	}
	scheme := strings.ToLower(trimmed[:schemeSep])
	switch scheme {
	case "ws", "wss", "http", "https":
	default:
		return fmt.Errorf("discovery: unsupported relay URL scheme %q", trimmed[:schemeSep])
	}
	afterScheme := trimmed[schemeSep+3:]
	pathIdx := strings.IndexAny(afterScheme, "/?")
	authority := afterScheme
	if pathIdx >= 0 {
		authority = afterScheme[:pathIdx]
	}
	if authority == "" {
		return errors.New("discovery: relay URL is missing host")
	}
	if strings.ContainsRune(authority, '@') {
		return errors.New("discovery: relay URL must not contain userinfo")
	}
	if strings.HasPrefix(authority, "[") {
		closeIdx := strings.IndexByte(authority, ']')
		if closeIdx < 0 {
			return errors.New("discovery: relay URL has unclosed IPv6 literal")
		}
		if err := validateIPv6Host(authority[1:closeIdx]); err != nil {
			return fmt.Errorf("discovery: invalid relay URL IPv6 host: %w", err)
		}
	} else {
		hostPart := authority
		if colonIdx := strings.IndexByte(authority, ':'); colonIdx >= 0 {
			hostPart = authority[:colonIdx]
		}
		if hostPart == "" {
			return errors.New("discovery: relay URL is missing host")
		}
		if strings.ContainsAny(hostPart, "[]") {
			return errors.New("discovery: relay URL has malformed brackets in host")
		}
		if err := validateNonIPv6Host(hostPart); err != nil {
			return fmt.Errorf("discovery: invalid relay URL host: %w", err)
		}
	}
	if err := validateRelayURLPort(authority); err != nil {
		return err
	}
	if pathIdx >= 0 {
		pathAndQuery := afterScheme[pathIdx:]
		if hasDisallowedEndpointPathQueryChars(pathAndQuery) {
			return errors.New("discovery: relay URL contains disallowed unencoded path or query characters")
		}
		if !hasValidPercentEscapes(pathAndQuery) {
			return errors.New("discovery: relay URL contains malformed percent escape")
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("discovery: invalid relay URL: %w", err)
	}
	if parsed.Opaque != "" || parsed.User != nil || parsed.Fragment != "" || parsed.Host == "" || parsed.Hostname() == "" {
		return errors.New("discovery: invalid relay URL structure")
	}
	return nil
}

func hasDisallowedEndpointPathQueryChars(s string) bool {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case ' ', '"', '#', '<', '>', '[', '\\', ']', '^', '`', '{', '|', '}':
			return true
		}
	}
	return false
}

func hasValidPercentEscapes(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			continue
		}
		if i+2 >= len(s) || !isASCIIHexDigit(s[i+1]) || !isASCIIHexDigit(s[i+2]) {
			return false
		}
		i += 2
	}
	return true
}

func isASCIIHexDigit(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func validateRelayURLPort(authority string) error {
	var afterHost string
	if strings.HasPrefix(authority, "[") {
		closeIdx := strings.IndexByte(authority, ']')
		if closeIdx < 0 {
			return errors.New("discovery: relay URL has unclosed IPv6 literal")
		}
		afterHost = authority[closeIdx+1:]
	} else if colonIdx := strings.IndexByte(authority, ':'); colonIdx >= 0 {
		afterHost = authority[colonIdx:]
	}
	if afterHost == "" {
		return nil
	}
	if !strings.HasPrefix(afterHost, ":") {
		return fmt.Errorf("discovery: relay URL has invalid authority %q", authority)
	}
	portPart := afterHost[1:]
	if _, err := parseStrictPort(portPart); err != nil {
		return fmt.Errorf("discovery: relay URL %w", err)
	}
	return nil
}

func parseStrictPort(portPart string) (int, error) {
	if portPart == "" {
		return 0, errors.New("has empty port")
	}
	for i := 0; i < len(portPart); i++ {
		if portPart[i] < '0' || portPart[i] > '9' {
			return 0, fmt.Errorf("has non-numeric port %q", portPart)
		}
	}
	trimmed := strings.TrimLeft(portPart, "0")
	if trimmed == "" || len(trimmed) > 5 {
		return 0, fmt.Errorf("port %q out of range 1..65535", portPart)
	}
	port, err := strconv.Atoi(trimmed)
	if err != nil || port < 1 || port > 65535 {
		return 0, fmt.Errorf("port %q out of range 1..65535", portPart)
	}
	return port, nil
}

func validateAndNormalizeRelayEndpoint(r *RelayEndpoint) error {
	if containsUnsafeChars(r.ID) ||
		containsUnsafeChars(r.Label) ||
		containsUnsafeChars(r.URL) ||
		containsUnsafeChars(r.StaticPublicKey) {
		return errors.New("discovery: relay endpoint contains unsafe or control characters")
	}
	for _, rawPin := range r.SPKIPins {
		if containsUnsafeChars(rawPin) {
			return errors.New("discovery: relay spki_pin contains unsafe or control characters")
		}
	}
	r.ID = truncateUTF8Bytes(strings.TrimSpace(r.ID), 128)
	r.Label = truncateUTF8Bytes(strings.TrimSpace(r.Label), 128)
	r.URL = strings.TrimRight(strings.TrimSpace(r.URL), "/")
	r.StaticPublicKey = strings.TrimSpace(r.StaticPublicKey)

	if r.URL == "" {
		if len(r.SPKIPins) > 0 || r.StaticPublicKey != "" {
			return errors.New("discovery: relay endpoint with security pins requires url")
		}
		return nil
	}
	if err := ValidateRelayURL(r.URL); err != nil {
		return err
	}
	if len(r.SPKIPins) > 0 {
		lower := strings.ToLower(r.URL)
		if !strings.HasPrefix(lower, "wss://") && !strings.HasPrefix(lower, "https://") {
			return fmt.Errorf("discovery: pinned relay URL %q must use wss:// or https://", r.URL)
		}
		seen := make(map[string]struct{}, len(r.SPKIPins))
		cleanPins := make([]string, 0, len(r.SPKIPins))
		for _, rawPin := range r.SPKIPins {
			digest, err := relaytransport.ParseSPKIPin(rawPin)
			if err != nil {
				return fmt.Errorf("discovery: invalid relay spki_pin: %w", err)
			}
			canon := base64.RawURLEncoding.EncodeToString(digest)
			if _, dup := seen[canon]; dup {
				continue
			}
			seen[canon] = struct{}{}
			cleanPins = append(cleanPins, canon)
		}
		r.SPKIPins = cleanPins
	}
	if r.StaticPublicKey != "" {
		pub, err := relaytransport.ParseKey(r.StaticPublicKey)
		if err != nil {
			return fmt.Errorf("discovery: invalid relay static_public_key: %w", err)
		}
		r.StaticPublicKey = relaytransport.EncodeKey(pub)
	}
	return nil
}

func isTailscaleHostURL(raw string) bool {
	return relaytransport.IsTailscaleEndpointURL(raw)
}

// PrimaryURL builds the primary HTTP(S) base URL for this pairing payload.
func (p PairingPayload) PrimaryURL() string {
	return formatHostURL(p.Host, p.Port, p.TLS)
}

// TailscaleURL builds the optional Tailscale fallback URL, or empty if unset.
func (p PairingPayload) TailscaleURL() string {
	if p.TailscaleHost == "" {
		return ""
	}
	return formatHostURL(p.TailscaleHost, p.Port, p.TLS)
}

func formatHostURL(host string, port int, tlsEnabled bool) string {
	scheme := "http"
	if tlsEnabled {
		scheme = "https"
	}
	if port <= 0 {
		port = DefaultCompanionPort
	}
	return fmt.Sprintf("%s://%s", scheme, net.JoinHostPort(host, strconv.Itoa(port)))
}

// ValidateFingerprint validates an unpadded base64url SHA-256 SPKI fingerprint
// (43 characters decoding to 32 bytes) and returns the raw digest.
func ValidateFingerprint(fp string) ([]byte, error) {
	if len(fp) != 43 {
		return nil, fmt.Errorf("discovery: invalid tls fingerprint length %d (want 43)", len(fp))
	}
	raw, err := base64.RawURLEncoding.DecodeString(fp)
	if err != nil {
		return nil, fmt.Errorf("discovery: invalid base64url tls fingerprint: %w", err)
	}
	if len(raw) != sha256.Size {
		return nil, fmt.Errorf("discovery: invalid tls fingerprint digest length %d", len(raw))
	}
	return raw, nil
}

// ComputeSPKIFingerprint returns the unpadded base64url SHA-256 digest of a
// certificate's RawSubjectPublicKeyInfo DER bytes.
func ComputeSPKIFingerprint(spkiDER []byte) string {
	sum := sha256.Sum256(spkiDER)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// ShortFingerprint formats a 43-char unpadded base64url SHA-256 SPKI fingerprint
// as 16 uppercase hex characters grouped XXXX-XXXX-XXXX-XXXX for human verification.
func ShortFingerprint(fp string) (string, error) {
	raw, err := ValidateFingerprint(fp)
	if err != nil {
		return "", err
	}
	h := strings.ToUpper(hex.EncodeToString(raw[:8]))
	return fmt.Sprintf("%s-%s-%s-%s", h[0:4], h[4:8], h[8:12], h[12:16]), nil
}

// ParsePairingURI parses and strictly validates a linger://pair?... URI.
func ParsePairingURI(raw string) (PairingPayload, error) {
	rawQuery, err := parsePairingURIEnvelope(raw)
	if err != nil {
		return PairingPayload{}, err
	}
	params, err := parseStrictPairQuery(rawQuery)
	if err != nil {
		return PairingPayload{}, err
	}
	if _, hasD := params["d"]; hasD {
		return PairingPayload{}, errors.New("discovery: companion pairing URI must not contain relay parameter d")
	}

	vStr := strings.TrimSpace(params["v"])
	if vStr != strconv.Itoa(CompanionProtocolVersion) {
		return PairingPayload{}, fmt.Errorf("discovery: unsupported protocol version %q", vStr)
	}

	host := strings.TrimSpace(params["host"])
	if err := validateHost(host); err != nil {
		return PairingPayload{}, fmt.Errorf("discovery: invalid host: %w", err)
	}

	port := DefaultCompanionPort
	if pStr := strings.TrimSpace(params["port"]); pStr != "" {
		p, err := parseStrictPort(pStr)
		if err != nil {
			return PairingPayload{}, fmt.Errorf("discovery: invalid port %q: %w", pStr, err)
		}
		port = p
	}

	tlsVal := strings.TrimSpace(params["tls"])
	var tlsEnabled bool
	switch tlsVal {
	case "1", "true":
		tlsEnabled = true
	case "0", "false":
		tlsEnabled = false
	default:
		return PairingPayload{}, fmt.Errorf("discovery: invalid tls flag %q", tlsVal)
	}

	fp := strings.TrimSpace(params["fp"])
	if tlsEnabled {
		if _, err := ValidateFingerprint(fp); err != nil {
			return PairingPayload{}, err
		}
	} else if fp != "" {
		if _, err := ValidateFingerprint(fp); err != nil {
			return PairingPayload{}, err
		}
	}

	code := strings.TrimSpace(params["code"])
	if code == "" {
		return PairingPayload{}, errors.New("discovery: missing pairing code")
	}
	if len(code) > 256 || !isSafeToken(code) {
		return PairingPayload{}, errors.New("discovery: invalid pairing code")
	}

	name := strings.TrimSpace(params["name"])
	if name == "" {
		name = host
	}
	name = truncateUTF8Bytes(name, 128)

	ts := strings.TrimSpace(params["ts"])
	if ts != "" {
		if err := validateHost(ts); err != nil {
			return PairingPayload{}, fmt.Errorf("discovery: invalid tailscale host: %w", err)
		}
	}

	relayURL := strings.TrimRight(strings.TrimSpace(params["relay"]), "/")
	if relayURL != "" {
		if err := ValidateRelayURL(relayURL); err != nil {
			return PairingPayload{}, err
		}
	}

	hostKey := strings.TrimSpace(params["host_key"])
	if hostKey != "" {
		pub, err := relaytransport.ParseKey(hostKey)
		if err != nil {
			return PairingPayload{}, fmt.Errorf("discovery: invalid host_key: %w", err)
		}
		hostKey = relaytransport.EncodeKey(pub)
	}

	return PairingPayload{
		Version:        CompanionProtocolVersion,
		Host:           host,
		Port:           port,
		TLS:            tlsEnabled,
		TLSFingerprint: fp,
		Code:           code,
		Name:           name,
		TailscaleHost:  ts,
		RelayURL:       relayURL,
		HostKey:        hostKey,
	}, nil
}

// FormatPairingURI serializes a validated PairingPayload into canonical linger://pair?... form.
func FormatPairingURI(p PairingPayload) (string, error) {
	if p.Version == 0 {
		p.Version = CompanionProtocolVersion
	}
	if p.Port == 0 {
		p.Port = DefaultCompanionPort
	}
	if err := validateHost(p.Host); err != nil {
		return "", err
	}
	if p.Port < 1 || p.Port > 65535 {
		return "", fmt.Errorf("discovery: invalid port %d", p.Port)
	}
	if p.TLS {
		if _, err := ValidateFingerprint(p.TLSFingerprint); err != nil {
			return "", err
		}
	}
	if p.Code == "" || !isSafeToken(p.Code) {
		return "", errors.New("discovery: invalid pairing code")
	}
	if p.TailscaleHost != "" {
		if err := validateHost(p.TailscaleHost); err != nil {
			return "", err
		}
	}

	q := url.Values{}
	q.Set("v", strconv.Itoa(p.Version))
	q.Set("host", p.Host)
	q.Set("port", strconv.Itoa(p.Port))
	if p.TLS {
		q.Set("tls", "1")
	} else {
		q.Set("tls", "0")
	}
	if p.TLSFingerprint != "" {
		q.Set("fp", p.TLSFingerprint)
	}
	q.Set("code", p.Code)
	if p.Name != "" {
		q.Set("name", p.Name)
	}
	if p.TailscaleHost != "" {
		q.Set("ts", p.TailscaleHost)
	}
	if p.RelayURL != "" {
		if err := ValidateRelayURL(p.RelayURL); err != nil {
			return "", err
		}
		q.Set("relay", strings.TrimRight(strings.TrimSpace(p.RelayURL), "/"))
	}
	if p.HostKey != "" {
		pub, err := relaytransport.ParseKey(p.HostKey)
		if err != nil {
			return "", fmt.Errorf("discovery: invalid host_key: %w", err)
		}
		q.Set("host_key", relaytransport.EncodeKey(pub))
	}
	formatted := (&url.URL{
		Scheme:   PairingScheme,
		Host:     PairingHost,
		RawQuery: q.Encode(),
	}).String()
	if len(formatted) > MaxPairingURILength {
		return "", fmt.Errorf("discovery: formatted pairing URI length %d exceeds max %d bytes", len(formatted), MaxPairingURILength)
	}
	return formatted, nil
}

func containsUnsafeChars(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == '\u2028' || r == '\u2029' || r == '\uFEFF' {
			return true
		}
		if r == '\u200E' || r == '\u200F' || r == '\u061C' ||
			(r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') {
			return true
		}
	}
	return false
}

func parsePairingURIEnvelope(raw string) (string, error) {
	if len(raw) > MaxPairingURILength {
		return "", errors.New("discovery: pairing URI exceeds maximum length")
	}
	if containsUnsafeChars(raw) {
		return "", errors.New("discovery: pairing URI contains unsafe or control characters")
	}
	trimmed := strings.Trim(raw, " ")
	if trimmed == "" {
		return "", errors.New("discovery: empty pairing URI")
	}
	if strings.ContainsRune(trimmed, '#') {
		return "", errors.New("discovery: pairing URI must not contain a fragment")
	}
	schemeSep := strings.Index(trimmed, "://")
	if schemeSep <= 0 {
		return "", errors.New("discovery: invalid pairing URI scheme")
	}
	scheme := trimmed[:schemeSep]
	if !strings.EqualFold(scheme, PairingScheme) && !strings.EqualFold(scheme, LegacyPairingScheme) {
		return "", fmt.Errorf("discovery: unsupported pairing scheme %q", scheme)
	}
	afterScheme := trimmed[schemeSep+3:]
	queryIdx := strings.IndexByte(afterScheme, '?')
	if queryIdx < 0 {
		return "", errors.New("discovery: pairing URI missing query parameters")
	}
	authorityAndPath := afterScheme[:queryIdx]
	if strings.ContainsAny(authorityAndPath, "@:\\") {
		return "", errors.New("discovery: pairing URI must not contain userinfo, port, or backslash")
	}
	hostPart, pathPart, hasSlash := strings.Cut(authorityAndPath, "/")
	if !strings.EqualFold(hostPart, PairingHost) || (hasSlash && pathPart != "") {
		return "", fmt.Errorf("discovery: invalid pairing URI target %q", authorityAndPath)
	}
	rawQuery := afterScheme[queryIdx+1:]
	if rawQuery == "" {
		return "", errors.New("discovery: pairing URI missing query parameters")
	}
	return rawQuery, nil
}

func parseStrictPairQuery(rawQuery string) (map[string]string, error) {
	if rawQuery == "" {
		return nil, errors.New("discovery: empty pairing URI query")
	}
	parts := strings.Split(rawQuery, "&")
	if len(parts) == 0 || len(parts) > maxPairingQueryParams {
		return nil, errors.New("discovery: too many pairing URI query parameters")
	}
	out := make(map[string]string, len(parts))
	seenLower := make(map[string]struct{}, len(parts))
	for _, part := range parts {
		if part == "" {
			return nil, errors.New("discovery: malformed empty query segment in pairing URI")
		}
		if strings.ContainsRune(part, ';') {
			return nil, errors.New("discovery: semicolon not permitted in pairing URI query")
		}
		rawKey, rawVal, _ := strings.Cut(part, "=")
		key, err := decodeStrictQueryComponent(rawKey)
		if err != nil {
			return nil, fmt.Errorf("discovery: invalid query parameter key: %w", err)
		}
		val, err := decodeStrictQueryComponent(rawVal)
		if err != nil {
			return nil, fmt.Errorf("discovery: invalid query parameter value: %w", err)
		}
		maxValBytes := maxPairingQueryValueBytes
		if key == "d" {
			maxValBytes = maxPairingRelayDataValueBytes
		}
		if key == "" || len(key) > maxPairingQueryKeyBytes || len(val) > maxValBytes {
			return nil, errors.New("discovery: query parameter length out of bounds")
		}
		if containsUnsafeChars(key) || containsUnsafeChars(val) {
			return nil, errors.New("discovery: unsafe characters in pairing URI query")
		}
		lowerKey := strings.ToLower(key)
		if _, dup := seenLower[lowerKey]; dup {
			return nil, fmt.Errorf("discovery: duplicate or case-colliding query parameter %q", key)
		}
		seenLower[lowerKey] = struct{}{}
		out[key] = val
	}
	return out, nil
}

func decodeStrictQueryComponent(raw string) (string, error) {
	decoded, err := url.QueryUnescape(raw)
	if err != nil {
		return "", err
	}
	if !utf8.ValidString(decoded) {
		return "", errors.New("invalid UTF-8 in percent-encoded query component")
	}
	return decoded, nil
}

func decodeStrictBase64URL(raw string) ([]byte, error) {
	if raw == "" {
		return nil, errors.New("empty base64url payload")
	}
	padIdx := -1
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '-' || b == '_' {
			if padIdx >= 0 {
				return nil, errors.New("base64url padding character must only appear at end")
			}
			continue
		}
		if b == '=' {
			if padIdx < 0 {
				padIdx = i
			}
			continue
		}
		return nil, fmt.Errorf("invalid base64url character %q", b)
	}
	if padIdx >= 0 {
		if len(raw)%4 != 0 {
			return nil, errors.New("padded base64url length must be a multiple of 4")
		}
		padCount := len(raw) - padIdx
		if padCount < 1 || padCount > 2 {
			return nil, errors.New("invalid base64url padding length")
		}
		return base64.URLEncoding.DecodeString(raw)
	}
	if len(raw)%4 == 1 {
		return nil, errors.New("invalid unpadded base64url length")
	}
	return base64.RawURLEncoding.DecodeString(raw)
}

func validateIPv6Host(h string) error {
	if h == "" || len(h) > 253 {
		return errors.New("IPv6 host must be 1..253 chars")
	}
	if containsUnsafeChars(h) || strings.ContainsAny(h, " \t\r\n/@?#\\[]%") {
		return errors.New("IPv6 host contains forbidden characters")
	}
	ip := net.ParseIP(h)
	if ip == nil || !strings.Contains(h, ":") {
		return errors.New("invalid IPv6 literal")
	}
	return nil
}

func validateNonIPv6Host(h string) error {
	if h == "" || len(h) > 253 {
		return errors.New("host must be 1..253 chars")
	}
	if containsUnsafeChars(h) || strings.ContainsAny(h, " \t\r\n/@?#\\:[]") {
		return errors.New("host contains forbidden characters")
	}
	if ip := net.ParseIP(h); ip != nil {
		return nil
	}
	trimmed := strings.TrimSuffix(h, ".")
	if trimmed == "" {
		return errors.New("invalid empty DNS host")
	}
	labels := strings.Split(trimmed, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return errors.New("invalid DNS label length")
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return errors.New("DNS label cannot start or end with hyphen")
		}
		for i := 0; i < len(label); i++ {
			ch := label[i]
			ok := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-'
			if !ok {
				return fmt.Errorf("invalid character %q in host", ch)
			}
		}
	}
	return nil
}

func validateHost(h string) error {
	if h == "" || len(h) > 253 {
		return errors.New("host must be 1..253 chars")
	}
	if containsUnsafeChars(h) || strings.ContainsAny(h, " \t\r\n/@?#\\[]") {
		return errors.New("host contains forbidden characters")
	}
	if strings.Contains(h, ":") {
		return validateIPv6Host(h)
	}
	return validateNonIPv6Host(h)
}

func isSafeToken(s string) bool {
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch <= 0x20 || ch >= 0x7f {
			return false
		}
	}
	return true
}

// truncateUTF8Bytes returns the longest valid UTF-8 prefix of s whose byte
// length does not exceed maxBytes, stopping cleanly on a rune boundary.
func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	if len(s) <= maxBytes {
		return s
	}
	end := 0
	for i, r := range s {
		n := utf8.RuneLen(r)
		if i+n > maxBytes {
			break
		}
		end = i + n
	}
	return s[:end]
}
