package config

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"slices"
	"strings"
)

const (
	// WorldRadioMaxFavorites caps persisted favorite radio stations.
	WorldRadioMaxFavorites = 200
	// WorldRadioMaxCustomStations caps persisted BYO HTTPS custom stations.
	WorldRadioMaxCustomStations = 200
	// WorldRadioMaxExploredCountries caps persisted explored ISO country codes.
	WorldRadioMaxExploredCountries = 300
	// WorldRadioMaxLanguageCodes caps skip-known and whitelist language arrays.
	WorldRadioMaxLanguageCodes = 64
	// WorldRadioMaxImportBytes bounds imported World Radio preferences JSON.
	WorldRadioMaxImportBytes = 512 * 1024
	// WorldRadioClientPreferencesSchemaVersion matches LingerX client_preferences v2.0.
	WorldRadioClientPreferencesSchemaVersion = 2
)

const (
	WorldRadioFilterSkipKnown = "skip_known"
	WorldRadioFilterWhitelist = "whitelist"
	WorldRadioFilterAll       = "all"
)

const (
	WorldRadioThemeNocturneBrass = "nocturne_brass"
	WorldRadioThemeDotscapeGlass = "dotscape_glass"
	WorldRadioThemePorcelainInk  = "porcelain_ink"
)

// WorldRadioFavorite describes one saved or custom (BYO HTTPS) global radio station.
type WorldRadioFavorite struct {
	StationUUID string  `json:"station_uuid"`
	Name        string  `json:"name"`
	CountryCode string  `json:"country_code"`
	City        string  `json:"city,omitempty"`
	Lat         float64 `json:"lat"`
	Lon         float64 `json:"lon"`
	StreamURL   string  `json:"stream_url"`
	HTTPSReady  bool    `json:"https_ready"`
}

// WorldRadioPreferences persists World Radio favorites, atlas progress, language
// filters, globe aesthetic theme, auto-roam cadence, and BYO HTTPS streams.
type WorldRadioPreferences struct {
	Favorites          []WorldRadioFavorite `json:"favorites,omitempty"`
	ExploredCountries  []string             `json:"explored_countries,omitempty"`
	SkipKnownLanguages []string             `json:"skip_known_languages,omitempty"`
	LanguageFilterMode string               `json:"language_filter_mode,omitempty"`
	WhitelistLanguages []string             `json:"whitelist_languages,omitempty"`
	GlobeTheme         string               `json:"globe_theme,omitempty"`
	AutoRoamMinutes    int                  `json:"auto_roam_minutes,omitempty"`
	TotalListenMinutes int                  `json:"total_listen_minutes,omitempty"`
	CustomStations     []WorldRadioFavorite `json:"custom_stations,omitempty"`
}

// WorldRadioClientPreferencesPayload wraps world_radio inside LingerX client_preferences.
type WorldRadioClientPreferencesPayload struct {
	WorldRadio WorldRadioPreferences `json:"world_radio"`
}

// WorldRadioExportEnvelope is the Schema v2.0 portable JSON representation
// compatible with LingerX's client_preferences.world_radio shape.
type WorldRadioExportEnvelope struct {
	SchemaVersion     int                                `json:"schema_version"`
	ClientPreferences WorldRadioClientPreferencesPayload `json:"client_preferences"`
}

// DefaultWorldRadioPreferences returns canonical defaults for World Radio.
func DefaultWorldRadioPreferences() WorldRadioPreferences {
	return WorldRadioPreferences{
		SkipKnownLanguages: []string{"zh", "en"},
		LanguageFilterMode: WorldRadioFilterSkipKnown,
		GlobeTheme:         WorldRadioThemeNocturneBrass,
		AutoRoamMinutes:    0,
		TotalListenMinutes: 0,
	}
}

// IsZero reports whether no World Radio fields have been populated yet.
func (p WorldRadioPreferences) IsZero() bool {
	return len(p.Favorites) == 0 &&
		len(p.ExploredCountries) == 0 &&
		len(p.SkipKnownLanguages) == 0 &&
		strings.TrimSpace(p.LanguageFilterMode) == "" &&
		len(p.WhitelistLanguages) == 0 &&
		strings.TrimSpace(p.GlobeTheme) == "" &&
		p.AutoRoamMinutes == 0 &&
		p.TotalListenMinutes == 0 &&
		len(p.CustomStations) == 0
}

