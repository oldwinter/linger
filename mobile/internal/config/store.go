// Package config stores saved host profiles, app preferences, and credential
// secrets through injectable storage backends.
package config

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const (
	prefsHostsKey    = "linger.hosts.v1"
	prefsAppKey      = "linger.preferences.v1"
	prefsRoomOrgsKey = "linger.room_orgs.v1"
	secretService    = "dev.oldwinter.lingerx.mobile"
)

// ErrSecretNotFound is returned when no secret is stored for a host.
var ErrSecretNotFound = errors.New("config: secret not found")

// HostMode distinguishes Companion Gateway hosts from direct TeamHub logins.
type HostMode string

const (
	// HostModeCompanion authenticates with a per-device Bearer token to Desktop's Companion Gateway.
	HostModeCompanion HostMode = "companion"
	// HostModeDirect authenticates directly to TeamHub with a session cookie.
	HostModeDirect HostMode = "direct"
	// HostModeRelay authenticates via Noise_XK directly to TeamHub Mobile Gateway (LAN/Tailscale/apps/relay).
	HostModeRelay HostMode = "relay"
)

// RoutePreference controls transport selection for a saved host.
const (
	RoutePreferenceAuto           = "auto"
	RoutePreferenceLAN            = "lan"
	RoutePreferenceTailscale      = "tailscale"
	RoutePreferenceVPN            = "vpn"
	RoutePreferenceVirtualLANOnly = "virtual_lan_only"
	RoutePreferenceSkipVirtualLAN = "skip_virtual_lan"
	RoutePreferenceRelay          = "relay"
)

// ThemePreference controls whether the app follows the OS theme or forces Light/Dark.
type ThemePreference string

const (
	ThemeSystem ThemePreference = "system"
	ThemeLight  ThemePreference = "light"
	ThemeDark   ThemePreference = "dark"
)

// HostProfile describes one saved Desktop Companion, Direct TeamHub, or Noise_XK Relay host.
type HostProfile struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Mode         HostMode `json:"mode"`
	PrimaryURL   string   `json:"primary_url"`
	TailscaleURL string   `json:"tailscale_url,omitempty"`
	// Older profiles mixed the primary URL and discovered fallbacks without
	// provenance. Keep them on disk and suppress retired defaults at dial time.
	ManualRelayURL        string              `json:"manual_relay_url,omitempty"`
	RelayListKnown        bool                `json:"relay_list_known,omitempty"`
	RelayURL              string              `json:"relay_url,omitempty"`
	RelayURLs             []string            `json:"relay_urls,omitempty"`
	RelaySPKIPins         map[string][]string `json:"relay_spki_pins,omitempty"`
	RelayStaticPublicKeys map[string]string   `json:"relay_static_public_keys,omitempty"`
	LANNoiseURLs          []string            `json:"lan_noise_urls,omitempty"`
	VPNNoiseURLs          []string            `json:"vpn_noise_urls,omitempty"`
	HostPublicKey         string              `json:"host_public_key,omitempty"`
	RelayHostID           string              `json:"relay_host_id,omitempty"`
	PhoneID               string              `json:"phone_id,omitempty"`
	PreferredRoute        string              `json:"preferred_route,omitempty"`
	PushServiceURL        string              `json:"push_service_url,omitempty"`
	PushEnabled           bool                `json:"push_enabled,omitempty"`
	PushReplies           *bool               `json:"push_replies,omitempty"`
	PushDecisions         *bool               `json:"push_decisions,omitempty"`
	PushWhenActive        bool                `json:"push_when_active,omitempty"`
	TLS                   bool                `json:"tls"`
	TLSFingerprint        string              `json:"tls_fingerprint,omitempty"`
	AllowPlainHTTP        bool                `json:"allow_plain_http,omitempty"`
	DeviceID              string              `json:"device_id,omitempty"`
	TenantID              string              `json:"tenant_id,omitempty"`
	SessionMode           string              `json:"session_mode,omitempty"`
	DesktopVersion        string              `json:"desktop_version,omitempty"`
	AccountID             string              `json:"account_id,omitempty"`
	AccountEmail          string              `json:"account_email,omitempty"`
	AddedAt               time.Time           `json:"added_at"`
	LastConnectedAt       time.Time           `json:"last_connected_at,omitempty"`
	LastRTTMs             int                 `json:"last_rtt_ms,omitempty"`
}

// HasRelayConfig reports whether this host has a pinned computer static public
// key and at least one Noise_XK Relay, direct LAN, or virtual LAN endpoint.
func (h HostProfile) HasRelayConfig() bool {
	if strings.TrimSpace(h.HostPublicKey) == "" {
		return false
	}
	return len(h.EffectiveRelayURLs()) > 0 || len(h.LANNoiseURLs) > 0 || len(h.VPNNoiseURLs) > 0
}

// EffectiveRelayURLs returns all unique configured relay URLs with RelayURL first.
func (h HostProfile) EffectiveRelayURLs() []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(raw string) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" || (!h.RelayListKnown && trimmed != h.ManualRelayURL && relaytransport.RetiredOrigin(trimmed)) {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	add(h.ManualRelayURL)
	add(h.RelayURL)
	for _, u := range h.RelayURLs {
		add(u)
	}
	return out
}

// EffectivePreferredRoute returns the normalized route preference ("auto",
// "lan", "tailscale", or "relay").
func (h HostProfile) EffectivePreferredRoute() string {
	return NormalizeRoutePreference(h.PreferredRoute)
}

// PushRepliesEnabled reports whether reply push alerts are enabled (default true).
func (h HostProfile) PushRepliesEnabled() bool {
	if h.PushReplies == nil {
		return true
	}
	return *h.PushReplies
}

// PushDecisionsEnabled reports whether approval/blocked-terminal push alerts
// are enabled (default true).
func (h HostProfile) PushDecisionsEnabled() bool {
	if h.PushDecisions == nil {
		return true
	}
	return *h.PushDecisions
}

// NormalizeRoutePreference maps raw route preference strings onto valid values.
func NormalizeRoutePreference(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case RoutePreferenceLAN:
		return RoutePreferenceLAN
	case RoutePreferenceTailscale:
		return RoutePreferenceTailscale
	case RoutePreferenceVPN:
		return RoutePreferenceVPN
	case RoutePreferenceVirtualLANOnly, "tailscale_vpn", "overlay":
		return RoutePreferenceVirtualLANOnly
	case RoutePreferenceSkipVirtualLAN, "skip_vpn":
		return RoutePreferenceSkipVirtualLAN
	case RoutePreferenceRelay:
		return RoutePreferenceRelay
	default:
		return RoutePreferenceAuto
	}
}

// AppPreferences stores user-level mobile client settings.
type AppPreferences struct {
	Theme               ThemePreference       `json:"theme"`
	Language            LanguagePreference    `json:"language"`
	BiometricLock       bool                  `json:"biometric_lock"`
	CompactMode         bool                  `json:"compact_mode"`
	HapticsDisabled     bool                  `json:"haptics_disabled,omitempty"`
	ComposerReturnSends bool                  `json:"composer_return_sends,omitempty"`
	ActiveHostID        string                `json:"active_host_id,omitempty"`
	EdgeAI              EdgeAIPreferences     `json:"edge_ai,omitempty"`
	Updates             UpdatePreferences     `json:"updates,omitempty"`
	WorldRadio          WorldRadioPreferences `json:"world_radio,omitempty"`
}

// Clone returns a deep copy of AppPreferences including nested slices.
func (p AppPreferences) Clone() AppPreferences {
	p.WorldRadio = p.WorldRadio.Clone()
	return p
}

// Equal reports deep equality between two AppPreferences values.
func (p AppPreferences) Equal(other AppPreferences) bool {
	return p.Theme == other.Theme &&
		p.Language == other.Language &&
		p.BiometricLock == other.BiometricLock &&
		p.CompactMode == other.CompactMode &&
		p.HapticsDisabled == other.HapticsDisabled &&
		p.ComposerReturnSends == other.ComposerReturnSends &&
		p.ActiveHostID == other.ActiveHostID &&
		p.EdgeAI == other.EdgeAI &&
		p.Updates == other.Updates &&
		p.WorldRadio.Equal(other.WorldRadio)
}

// HapticsEnabled reports whether tactile haptic feedback is enabled (on by default).
func (p AppPreferences) HapticsEnabled() bool {
	return !p.HapticsDisabled
}

// PreferencesBackend persists non-secret JSON values by key.
type PreferencesBackend interface {
	Get(key string, v any) bool
	Set(key string, v any) error
	Delete(key string) error
}

// SecretsBackend persists sensitive tokens and cookies by key.
type SecretsBackend interface {
	Get(key string) ([]byte, error)
	Set(key string, value []byte) error
	Delete(key string) error
}

// FilePreferencesBackend stores preferences in a dedicated JSON file (used for
// desktop preview --data-dir isolation and tests).
type FilePreferencesBackend struct {
	mu     sync.Mutex
	path   string
	loaded bool
	values map[string]json.RawMessage
}

// NewFilePreferencesBackend creates a file-backed preferences store at path.
func NewFilePreferencesBackend(path string) *FilePreferencesBackend {
	return &FilePreferencesBackend{path: path}
}

func (f *FilePreferencesBackend) loadLocked() {
	if f.loaded {
		return
	}
	f.loaded = true
	f.values = map[string]json.RawMessage{}
	data, err := os.ReadFile(f.path)
	if err == nil {
		_ = json.Unmarshal(data, &f.values)
	}
}

func (f *FilePreferencesBackend) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	data, err := json.MarshalIndent(f.values, "", "  ")
	if err != nil {
		return err
	}
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, f.path)
}

func (f *FilePreferencesBackend) Get(key string, v any) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	raw, ok := f.values[key]
	if !ok {
		return false
	}
	return json.Unmarshal(raw, v) == nil
}

func (f *FilePreferencesBackend) Set(key string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	old, existed := f.values[key]
	f.values[key] = raw
	if err := f.saveLocked(); err != nil {
		if existed {
			f.values[key] = old
		} else {
			delete(f.values, key)
		}
		return err
	}
	return nil
}

func (f *FilePreferencesBackend) Delete(key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	old, existed := f.values[key]
	delete(f.values, key)
	if err := f.saveLocked(); err != nil {
		if existed {
			f.values[key] = old
		}
		return err
	}
	return nil
}

// FileSecretsBackend stores secrets in a mode-0600 file inside an explicit
// preview or test data directory. Never used when an OS keychain is expected.
type FileSecretsBackend struct {
	mu     sync.Mutex
	path   string
	loaded bool
	values map[string]string
}

// NewFileSecretsBackend creates a mode-0600 file-backed secrets store at path.
func NewFileSecretsBackend(path string) *FileSecretsBackend {
	return &FileSecretsBackend{path: path}
}

func (f *FileSecretsBackend) loadLocked() {
	if f.loaded {
		return
	}
	f.loaded = true
	f.values = map[string]string{}
	data, err := os.ReadFile(f.path)
	if err == nil {
		_ = json.Unmarshal(data, &f.values)
	}
}

func (f *FileSecretsBackend) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	data, err := json.MarshalIndent(f.values, "", "  ")
	if err != nil {
		return err
	}
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, f.path)
}

func (f *FileSecretsBackend) Get(key string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	v, ok := f.values[key]
	if !ok {
		return nil, ErrSecretNotFound
	}
	return []byte(v), nil
}

func (f *FileSecretsBackend) Set(key string, value []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	f.values[key] = string(value)
	return f.saveLocked()
}

func (f *FileSecretsBackend) Delete(key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadLocked()
	delete(f.values, key)
	return f.saveLocked()
}

// MemoryPreferencesBackend is an in-memory PreferencesBackend for unit tests.
type MemoryPreferencesBackend struct {
	mu     sync.Mutex
	values map[string]json.RawMessage
}

func NewMemoryPreferencesBackend() *MemoryPreferencesBackend {
	return &MemoryPreferencesBackend{values: map[string]json.RawMessage{}}
}

func (m *MemoryPreferencesBackend) Get(key string, v any) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	raw, ok := m.values[key]
	if !ok {
		return false
	}
	return json.Unmarshal(raw, v) == nil
}

func (m *MemoryPreferencesBackend) Set(key string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.values[key] = raw
	return nil
}

func (m *MemoryPreferencesBackend) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.values, key)
	return nil
}

// MemorySecretsBackend is an in-memory SecretsBackend for unit tests.
type MemorySecretsBackend struct {
	mu     sync.Mutex
	values map[string][]byte
}