// Clone returns a deep copy of WorldRadioPreferences so callers cannot mutate
// internal store slices concurrently.
func (p WorldRadioPreferences) Clone() WorldRadioPreferences {
	out := p
	if p.Favorites != nil {
		out.Favorites = slices.Clone(p.Favorites)
	}
	if p.ExploredCountries != nil {
		out.ExploredCountries = slices.Clone(p.ExploredCountries)
	}
	if p.SkipKnownLanguages != nil {
		out.SkipKnownLanguages = slices.Clone(p.SkipKnownLanguages)
	}
	if p.WhitelistLanguages != nil {
		out.WhitelistLanguages = slices.Clone(p.WhitelistLanguages)
	}
	if p.CustomStations != nil {
		out.CustomStations = slices.Clone(p.CustomStations)
	}
	return out
}

// Equal reports deep equality between two WorldRadioPreferences values.
func (p WorldRadioPreferences) Equal(other WorldRadioPreferences) bool {
	return p.LanguageFilterMode == other.LanguageFilterMode &&
		p.GlobeTheme == other.GlobeTheme &&
		p.AutoRoamMinutes == other.AutoRoamMinutes &&
		p.TotalListenMinutes == other.TotalListenMinutes &&
		slices.Equal(p.Favorites, other.Favorites) &&
		slices.Equal(p.ExploredCountries, other.ExploredCountries) &&
		slices.Equal(p.SkipKnownLanguages, other.SkipKnownLanguages) &&
		slices.Equal(p.WhitelistLanguages, other.WhitelistLanguages) &&
		slices.Equal(p.CustomStations, other.CustomStations)
}

// ValidateWorldRadioHTTPSURL verifies that raw is a valid HTTPS stream URL with
// a non-empty host and no embedded control characters.
func ValidateWorldRadioHTTPSURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("config: world radio stream URL is required")
	}
	if len(trimmed) > 2048 {
		return "", errors.New("config: world radio stream URL exceeds 2048 bytes")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("config: world radio stream URL contains control characters")
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("config: invalid world radio stream URL: %w", err)
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return "", errors.New("config: world radio stream URL must use https://")
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return "", errors.New("config: world radio stream URL must include a host")
	}
	parsed.Scheme = "https"
	return parsed.String(), nil
}

// IsHTTPSStreamURL reports whether raw is a syntactically valid https:// URL.
func IsHTTPSStreamURL(raw string) bool {
	_, err := ValidateWorldRadioHTTPSURL(raw)
	return err == nil
}

// NormalizeWorldRadioFilterMode maps raw language filter mode strings to valid values.
func NormalizeWorldRadioFilterMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WorldRadioFilterWhitelist:
		return WorldRadioFilterWhitelist
	case WorldRadioFilterAll:
		return WorldRadioFilterAll
	default:
		return WorldRadioFilterSkipKnown
	}
}

// NormalizeWorldRadioGlobeTheme maps raw globe theme names to valid themes.
func NormalizeWorldRadioGlobeTheme(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WorldRadioThemeDotscapeGlass:
		return WorldRadioThemeDotscapeGlass
	case WorldRadioThemePorcelainInk:
		return WorldRadioThemePorcelainInk
	default:
		return WorldRadioThemeNocturneBrass
	}
}

// NormalizeWorldRadioAutoRoamMinutes clamps auto-roam cadence to {0, 15, 30, 60}.
func NormalizeWorldRadioAutoRoamMinutes(minutes int) int {
	switch minutes {
	case 15, 30, 60:
		return minutes
	default:
		return 0
	}
}

// NormalizeWorldRadioCountryCode normalizes a 2-letter ISO 3166-1 alpha-2 code.
func NormalizeWorldRadioCountryCode(raw string) string {
	trimmed := strings.ToUpper(strings.TrimSpace(raw))
	if len(trimmed) != 2 {
		return ""
	}
	if trimmed[0] < 'A' || trimmed[0] > 'Z' || trimmed[1] < 'A' || trimmed[1] > 'Z' {
		return ""
	}
	return trimmed
}

// NormalizeWorldRadioLanguageCode normalizes a short BCP-47/ISO-639 language tag
// into its primary lowercase subtag (e.g. "zh-CN" -> "zh", "EN" -> "en").
func NormalizeWorldRadioLanguageCode(raw string) string {
	norm := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(raw, "_", "-")))
	if norm == "" {
		return ""
	}
	if idx := strings.IndexByte(norm, '-'); idx > 0 {
		norm = norm[:idx]
	}
	if len(norm) < 2 || len(norm) > 3 {
		return ""
	}
	for i := 0; i < len(norm); i++ {
		if norm[i] < 'a' || norm[i] > 'z' {
			return ""
		}
	}
	return norm
}