func NewMemorySecretsBackend() *MemorySecretsBackend {
	return &MemorySecretsBackend{values: map[string][]byte{}}
}

func (m *MemorySecretsBackend) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.values[key]
	if !ok {
		return nil, ErrSecretNotFound
	}
	return slices.Clone(v), nil
}

func (m *MemorySecretsBackend) Set(key string, value []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.values[key] = slices.Clone(value)
	return nil
}

func (m *MemorySecretsBackend) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.values, key)
	return nil
}

// storedHostProfile wraps HostProfile in linger.hosts.v1 with its internal
// HMAC workspace proof so atomic host rotations commit profile metadata and
// rebound proofs together in one PreferencesBackend write without exposing
// WorkspaceProof on HostProfile DTOs.
type storedHostProfile struct {
	HostProfile
	WorkspaceProof         []byte `json:"workspace_proof,omitempty"`
	WorkspaceProofMigrated bool   `json:"workspace_proof_migrated,omitempty"`
}

// Store manages saved HostProfiles, AppPreferences, and host secrets.
type Store struct {
	mu                     sync.RWMutex
	prefs                  PreferencesBackend
	secrets                SecretsBackend
	hosts                  []HostProfile
	workspaceProofs        map[string][]byte
	workspaceProofMigrated map[string]bool
	app                    AppPreferences
	roomOrgs               map[string]RoomSidebarOrganization
}

// NewStore creates a Store backed by prefs and secrets and loads existing data.
func NewStore(prefs PreferencesBackend, secrets SecretsBackend) *Store {
	if prefs == nil {
		prefs = defaultPreferencesBackend()
	}
	if secrets == nil {
		secrets = defaultSecretsBackend()
	}
	s := &Store{
		prefs:                  prefs,
		secrets:                secrets,
		workspaceProofs:        map[string][]byte{},
		workspaceProofMigrated: map[string]bool{},
		app:                    AppPreferences{Theme: ThemeSystem, Language: LanguageSystem},
		roomOrgs:               map[string]RoomSidebarOrganization{},
	}
	s.Load()
	return s
}

func cloneWorkspaceProofs(in map[string][]byte) map[string][]byte {
	out := make(map[string][]byte, len(in))
	for k, v := range in {
		if len(v) > 0 {
			out[k] = append([]byte(nil), v...)
		}
	}
	return out
}

func cloneWorkspaceProofMigrated(in map[string]bool) map[string]bool {
	out := make(map[string]bool, len(in))
	for k, v := range in {
		if v {
			out[k] = true
		}
	}
	return out
}

func (s *Store) persistHostsLocked(hosts []HostProfile, proofs map[string][]byte, migrated map[string]bool) error {
	records := make([]storedHostProfile, len(hosts))
	for i, h := range hosts {
		rec := storedHostProfile{HostProfile: h}
		if proof := proofs[h.ID]; len(proof) > 0 {
			rec.WorkspaceProof = append([]byte(nil), proof...)
			rec.WorkspaceProofMigrated = true
		} else if migrated[h.ID] {
			rec.WorkspaceProofMigrated = true
		}
		records[i] = rec
	}
	return s.prefs.Set(prefsHostsKey, records)
}

// Load reloads hosts and preferences from the underlying backend.
func (s *Store) Load() {
	s.mu.Lock()
	defer s.mu.Unlock()

	var stored []storedHostProfile
	if s.prefs.Get(prefsHostsKey, &stored) {
		hosts := make([]HostProfile, len(stored))
		proofs := make(map[string][]byte, len(stored))
		migrated := make(map[string]bool, len(stored))
		for i := range stored {
			h := stored[i].HostProfile
			normalizeLoadedHostRelayMaps(&h)
			hosts[i] = h
			if len(stored[i].WorkspaceProof) > 0 {
				proofs[h.ID] = append([]byte(nil), stored[i].WorkspaceProof...)
				migrated[h.ID] = true
			} else if stored[i].WorkspaceProofMigrated {
				migrated[h.ID] = true
			}
		}
		s.hosts = hosts
		s.workspaceProofs = proofs
		s.workspaceProofMigrated = migrated
	} else {
		s.hosts = nil
		s.workspaceProofs = map[string][]byte{}
		s.workspaceProofMigrated = map[string]bool{}
	}

	saved := storedPreferences{AppPreferences: AppPreferences{Theme: ThemeSystem, Language: LanguageSystem}}
	found := s.prefs.Get(prefsAppKey, &saved)
	app := saved.AppPreferences
	// Older releases persisted an automatic fallback indistinguishably
	// from an explicit selection. Require one deliberate choice on upgrade.
	if app.ActiveHostID != saved.SelectedHostID || (app.ActiveHostID != "" && !s.PairingComplete(app.ActiveHostID)) {
		app.ActiveHostID = ""
	}
	if found {
		app.Theme = NormalizeThemePreference(string(app.Theme))
		app.Language = NormalizeLanguagePreference(string(app.Language))
		if app.EdgeAI != (EdgeAIPreferences{}) {
			app.EdgeAI = NormalizeEdgeAIPreferences(app.EdgeAI)
		}
		app.Updates = NormalizeUpdatePreferences(app.Updates)
		if !app.WorldRadio.IsZero() {
			app.WorldRadio = NormalizeWorldRadioPreferences(app.WorldRadio)
		}
	}
	s.app = app.Clone()

	orgs := map[string]RoomSidebarOrganization{}
	var rawOrgs map[string]json.RawMessage
	if s.prefs.Get(prefsRoomOrgsKey, &rawOrgs) && len(rawOrgs) > 0 {
		for rawKey, rawVal := range rawOrgs {
			key := strings.TrimSpace(rawKey)
			if key == "" {
				continue
			}
			norm := ParseRoomSidebarOrganizationJSON(rawVal)
			if !IsDefaultRoomSidebarOrganization(norm) {
				orgs[key] = norm
			}
		}
	}
	s.roomOrgs = orgs
}

func normalizeLoadedHostRelayMaps(h *HostProfile) {
	if len(h.RelaySPKIPins) > 0 {
		if normalized, err := relaytransport.NormalizeRelaySPKIPinsMap(h.RelaySPKIPins); err == nil && len(normalized) > 0 {
			h.RelaySPKIPins = normalized
		}
	}
	if len(h.RelayStaticPublicKeys) > 0 {
		if normalized, err := relaytransport.NormalizeRelayStaticPublicKeysMap(h.RelayStaticPublicKeys); err == nil && len(normalized) > 0 {
			h.RelayStaticPublicKeys = normalized
		}
	}
}

func cloneHostProfile(h HostProfile) HostProfile {
	if len(h.RelayURLs) > 0 {
		h.RelayURLs = append([]string(nil), h.RelayURLs...)
	}
	if len(h.LANNoiseURLs) > 0 {
		h.LANNoiseURLs = append([]string(nil), h.LANNoiseURLs...)
	}
	if len(h.VPNNoiseURLs) > 0 {
		h.VPNNoiseURLs = append([]string(nil), h.VPNNoiseURLs...)
	}
	if h.RelaySPKIPins != nil {
		pins := make(map[string][]string, len(h.RelaySPKIPins))
		for k, v := range h.RelaySPKIPins {
			pins[k] = append([]string(nil), v...)
		}
		h.RelaySPKIPins = pins
	}
	if h.RelayStaticPublicKeys != nil {
		keys := make(map[string]string, len(h.RelayStaticPublicKeys))
		for k, v := range h.RelayStaticPublicKeys {
			keys[k] = v
		}
		h.RelayStaticPublicKeys = keys
	}
	return h
}

// Hosts returns a copy of all saved host profiles.
func (s *Store) Hosts() []HostProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]HostProfile, len(s.hosts))
	for i, h := range s.hosts {
		out[i] = cloneHostProfile(h)
	}
	return out
}

// Host returns a saved host profile by ID.
func (s *Store) Host(id string) (HostProfile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, h := range s.hosts {
		if h.ID == id {
			return cloneHostProfile(h), true
		}
	}
	return HostProfile{}, false
}

// ActiveHost returns the currently active host profile, if any.
func (s *Store) ActiveHost() (HostProfile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.app.ActiveHostID == "" {
		return HostProfile{}, false
	}
	for _, h := range s.hosts {
		if h.ID == s.app.ActiveHostID {
			return cloneHostProfile(h), true
		}
	}
	return HostProfile{}, false
}

// UpsertHost inserts or updates a host profile by ID.
func (s *Store) UpsertHost(profile HostProfile) error {
	profile.ID = strings.TrimSpace(profile.ID)
	profile.PrimaryURL = strings.TrimRight(strings.TrimSpace(profile.PrimaryURL), "/")
	profile.TailscaleURL = strings.TrimRight(strings.TrimSpace(profile.TailscaleURL), "/")
	profile.RelayURL = strings.TrimRight(strings.TrimSpace(profile.RelayURL), "/")
	profile.HostPublicKey = strings.TrimSpace(profile.HostPublicKey)
	profile.PushServiceURL = strings.TrimRight(strings.TrimSpace(profile.PushServiceURL), "/")
	if profile.PreferredRoute != "" {
		profile.PreferredRoute = NormalizeRoutePreference(profile.PreferredRoute)
	}
	if len(profile.RelayURLs) > 0 {
		profile.RelayURLs = normalizeURLSlice(profile.RelayURLs)
		if profile.RelayURL == "" && len(profile.RelayURLs) > 0 {
			profile.RelayURL = profile.RelayURLs[0]
		}
	}
	if len(profile.LANNoiseURLs) > 0 {
		profile.LANNoiseURLs = normalizeURLSlice(profile.LANNoiseURLs)
	}
	if len(profile.VPNNoiseURLs) > 0 {
		profile.VPNNoiseURLs = normalizeURLSlice(profile.VPNNoiseURLs)
	}
	if profile.ID == "" {
		return errors.New("config: host ID is required")
	}
	if profile.PrimaryURL == "" && !profile.HasRelayConfig() {
		return errors.New("config: primary URL or relay configuration is required")
	}
	if profile.Mode == "" {
		if profile.PrimaryURL == "" && profile.HasRelayConfig() {
			profile.Mode = HostModeRelay
		} else {
			profile.Mode = HostModeCompanion
		}
	}
	if profile.Name == "" {
		profile.Name = profile.ID
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	hosts := slices.Clone(s.hosts)
	nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
	nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
	updated := false
	for i := range hosts {
		if s.hosts[i].ID == profile.ID {
			if profile.AddedAt.IsZero() {
				profile.AddedAt = s.hosts[i].AddedAt
			}
			if workspaceBindingChanged(s.hosts[i], profile) {
				delete(nextProofs, profile.ID)
				nextMigrated[profile.ID] = true
			}
			hosts[i] = cloneHostProfile(profile)
			updated = true
			break
		}
	}
	if !updated {
		if profile.AddedAt.IsZero() {
			profile.AddedAt = time.Now().UTC()
		}
		hosts = append(hosts, cloneHostProfile(profile))
	}
	if err := s.persistHostsLocked(hosts, nextProofs, nextMigrated); err != nil {
		return err
	}
	s.hosts = hosts
	s.workspaceProofs = nextProofs
	s.workspaceProofMigrated = nextMigrated
	return nil
}

// UpdateHostRTT atomically updates LastRTTMs on an existing host profile without
// overwriting concurrent metadata edits or resurrecting a removed host.
func (s *Store) UpdateHostRTT(id string, rttMs int) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			candidate.LastRTTMs = rttMs
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostMeta atomically updates a saved host's display name and Tailscale
// failover URL without overwriting concurrent RTT updates or resurrecting a removed host.
func (s *Store) UpdateHostMeta(id, name, tailscaleURL string) (bool, error) {
	name = strings.TrimSpace(name)
	tailscaleURL = strings.TrimRight(strings.TrimSpace(tailscaleURL), "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			candidate.Name = name
			candidate.TailscaleURL = tailscaleURL
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateActiveHostIdentity records a verified account and tenant together. An
// authoritative empty tenant clears the previous offline selection. The
// boolean reports whether this host is still active, even on a no-op.
func (s *Store) UpdateActiveHostIdentity(id, accountID, tenantID string) (current bool, err error) {
	accountID = strings.TrimSpace(accountID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || id != s.app.ActiveHostID {
		return false, nil
	}
	for i := range s.hosts {
		if s.hosts[i].ID != id {
			continue
		}
		if accountID == "" {
			accountID = s.hosts[i].AccountID
		}
		if s.hosts[i].AccountID == accountID && s.hosts[i].TenantID == tenantID {
			return true, nil
		}
		candidate := cloneHostProfile(s.hosts[i])
		candidate.AccountID, candidate.TenantID = accountID, tenantID
		if err := s.commitHostMutationLocked(i, candidate); err != nil {
			return false, err
		}
		return true, nil
	}
	return false, nil
}

// RecordHostConnection updates only connection metrics. An activation can
// finish after a later identity refresh or a profile edit.
func (s *Store) RecordHostConnection(id string, rttMs int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			candidate.LastConnectedAt = time.Now().UTC()
			candidate.LastRTTMs = rttMs
			return s.commitHostMutationLocked(i, candidate)
		}
	}
	return nil
}

// HostRelayUpdate distinguishes omitted native form fields from explicit
// empty strings, which clear an override, clear a key or reset routing to auto.
type HostRelayUpdate struct {
	RelayURL       *string `json:"relay_url"`
	HostPublicKey  *string `json:"host_public_key"`
	PreferredRoute *string `json:"preferred_route"`
}

// UpdateHostRelayConfig applies only submitted fields under the store lock.
// A concurrently refreshed discovery list or route preference stays intact.
func (s *Store) UpdateHostRelayConfig(id string, update HostRelayUpdate) (bool, error) {
	var publicKey, relayHostID string
	if update.HostPublicKey != nil && strings.TrimSpace(*update.HostPublicKey) != "" {
		key, err := relaytransport.ParseKey(*update.HostPublicKey)
		if err != nil {
			return false, err
		}
		publicKey, relayHostID = relaytransport.EncodeKey(key), relaytransport.HostIDOf(key)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		h := s.hosts[i]
		if h.ID != id {
			continue
		}
		if update.RelayURL != nil {
			h.setManualRelayURL(*update.RelayURL)
		}
		nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
		nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
		if update.HostPublicKey != nil {
			if publicKey != "" {
				if err := s.ensureNoisePrivateKey(id); err != nil {
					return false, err
				}
			}
			if h.HostPublicKey != publicKey {
				// A different computer cannot inherit the old pairing proof.
				// Leave the original workspace and its pending messages intact.
				if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
					return false, err
				}
				delete(nextProofs, id)
				nextMigrated[id] = true
				h.AddedAt = time.Now().UTC()
				h.PhoneID, h.AccountID, h.AccountEmail, h.TenantID = "", "", "", ""
			}
			h.HostPublicKey, h.RelayHostID = publicKey, relayHostID
		}
		if update.PreferredRoute != nil {
			h.PreferredRoute = NormalizeRoutePreference(*update.PreferredRoute)
		}
		hosts := slices.Clone(s.hosts)
		hosts[i] = h
		if err := s.persistHostsLocked(hosts, nextProofs, nextMigrated); err != nil {
			return false, err
		}
		s.hosts = hosts
		s.workspaceProofs = nextProofs
		s.workspaceProofMigrated = nextMigrated
		return true, nil
	}
	return false, nil
}

// An unavailable key store must not silently replace an existing phone key.
func (s *Store) ensureNoisePrivateKey(id string) error {
	if _, err := s.LoadNoisePrivateKey(id); !errors.Is(err, ErrSecretNotFound) {
		return err
	}
	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		return err
	}
	return s.SaveNoisePrivateKey(id, kp.Private)
}