// NormalizeWorldRadioFavorite cleans fields, verifies HTTPS readiness, and caps
// coordinates. If requireHTTPS is true, non-HTTPS stream URLs are rejected.
func NormalizeWorldRadioFavorite(fav WorldRadioFavorite, requireHTTPS bool) (WorldRadioFavorite, bool) {
	rawURL := strings.TrimSpace(fav.StreamURL)
	if rawURL == "" {
		return WorldRadioFavorite{}, false
	}
	var cleanURL string
	httpsOK := false
	if validated, err := ValidateWorldRadioHTTPSURL(rawURL); err == nil {
		cleanURL = validated
		httpsOK = true
	} else {
		if requireHTTPS {
			return WorldRadioFavorite{}, false
		}
		parsed, pErr := url.Parse(rawURL)
		if pErr != nil || !strings.EqualFold(parsed.Scheme, "http") || strings.TrimSpace(parsed.Hostname()) == "" {
			return WorldRadioFavorite{}, false
		}
		parsed.Scheme = "http"
		cleanURL = parsed.String()
		httpsOK = false
	}

	uuid := strings.TrimSpace(fav.StationUUID)
	if len(uuid) > 128 {
		uuid = uuid[:128]
	}
	if uuid == "" {
		sum := sha256.Sum256([]byte(cleanURL))
		uuid = "custom-" + hex.EncodeToString(sum[:8])
	}

	name := strings.TrimSpace(fav.Name)
	if name == "" {
		if parsed, err := url.Parse(cleanURL); err == nil && parsed.Hostname() != "" {
			name = parsed.Hostname()
		} else {
			name = uuid
		}
	}
	if len(name) > 160 {
		name = name[:160]
	}

	city := strings.TrimSpace(fav.City)
	if len(city) > 120 {
		city = city[:120]
	}

	lat := fav.Lat
	if math.IsNaN(lat) || math.IsInf(lat, 0) {
		lat = 0
	} else if lat < -90 {
		lat = -90
	} else if lat > 90 {
		lat = 90
	}

	lon := fav.Lon
	if math.IsNaN(lon) || math.IsInf(lon, 0) {
		lon = 0
	} else if lon < -180 {
		lon = -180
	} else if lon > 180 {
		lon = 180
	}

	return WorldRadioFavorite{
		StationUUID: uuid,
		Name:        name,
		CountryCode: NormalizeWorldRadioCountryCode(fav.CountryCode),
		City:        city,
		Lat:         lat,
		Lon:         lon,
		StreamURL:   cleanURL,
		HTTPSReady:  httpsOK,
	}, true
}

// NormalizeWorldRadioPreferences applies defaults, deduplicates arrays, validates
// URLs, and enforces cross-stack caps (<=200 favorites, <=200 custom stations).
func NormalizeWorldRadioPreferences(p WorldRadioPreferences) WorldRadioPreferences {
	out := WorldRadioPreferences{
		LanguageFilterMode: NormalizeWorldRadioFilterMode(p.LanguageFilterMode),
		GlobeTheme:         NormalizeWorldRadioGlobeTheme(p.GlobeTheme),
		AutoRoamMinutes:    NormalizeWorldRadioAutoRoamMinutes(p.AutoRoamMinutes),
		TotalListenMinutes: p.TotalListenMinutes,
	}
	if out.TotalListenMinutes < 0 {
		out.TotalListenMinutes = 0
	}

	out.SkipKnownLanguages = normalizeLanguageList(p.SkipKnownLanguages, WorldRadioMaxLanguageCodes)
	if len(out.SkipKnownLanguages) == 0 {
		out.SkipKnownLanguages = []string{"zh", "en"}
	}
	out.WhitelistLanguages = normalizeLanguageList(p.WhitelistLanguages, WorldRadioMaxLanguageCodes)
	out.ExploredCountries = normalizeCountryList(p.ExploredCountries, WorldRadioMaxExploredCountries)
	out.Favorites = normalizeFavoriteSlice(p.Favorites, WorldRadioMaxFavorites, false)
	out.CustomStations = normalizeFavoriteSlice(p.CustomStations, WorldRadioMaxCustomStations, true)
	return out
}