func (h *HostProfile) setManualRelayURL(raw string) {
	relayURL := strings.TrimRight(strings.TrimSpace(raw), "/")
	// An unchanged form must not pin a discovered fallback or promote
	// a previously suppressed built-in to a manual override.
	visible := ""
	if routes := h.EffectiveRelayURLs(); len(routes) > 0 {
		visible = routes[0]
	}
	if relayURL == visible {
		return
	}
	h.ManualRelayURL = relayURL
	h.RelayURL = relayURL
	if relayURL == "" {
		if routes := h.EffectiveRelayURLs(); len(routes) > 0 {
			h.RelayURL = routes[0]
		}
	}
}

// UpdateHostRoutePreference never promotes a stale cached URL to a manual choice.
func (s *Store) UpdateHostRoutePreference(id, route string) (bool, error) {
	return s.UpdateHostRelayConfig(id, HostRelayUpdate{PreferredRoute: &route})
}

// SetAdvertisedRelays replaces discovered routes while keeping a manual override.
func (h *HostProfile) SetAdvertisedRelays(urls []string) {
	if urls == nil {
		return
	}
	h.RelayListKnown = true
	h.RelayURLs = normalizeURLSlice(urls)
	h.RelayURL = h.ManualRelayURL
	if h.RelayURL == "" && len(h.RelayURLs) > 0 {
		h.RelayURL = h.RelayURLs[0]
	}
}

// HostRelayWelcomeUpdate groups all host metadata fields updated atomically
// from a Noise_XK Welcome payload in a single persisted write.
type HostRelayWelcomeUpdate struct {
	LANNoiseURLs          []string
	RelayURLs             []string
	VPNNoiseURLs          []string
	PhoneID               string
	RelayHostID           string
	RelaySPKIPins         map[string][]string
	RelayStaticPublicKeys map[string]string
	RebindWorkspaceProof  bool
	WorkspaceKey          CredentialBinding
}

func (s *Store) commitHostMutationLocked(idx int, candidate HostProfile) error {
	return s.commitHostAndProofMutationLocked(idx, candidate, s.workspaceProofs, s.workspaceProofMigrated)
}

func (s *Store) commitHostAndProofMutationLocked(
	idx int,
	candidate HostProfile,
	nextProofs map[string][]byte,
	nextMigrated map[string]bool,
) error {
	staged := make([]HostProfile, len(s.hosts))
	copy(staged, s.hosts)
	staged[idx] = candidate
	if err := s.persistHostsLocked(staged, nextProofs, nextMigrated); err != nil {
		return err
	}
	s.hosts[idx] = candidate
	s.workspaceProofs = nextProofs
	s.workspaceProofMigrated = nextMigrated
	return nil
}

func mergeHostRelaySPKIPins(h *HostProfile, normalized map[string][]string) {
	if len(normalized) == 0 {
		return
	}
	if h.RelaySPKIPins == nil {
		h.RelaySPKIPins = map[string][]string{}
	}
	for key, pins := range normalized {
		for existingKey := range h.RelaySPKIPins {
			if existingKey != key && relaytransport.NormalizeRelayEndpointKey(existingKey) == key {
				delete(h.RelaySPKIPins, existingKey)
			}
		}
		h.RelaySPKIPins[key] = append([]string(nil), pins...)
	}
}

func mergeHostRelayStaticPublicKeys(h *HostProfile, normalized map[string]string) {
	if len(normalized) == 0 {
		return
	}
	if h.RelayStaticPublicKeys == nil {
		h.RelayStaticPublicKeys = map[string]string{}
	}
	for key, staticKey := range normalized {
		for existingKey := range h.RelayStaticPublicKeys {
			if existingKey != key && relaytransport.NormalizeRelayEndpointKey(existingKey) == key {
				delete(h.RelayStaticPublicKeys, existingKey)
			}
		}
		h.RelayStaticPublicKeys[key] = staticKey
	}
}

// ApplyHostRelayWelcomeUpdate applies all Welcome-advertised host updates
// (SPKI pins, Noise static public keys, discovery URLs, PhoneID, and VPN Noise
// URLs) onto a cloned profile and persists them in a single PreferencesBackend
// write. In-memory state is swapped only after persistence succeeds.
func (s *Store) ApplyHostRelayWelcomeUpdate(id string, update HostRelayWelcomeUpdate) (bool, error) {
	var (
		normalizedPins map[string][]string
		normalizedKeys map[string]string
		err            error
	)
	if len(update.RelaySPKIPins) > 0 {
		normalizedPins, err = relaytransport.NormalizeRelaySPKIPinsMap(update.RelaySPKIPins)
		if err != nil {
			return false, err
		}
	}
	if len(update.RelayStaticPublicKeys) > 0 {
		normalizedKeys, err = relaytransport.NormalizeRelayStaticPublicKeysMap(update.RelayStaticPublicKeys)
		if err != nil {
			return false, err
		}
	}
	var normalizedVPN []string
	if update.VPNNoiseURLs != nil {
		normalizedVPN = normalizeURLSlice(update.VPNNoiseURLs)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			prevPhoneID := s.hosts[i].PhoneID
			candidate := cloneHostProfile(s.hosts[i])
			mergeHostRelaySPKIPins(&candidate, normalizedPins)
			mergeHostRelayStaticPublicKeys(&candidate, normalizedKeys)
			if len(update.LANNoiseURLs) > 0 {
				candidate.LANNoiseURLs = normalizeURLSlice(update.LANNoiseURLs)
			}
			candidate.SetAdvertisedRelays(update.RelayURLs)
			if strings.TrimSpace(update.PhoneID) != "" {
				candidate.PhoneID = strings.TrimSpace(update.PhoneID)
			}
			if strings.TrimSpace(update.RelayHostID) != "" {
				candidate.RelayHostID = strings.TrimSpace(update.RelayHostID)
			}
			if update.VPNNoiseURLs != nil {
				candidate.VPNNoiseURLs = normalizedVPN
			}
			nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
			nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
			if candidate.PhoneID != prevPhoneID {
				nextMigrated[id] = true
				if update.RebindWorkspaceProof {
					if proof := update.WorkspaceKey.proof(candidate); len(proof) > 0 {
						nextProofs[id] = proof
					} else {
						delete(nextProofs, id)
					}
				} else {
					delete(nextProofs, id)
				}
			}
			if err := s.commitHostAndProofMutationLocked(i, candidate, nextProofs, nextMigrated); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostRelayDiscovery updates dynamically advertised LAN Noise URLs, Relay
// URLs, PhoneID, and RelayHostID received from a Noise_XK welcome payload.
func (s *Store) UpdateHostRelayDiscovery(id string, lanNoiseURLs, relayURLs []string, phoneID, relayHostID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			prevPhoneID := s.hosts[i].PhoneID
			candidate := cloneHostProfile(s.hosts[i])
			if len(lanNoiseURLs) > 0 {
				candidate.LANNoiseURLs = normalizeURLSlice(lanNoiseURLs)
			}
			candidate.SetAdvertisedRelays(relayURLs)
			if strings.TrimSpace(phoneID) != "" {
				candidate.PhoneID = strings.TrimSpace(phoneID)
			}
			if strings.TrimSpace(relayHostID) != "" {
				candidate.RelayHostID = strings.TrimSpace(relayHostID)
			}
			nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
			nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
			if candidate.PhoneID != prevPhoneID {
				delete(nextProofs, id)
				nextMigrated[id] = true
			}
			if err := s.commitHostAndProofMutationLocked(i, candidate, nextProofs, nextMigrated); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostVPNNoiseURLs updates dynamically advertised virtual LAN direct
// Noise URLs received from a Noise_XK welcome payload. A nil slice indicates
// an older server that omitted the optional vpn field and leaves stored URLs
// unchanged; a non-nil empty slice clears stale virtual LAN endpoints.
func (s *Store) UpdateHostVPNNoiseURLs(id string, vpnNoiseURLs []string) (bool, error) {
	if vpnNoiseURLs == nil {
		return false, nil
	}
	normalized := normalizeURLSlice(vpnNoiseURLs)
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			if slices.Equal(s.hosts[i].VPNNoiseURLs, normalized) {
				return false, nil
			}
			candidate := cloneHostProfile(s.hosts[i])
			candidate.VPNNoiseURLs = normalized
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostRelaySPKIPins merges per-relay TLS SPKI pin lists advertised by a
// computer's pairing URI or Noise_XK welcome payload onto a saved host profile.
func (s *Store) UpdateHostRelaySPKIPins(id string, relayPins map[string][]string) (bool, error) {
	if len(relayPins) == 0 {
		return false, nil
	}
	normalized, err := relaytransport.NormalizeRelaySPKIPinsMap(relayPins)
	if err != nil {
		return false, err
	}
	if len(normalized) == 0 {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			mergeHostRelaySPKIPins(&candidate, normalized)
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostRelayStaticPublicKeys merges per-relay Ed25519 static identity
// public keys advertised by a pairing URI or Noise_XK welcome payload onto a
// saved host profile.
func (s *Store) UpdateHostRelayStaticPublicKeys(id string, relayKeys map[string]string) (bool, error) {
	if len(relayKeys) == 0 {
		return false, nil
	}
	normalized, err := relaytransport.NormalizeRelayStaticPublicKeysMap(relayKeys)
	if err != nil {
		return false, err
	}
	if len(normalized) == 0 {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			mergeHostRelayStaticPublicKeys(&candidate, normalized)
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

// UpdateHostPushSettings atomically updates push notification preferences and
// Push Service URL for a saved host.
func (s *Store) UpdateHostPushSettings(id string, enabled, replies, decisions, whenActive bool, serviceURL string) (bool, error) {
	normalizedURL, err := ValidatePushServiceURL(serviceURL)
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			r := replies
			d := decisions
			candidate.PushEnabled = enabled
			candidate.PushReplies = &r
			candidate.PushDecisions = &d
			candidate.PushWhenActive = whenActive
			if normalizedURL != "" {
				candidate.PushServiceURL = normalizedURL
			}
			if err := s.commitHostMutationLocked(i, candidate); err != nil {
				return false, err
			}
			return true, nil
		}
	}
	return false, nil
}

func normalizeURLSlice(in []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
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

// RemoveHost removes a host profile, clears active host if it matched, and deletes its secret.
func (s *Store) RemoveHost(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	filtered := make([]HostProfile, 0, len(s.hosts))
	for _, h := range s.hosts {
		if h.ID != id {
			filtered = append(filtered, h)
		}
	}
	// Delete any legacy workspace proof BEFORE deselecting or removing the host
	// record so a storage failure leaves the host intact for clean retry rather
	// than stranding an orphaned legacy proof on disk.
	if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
		return err
	}
	// Persist deselection before removing the host list entry. A crash between
	// writes can leave a saved, disconnected host, but must never select a
	// different account.
	if s.app.ActiveHostID == id {
		if err := s.setActiveHostLocked(""); err != nil {
			return err
		}
	}
	nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
	delete(nextProofs, id)
	nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
	delete(nextMigrated, id)
	if err := s.persistHostsLocked(filtered, nextProofs, nextMigrated); err != nil {
		return err
	}
	s.hosts = filtered
	s.workspaceProofs = nextProofs
	s.workspaceProofMigrated = nextMigrated
	hostOrgPrefix := "host:" + strings.TrimSpace(id)
	orgChanged := false
	for key := range s.roomOrgs {
		if key == hostOrgPrefix || strings.HasPrefix(key, hostOrgPrefix+":") {
			delete(s.roomOrgs, key)
			orgChanged = true
		}
	}
	if orgChanged {
		if len(s.roomOrgs) == 0 {
			_ = s.prefs.Delete(prefsRoomOrgsKey)
		} else {
			_ = s.prefs.Set(prefsRoomOrgsKey, s.roomOrgs)
		}
	}
	_ = s.secrets.Delete(secretKeyForHost(id))
	_ = s.secrets.Delete(noiseKeyForHost(id))
	_ = s.secrets.Delete(pushGrantKeyForHost(id))
	return nil
}

type storedPreferences struct {
	AppPreferences
	SelectedHostID string `json:"selected_host_id,omitempty"`
}

func (s *Store) persistPreferences(p AppPreferences) error {
	return s.prefs.Set(prefsAppKey, storedPreferences{AppPreferences: p, SelectedHostID: p.ActiveHostID})
}

// SetActiveHost sets the active host ID and persists preferences.
func (s *Store) SetActiveHost(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id != "" {
		found := false
		for _, h := range s.hosts {
			if h.ID == id {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("config: host %q not found", id)
		}
	}
	return s.setActiveHostLocked(id)
}
func (s *Store) setActiveHostLocked(id string) error {
	next := s.app
	next.ActiveHostID = id
	if err := s.persistPreferences(next); err != nil {
		return err
	}
	s.app = next
	return nil
}

// Preferences returns a copy of current app preferences.
func (s *Store) Preferences() AppPreferences {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.app.Clone()
}

// SetPreferences validates and persists app preferences.
func (s *Store) SetPreferences(p AppPreferences) error {
	p.Theme = NormalizeThemePreference(string(p.Theme))
	p.Language = NormalizeLanguagePreference(string(p.Language))
	if p.EdgeAI != (EdgeAIPreferences{}) {
		p.EdgeAI = NormalizeEdgeAIPreferences(p.EdgeAI)
	}
	p.Updates = NormalizeUpdatePreferences(p.Updates)
	if !p.WorldRadio.IsZero() {
		p.WorldRadio = NormalizeWorldRadioPreferences(p.WorldRadio)
	}
	cloned := p.Clone()
	s.mu.Lock()
	defer s.mu.Unlock()
	// Only explicit host selection may change the active host. Settings
	// round trips can arrive after an unpair or a different selection.
	cloned.ActiveHostID = s.app.ActiveHostID
	if err := s.persistPreferences(cloned); err != nil {
		return err
	}
	s.app = cloned
	return nil
}

// WorldRadioPreferences returns normalized World Radio preferences (with canonical defaults).
func (s *Store) WorldRadioPreferences() WorldRadioPreferences {
	s.mu.RLock()
	wr := s.app.WorldRadio.Clone()
	s.mu.RUnlock()
	return NormalizeWorldRadioPreferences(wr)
}

// UpdateWorldRadioPreferences atomically mutates, normalizes, and persists World Radio
// preferences without clobbering concurrent mutations to other AppPreferences fields.
func (s *Store) UpdateWorldRadioPreferences(mutate func(*WorldRadioPreferences) error) (WorldRadioPreferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current := NormalizeWorldRadioPreferences(s.app.WorldRadio)
	if mutate != nil {
		if err := mutate(&current); err != nil {
			return WorldRadioPreferences{}, err
		}
	}
	normalized := NormalizeWorldRadioPreferences(current)
	prev := s.app.WorldRadio
	s.app.WorldRadio = normalized.Clone()
	if err := s.persistPreferences(s.app); err != nil {
		s.app.WorldRadio = prev
		return WorldRadioPreferences{}, err
	}
	return normalized.Clone(), nil
}

// RoomSidebarOrganization returns the persisted Room sidebar organization for
// scopeKey along with whether a non-default entry exists.
func (s *Store) RoomSidebarOrganization(scopeKey string) (RoomSidebarOrganization, bool) {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return DefaultRoomSidebarOrganization(), false
	}
	s.mu.RLock()
	org, ok := s.roomOrgs[key]
	s.mu.RUnlock()
	if !ok {
		return DefaultRoomSidebarOrganization(), false
	}
	return CloneRoomSidebarOrganization(org), true
}

// SetRoomSidebarOrganization normalizes and persists the Room sidebar
// organization for scopeKey. Saving a default organization removes the scope entry.
func (s *Store) SetRoomSidebarOrganization(scopeKey string, org RoomSidebarOrganization) error {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return errors.New("config: room organization scope key is required")
	}
	norm := NormalizeRoomSidebarOrganization(org)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.roomOrgs == nil {
		s.roomOrgs = map[string]RoomSidebarOrganization{}
	}
	if IsDefaultRoomSidebarOrganization(norm) {
		delete(s.roomOrgs, key)
	} else {
		s.roomOrgs[key] = norm
	}
	if len(s.roomOrgs) == 0 {
		return s.prefs.Delete(prefsRoomOrgsKey)
	}
	return s.prefs.Set(prefsRoomOrgsKey, s.roomOrgs)
}

// DeleteRoomSidebarOrganization deletes the saved Room organization for scopeKey.
func (s *Store) DeleteRoomSidebarOrganization(scopeKey string) error {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.roomOrgs[key]; !ok {
		return nil
	}
	delete(s.roomOrgs, key)
	if len(s.roomOrgs) == 0 {
		return s.prefs.Delete(prefsRoomOrgsKey)
	}
	return s.prefs.Set(prefsRoomOrgsKey, s.roomOrgs)
}

// SaveSecret stores the auth secret (Companion Bearer token or Direct session cookie) for hostID.
func (s *Store) SaveSecret(hostID, secret string) error {
	if strings.TrimSpace(hostID) == "" {
		return errors.New("config: host ID is required for secret")
	}
	if secret == "" {
		return s.DeleteSecret(hostID)
	}
	return s.secrets.Set(secretKeyForHost(hostID), []byte(secret))
}

// LoadSecret loads the stored auth secret for hostID, or ErrSecretNotFound.
func (s *Store) LoadSecret(hostID string) (string, error) {
	if strings.TrimSpace(hostID) == "" {
		return "", ErrSecretNotFound
	}
	raw, err := s.secrets.Get(secretKeyForHost(hostID))
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// DeleteSecret removes the stored auth secret for hostID.
func (s *Store) DeleteSecret(hostID string) error {
	if strings.TrimSpace(hostID) == "" {
		return nil
	}
	return s.secrets.Delete(secretKeyForHost(hostID))
}

// SaveNoisePrivateKey stores the phone's 32-byte X25519 private key for hostID
// in the OS keychain / SecretsBackend (never in preferences JSON).
func (s *Store) SaveNoisePrivateKey(hostID string, privateKey []byte) error {
	if strings.TrimSpace(hostID) == "" {
		return errors.New("config: host ID is required for noise private key")
	}
	if len(privateKey) == 0 {
		return s.DeleteNoisePrivateKey(hostID)
	}
	if len(privateKey) != 32 {
		return fmt.Errorf("config: noise private key has %d bytes, want 32", len(privateKey))
	}
	encoded := base64.RawURLEncoding.EncodeToString(privateKey)
	return s.secrets.Set(noiseKeyForHost(hostID), []byte(encoded))
}

// LoadNoisePrivateKey loads the phone's 32-byte X25519 private key for hostID.
func (s *Store) LoadNoisePrivateKey(hostID string) ([]byte, error) {
	if strings.TrimSpace(hostID) == "" {
		return nil, ErrSecretNotFound
	}
	raw, err := s.secrets.Get(noiseKeyForHost(hostID))
	if err != nil {
		return nil, err
	}
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(decoded) != 32 {
		return nil, errors.New("config: corrupted noise private key")
	}
	return decoded, nil
}

// DeleteNoisePrivateKey deletes the phone's X25519 private key for hostID.
func (s *Store) DeleteNoisePrivateKey(hostID string) error {
	if strings.TrimSpace(hostID) == "" {
		return nil
	}
	return s.secrets.Delete(noiseKeyForHost(hostID))
}

// SavePushGrant stores the sealed Push Service grant for hostID in SecretsBackend.
func (s *Store) SavePushGrant(hostID, grant string) error {
	if strings.TrimSpace(hostID) == "" {
		return errors.New("config: host ID is required for push grant")
	}
	if strings.TrimSpace(grant) == "" {
		return s.DeletePushGrant(hostID)
	}
	return s.secrets.Set(pushGrantKeyForHost(hostID), []byte(strings.TrimSpace(grant)))
}

// LoadPushGrant loads the stored Push Service grant for hostID.
func (s *Store) LoadPushGrant(hostID string) (string, error) {
	if strings.TrimSpace(hostID) == "" {
		return "", ErrSecretNotFound
	}
	raw, err := s.secrets.Get(pushGrantKeyForHost(hostID))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

// DeletePushGrant removes the stored Push Service grant for hostID.
func (s *Store) DeletePushGrant(hostID string) error {
	if strings.TrimSpace(hostID) == "" {
		return nil
	}
	return s.secrets.Delete(pushGrantKeyForHost(hostID))
}

// SaveDevicePushToken stores the device's APNs/FCM/Expo push token in SecretsBackend.
func (s *Store) SaveDevicePushToken(token string) error {
	if strings.TrimSpace(token) == "" {
		return s.DeleteDevicePushToken()
	}
	return s.secrets.Set(devicePushTokenKey(), []byte(strings.TrimSpace(token)))
}

// LoadDevicePushToken loads the stored device push token, or ErrSecretNotFound.
func (s *Store) LoadDevicePushToken() (string, error) {
	raw, err := s.secrets.Get(devicePushTokenKey())
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

// DeleteDevicePushToken deletes the stored device push token.
func (s *Store) DeleteDevicePushToken() error {
	return s.secrets.Delete(devicePushTokenKey())
}

func secretKeyForHost(hostID string) string {
	return "host:" + strings.TrimSpace(hostID) + ":credential"
}

func noiseKeyForHost(hostID string) string {
	return "host:" + strings.TrimSpace(hostID) + ":noise_private_key"
}

func pushGrantKeyForHost(hostID string) string {
	return "host:" + strings.TrimSpace(hostID) + ":push_grant"
}

func devicePushTokenKey() string {
	return "device:push_token"
}