func normalizeLanguageList(in []string, maxLen int) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, min(len(in), maxLen))
	for _, raw := range in {
		code := NormalizeWorldRadioLanguageCode(raw)
		if code == "" {
			continue
		}
		if _, dup := seen[code]; dup {
			continue
		}
		seen[code] = struct{}{}
		out = append(out, code)
		if len(out) >= maxLen {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeCountryList(in []string, maxLen int) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, min(len(in), maxLen))
	for _, raw := range in {
		code := NormalizeWorldRadioCountryCode(raw)
		if code == "" {
			continue
		}
		if _, dup := seen[code]; dup {
			continue
		}
		seen[code] = struct{}{}
		out = append(out, code)
		if len(out) >= maxLen {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeFavoriteSlice(in []WorldRadioFavorite, maxLen int, requireHTTPS bool) []WorldRadioFavorite {
	if len(in) == 0 {
		return nil
	}
	seenUUID := make(map[string]struct{}, len(in))
	seenURL := make(map[string]struct{}, len(in))
	out := make([]WorldRadioFavorite, 0, min(len(in), maxLen))
	for _, item := range in {
		norm, ok := NormalizeWorldRadioFavorite(item, requireHTTPS)
		if !ok {
			continue
		}
		uuidKey := strings.ToLower(norm.StationUUID)
		urlKey := strings.ToLower(norm.StreamURL)
		if _, dup := seenUUID[uuidKey]; dup {
			continue
		}
		if _, dup := seenURL[urlKey]; dup {
			continue
		}
		seenUUID[uuidKey] = struct{}{}
		seenURL[urlKey] = struct{}{}
		out = append(out, norm)
		if len(out) >= maxLen {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// ExportWorldRadioClientPreferences marshals WorldRadioPreferences into the
// LingerX client_preferences.world_radio Schema v2.0 JSON envelope.
func ExportWorldRadioClientPreferences(p WorldRadioPreferences) ([]byte, error) {
	env := WorldRadioExportEnvelope{
		SchemaVersion: WorldRadioClientPreferencesSchemaVersion,
		ClientPreferences: WorldRadioClientPreferencesPayload{
			WorldRadio: NormalizeWorldRadioPreferences(p),
		},
	}
	return json.MarshalIndent(env, "", "  ")
}

// ImportWorldRadioClientPreferences parses either a full Schema v2.0
// client_preferences.world_radio envelope, a {world_radio: ...} wrapper, or a
// direct WorldRadioPreferences JSON object.
func ImportWorldRadioClientPreferences(raw []byte) (WorldRadioPreferences, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return WorldRadioPreferences{}, errors.New("config: empty world radio preferences JSON")
	}
	if len(trimmed) > WorldRadioMaxImportBytes {
		return WorldRadioPreferences{}, fmt.Errorf("config: world radio preferences JSON exceeds %d bytes", WorldRadioMaxImportBytes)
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return WorldRadioPreferences{}, fmt.Errorf("config: invalid world radio preferences JSON: %w", err)
	}

	targetRaw := trimmed
	if cpRaw, ok := top["client_preferences"]; ok && len(bytes.TrimSpace(cpRaw)) > 0 && !bytes.Equal(bytes.TrimSpace(cpRaw), []byte("null")) {
		var cp map[string]json.RawMessage
		if err := json.Unmarshal(cpRaw, &cp); err != nil {
			return WorldRadioPreferences{}, fmt.Errorf("config: invalid client_preferences object: %w", err)
		}
		wrRaw, hasWR := cp["world_radio"]
		if !hasWR || len(bytes.TrimSpace(wrRaw)) == 0 || bytes.Equal(bytes.TrimSpace(wrRaw), []byte("null")) {
			return WorldRadioPreferences{}, errors.New("config: client_preferences is missing world_radio")
		}
		targetRaw = wrRaw
	} else if wrRaw, ok := top["world_radio"]; ok && len(bytes.TrimSpace(wrRaw)) > 0 && !bytes.Equal(bytes.TrimSpace(wrRaw), []byte("null")) {
		targetRaw = wrRaw
	}

	var parsed WorldRadioPreferences
	if err := json.Unmarshal(targetRaw, &parsed); err != nil {
		return WorldRadioPreferences{}, fmt.Errorf("config: invalid world_radio preferences payload: %w", err)
	}
	return NormalizeWorldRadioPreferences(parsed), nil
}
