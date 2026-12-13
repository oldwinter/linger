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
	WorldRadioThemeAuto          = "auto"
	WorldRadioThemeNocturneBrass = "nocturne_brass"
	WorldRadioThemeDotscapeGlass = "dotscape_glass"
	WorldRadioThemePorcelainInk  = "porcelain_ink"
)

// WorldRadioFavorite describes one saved or custom (BYO HTTPS) global radio station.
type WorldRadioFavorite struct {
	StationUUID string   `json:"station_uuid"`
	Name        string   `json:"name"`
	CountryCode string   `json:"country_code"`
	City        string   `json:"city,omitempty"`
	Lat         float64  `json:"lat"`
	Lon         float64  `json:"lon"`
	StreamURL   string   `json:"stream_url"`
	HTTPSReady  bool     `json:"https_ready"`
	Languages   []string `json:"languages,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	Bitrate     int      `json:"bitrate,omitempty"`
	Codec       string   `json:"codec,omitempty"`
	SavedAtMs   int64    `json:"saved_at_ms,omitempty"`
}

// Clone returns a deep copy of WorldRadioFavorite.
func (f WorldRadioFavorite) Clone() WorldRadioFavorite {
	out := f
	if f.Languages != nil {
		out.Languages = slices.Clone(f.Languages)
	}
	if f.Tags != nil {
		out.Tags = slices.Clone(f.Tags)
	}
	return out
}

// Equal reports deep equality between two WorldRadioFavorite entries.
func (f WorldRadioFavorite) Equal(other WorldRadioFavorite) bool {
	return f.StationUUID == other.StationUUID &&
		f.Name == other.Name &&
		f.CountryCode == other.CountryCode &&
		f.City == other.City &&
		f.Lat == other.Lat &&
		f.Lon == other.Lon &&
		f.StreamURL == other.StreamURL &&
		f.HTTPSReady == other.HTTPSReady &&
		f.Bitrate == other.Bitrate &&
		f.Codec == other.Codec &&
		f.SavedAtMs == other.SavedAtMs &&
		slices.Equal(f.Languages, other.Languages) &&
		slices.Equal(f.Tags, other.Tags)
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
		out.Favorites = make([]WorldRadioFavorite, len(p.Favorites))
		for i := range p.Favorites {
			out.Favorites[i] = p.Favorites[i].Clone()
		}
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
		out.CustomStations = make([]WorldRadioFavorite, len(p.CustomStations))
		for i := range p.CustomStations {
			out.CustomStations[i] = p.CustomStations[i].Clone()
		}
	}
	return out
}

// Equal reports deep equality between two WorldRadioPreferences values.
func (p WorldRadioPreferences) Equal(other WorldRadioPreferences) bool {
	return p.LanguageFilterMode == other.LanguageFilterMode &&
		p.GlobeTheme == other.GlobeTheme &&
		p.AutoRoamMinutes == other.AutoRoamMinutes &&
		p.TotalListenMinutes == other.TotalListenMinutes &&
		slices.EqualFunc(p.Favorites, other.Favorites, WorldRadioFavorite.Equal) &&
		slices.Equal(p.ExploredCountries, other.ExploredCountries) &&
		slices.Equal(p.SkipKnownLanguages, other.SkipKnownLanguages) &&
		slices.Equal(p.WhitelistLanguages, other.WhitelistLanguages) &&
		slices.EqualFunc(p.CustomStations, other.CustomStations, WorldRadioFavorite.Equal)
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

// ParseWorldRadioFilterMode validates and canonicalizes a language filter mode
// from either Mobile snake_case ("skip_known", "whitelist", "all") or Web
// kebab-case/alias values ("skip-known", "learn", "all").
func ParseWorldRadioFilterMode(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WorldRadioFilterWhitelist, "learn":
		return WorldRadioFilterWhitelist, true
	case WorldRadioFilterAll:
		return WorldRadioFilterAll, true
	case WorldRadioFilterSkipKnown, "skip-known":
		return WorldRadioFilterSkipKnown, true
	default:
		return "", false
	}
}

// NormalizeWorldRadioFilterMode maps raw language filter mode strings to valid values.
func NormalizeWorldRadioFilterMode(raw string) string {
	if mode, ok := ParseWorldRadioFilterMode(raw); ok {
		return mode
	}
	return WorldRadioFilterSkipKnown
}

// ParseWorldRadioGlobeTheme validates and canonicalizes a globe theme identifier
// from either Mobile snake_case ("nocturne_brass", "dotscape_glass", "porcelain_ink",
// "auto") or Web kebab-case ("nocturne-brass", "dotscape-glass", "porcelain-ink", "auto").
func ParseWorldRadioGlobeTheme(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WorldRadioThemeAuto:
		return WorldRadioThemeAuto, true
	case WorldRadioThemeDotscapeGlass, "dotscape-glass":
		return WorldRadioThemeDotscapeGlass, true
	case WorldRadioThemePorcelainInk, "porcelain-ink":
		return WorldRadioThemePorcelainInk, true
	case WorldRadioThemeNocturneBrass, "nocturne-brass":
		return WorldRadioThemeNocturneBrass, true
	default:
		return "", false
	}
}

// NormalizeWorldRadioGlobeTheme maps raw globe theme names to valid themes.
func NormalizeWorldRadioGlobeTheme(raw string) string {
	if theme, ok := ParseWorldRadioGlobeTheme(raw); ok {
		return theme
	}
	return WorldRadioThemeNocturneBrass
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

	bitrate := fav.Bitrate
	if bitrate < 0 {
		bitrate = 0
	} else if bitrate > 512 {
		bitrate = 512
	}

	codec := strings.ToUpper(strings.TrimSpace(fav.Codec))
	if len(codec) > 12 {
		codec = codec[:12]
	}

	savedAtMs := fav.SavedAtMs
	if savedAtMs < 0 {
		savedAtMs = 0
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
		Languages:   normalizeLanguageList(fav.Languages, 4),
		Tags:        normalizeTagList(fav.Tags, 5),
		Bitrate:     bitrate,
		Codec:       codec,
		SavedAtMs:   savedAtMs,
	}, true
}

func normalizeTagList(in []string, maxLen int) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, min(len(in), maxLen))
	for _, raw := range in {
		tag := strings.ToLower(strings.TrimSpace(raw))
		if tag == "" {
			continue
		}
		if len(tag) > 24 {
			tag = tag[:24]
		}
		if _, dup := seen[tag]; dup {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
		if len(out) >= maxLen {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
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

// WorldRadioImportPatch records parsed cross-platform World Radio preferences
// alongside explicit field-presence flags so callers can safely merge partial
// imports without overwriting or wiping unrelated local preferences.
type WorldRadioImportPatch struct {
	Prefs                 WorldRadioPreferences
	HasFavorites          bool
	HasExploredCountries  bool
	HasSkipKnownLanguages bool
	HasLanguageFilterMode bool
	HasWhitelistLanguages bool
	HasGlobeTheme         bool
	HasAutoRoamMinutes    bool
	HasTotalListenMinutes bool
	HasCustomStations     bool
}

type worldRadioStationAlias struct {
	StationUUID string   `json:"station_uuid"`
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	CountryCode string   `json:"country_code"`
	CountryCam  string   `json:"countryCode"`
	City        string   `json:"city"`
	Lat         float64  `json:"lat"`
	Lon         float64  `json:"lon"`
	StreamURL   string   `json:"stream_url"`
	URL         string   `json:"url"`
	HTTPSReady  *bool    `json:"https_ready"`
	HTTPSCam    *bool    `json:"httpsReady"`
	Languages   []string `json:"languages"`
	Tags        []string `json:"tags"`
	Bitrate     int      `json:"bitrate"`
	Codec       string   `json:"codec"`
	SavedAtMs   int64    `json:"saved_at_ms"`
	SavedAtCam  int64    `json:"savedAtMs"`
}

func (a worldRadioStationAlias) toFavorite() WorldRadioFavorite {
	uuid := strings.TrimSpace(a.StationUUID)
	if uuid == "" {
		uuid = strings.TrimSpace(a.ID)
	}
	streamURL := strings.TrimSpace(a.StreamURL)
	if streamURL == "" {
		streamURL = strings.TrimSpace(a.URL)
	}
	cc := strings.TrimSpace(a.CountryCode)
	if cc == "" {
		cc = strings.TrimSpace(a.CountryCam)
	}
	httpsReady := false
	if a.HTTPSReady != nil {
		httpsReady = *a.HTTPSReady
	} else if a.HTTPSCam != nil {
		httpsReady = *a.HTTPSCam
	}
	savedAt := a.SavedAtMs
	if savedAt <= 0 && a.SavedAtCam > 0 {
		savedAt = a.SavedAtCam
	}
	return WorldRadioFavorite{
		StationUUID: uuid,
		Name:        a.Name,
		CountryCode: cc,
		City:        a.City,
		Lat:         a.Lat,
		Lon:         a.Lon,
		StreamURL:   streamURL,
		HTTPSReady:  httpsReady,
		Languages:   a.Languages,
		Tags:        a.Tags,
		Bitrate:     a.Bitrate,
		Codec:       a.Codec,
		SavedAtMs:   savedAt,
	}
}

func firstPresentRaw(m map[string]json.RawMessage, keys ...string) (json.RawMessage, bool) {
	for _, k := range keys {
		raw, ok := m[k]
		if !ok {
			continue
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			continue
		}
		return trimmed, true
	}
	return nil, false
}

// ParseWorldRadioClientPreferences parses either:
//   - a canonical Schema v2 envelope ({schema_version: 2, client_preferences: {world_radio: {...}}}),
//   - a Web/Desktop client_preferences wrapper ({schema_version: 1|2, world_radio: {...}}), or
//   - a direct world_radio object (accepting both canonical snake_case and legacy Web v1 camelCase).
//
// It fails closed when the payload is malformed, has invalid field types, or
// contains no recognized valid World Radio fields so callers never report a
// false-positive import or wipe existing user favorites.
func ParseWorldRadioClientPreferences(raw []byte) (WorldRadioImportPatch, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return WorldRadioImportPatch{}, errors.New("config: empty world radio preferences JSON")
	}
	if len(trimmed) > WorldRadioMaxImportBytes {
		return WorldRadioImportPatch{}, fmt.Errorf("config: world radio preferences JSON exceeds %d bytes", WorldRadioMaxImportBytes)
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return WorldRadioImportPatch{}, fmt.Errorf("config: invalid world radio preferences JSON: %w", err)
	}
	if top == nil {
		return WorldRadioImportPatch{}, errors.New("config: world radio preferences JSON must be an object")
	}

	targetMap := top
	if cpRaw, hasCP := top["client_preferences"]; hasCP {
		cpTrimmed := bytes.TrimSpace(cpRaw)
		if len(cpTrimmed) == 0 || bytes.Equal(cpTrimmed, []byte("null")) {
			return WorldRadioImportPatch{}, errors.New("config: client_preferences must be an object")
		}
		var cp map[string]json.RawMessage
		if err := json.Unmarshal(cpTrimmed, &cp); err != nil || cp == nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid client_preferences object: %w", err)
		}
		wrRaw, hasWR := cp["world_radio"]
		wrTrimmed := bytes.TrimSpace(wrRaw)
		if !hasWR || len(wrTrimmed) == 0 || bytes.Equal(wrTrimmed, []byte("null")) {
			return WorldRadioImportPatch{}, errors.New("config: client_preferences is missing world_radio")
		}
		var wrMap map[string]json.RawMessage
		if err := json.Unmarshal(wrTrimmed, &wrMap); err != nil || wrMap == nil {
			return WorldRadioImportPatch{}, errors.New("config: client_preferences.world_radio must be an object")
		}
		targetMap = wrMap
	} else if wrRaw, hasWR := top["world_radio"]; hasWR {
		wrTrimmed := bytes.TrimSpace(wrRaw)
		if len(wrTrimmed) == 0 || bytes.Equal(wrTrimmed, []byte("null")) {
			return WorldRadioImportPatch{}, errors.New("config: world_radio must be an object")
		}
		var wrMap map[string]json.RawMessage
		if err := json.Unmarshal(wrTrimmed, &wrMap); err != nil || wrMap == nil {
			return WorldRadioImportPatch{}, errors.New("config: world_radio must be an object")
		}
		targetMap = wrMap
	}

	var (
		patch      WorldRadioImportPatch
		validCount int
	)

	if favRaw, ok := firstPresentRaw(targetMap, "favorites"); ok {
		var rawItems []worldRadioStationAlias
		if err := json.Unmarshal(favRaw, &rawItems); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid favorites array: %w", err)
		}
		converted := make([]WorldRadioFavorite, 0, len(rawItems))
		for _, item := range rawItems {
			converted = append(converted, item.toFavorite())
		}
		normFavs := normalizeFavoriteSlice(converted, WorldRadioMaxFavorites, false)
		if len(rawItems) > 0 && len(normFavs) == 0 {
			return WorldRadioImportPatch{}, errors.New("config: favorites contained no valid radio stations")
		}
		patch.Prefs.Favorites = normFavs
		patch.HasFavorites = true
		validCount++
	}

	if customRaw, ok := firstPresentRaw(targetMap, "custom_stations", "customStations"); ok {
		var rawItems []worldRadioStationAlias
		if err := json.Unmarshal(customRaw, &rawItems); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid custom_stations array: %w", err)
		}
		converted := make([]WorldRadioFavorite, 0, len(rawItems))
		for _, item := range rawItems {
			converted = append(converted, item.toFavorite())
		}
		normCustom := normalizeFavoriteSlice(converted, WorldRadioMaxCustomStations, true)
		if len(rawItems) > 0 && len(normCustom) == 0 {
			return WorldRadioImportPatch{}, errors.New("config: custom_stations contained no valid HTTPS radio stations")
		}
		patch.Prefs.CustomStations = normCustom
		patch.HasCustomStations = true
		validCount++
	}

	if countriesRaw, ok := firstPresentRaw(targetMap, "explored_countries", "exploredCountries"); ok {
		var countries []string
		if err := json.Unmarshal(countriesRaw, &countries); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid explored_countries array: %w", err)
		}
		patch.Prefs.ExploredCountries = normalizeCountryList(countries, WorldRadioMaxExploredCountries)
		patch.HasExploredCountries = true
		validCount++
	}

	if skipRaw, ok := firstPresentRaw(targetMap, "skip_known_languages", "skipKnownLanguages"); ok {
		var langs []string
		if err := json.Unmarshal(skipRaw, &langs); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid skip_known_languages array: %w", err)
		}
		normLangs := normalizeLanguageList(langs, WorldRadioMaxLanguageCodes)
		if len(normLangs) > 0 {
			patch.Prefs.SkipKnownLanguages = normLangs
			patch.HasSkipKnownLanguages = true
			validCount++
		}
	}

	if modeRaw, ok := firstPresentRaw(targetMap, "language_filter_mode", "languageFilterMode"); ok {
		var rawMode string
		if err := json.Unmarshal(modeRaw, &rawMode); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid language_filter_mode: %w", err)
		}
		mode, valid := ParseWorldRadioFilterMode(rawMode)
		if !valid {
			return WorldRadioImportPatch{}, fmt.Errorf("config: unrecognized language_filter_mode %q", rawMode)
		}
		patch.Prefs.LanguageFilterMode = mode
		patch.HasLanguageFilterMode = true
		validCount++
	}

	if wlRaw, ok := firstPresentRaw(targetMap, "whitelist_languages", "whitelistLanguages", "learn_languages", "learnLanguages"); ok {
		var langs []string
		if err := json.Unmarshal(wlRaw, &langs); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid whitelist_languages array: %w", err)
		}
		patch.Prefs.WhitelistLanguages = normalizeLanguageList(langs, WorldRadioMaxLanguageCodes)
		patch.HasWhitelistLanguages = true
		validCount++
	}

	if themeRaw, ok := firstPresentRaw(targetMap, "globe_theme", "globeTheme"); ok {
		var rawTheme string
		if err := json.Unmarshal(themeRaw, &rawTheme); err != nil {
			return WorldRadioImportPatch{}, fmt.Errorf("config: invalid globe_theme: %w", err)
		}
		theme, valid := ParseWorldRadioGlobeTheme(rawTheme)
		if !valid {
			return WorldRadioImportPatch{}, fmt.Errorf("config: unrecognized globe_theme %q", rawTheme)
		}
		patch.Prefs.GlobeTheme = theme
		patch.HasGlobeTheme = true
		validCount++
	}

	if roamRaw, ok := firstPresentRaw(targetMap, "auto_roam_minutes", "autoRoamMinutes"); ok {
		var rawRoam float64
		if err := json.Unmarshal(roamRaw, &rawRoam); err != nil || math.IsNaN(rawRoam) || math.IsInf(rawRoam, 0) {
			return WorldRadioImportPatch{}, errors.New("config: invalid auto_roam_minutes")
		}
		patch.Prefs.AutoRoamMinutes = NormalizeWorldRadioAutoRoamMinutes(int(math.Round(rawRoam)))
		patch.HasAutoRoamMinutes = true
		validCount++
	}

	if minsRaw, ok := firstPresentRaw(targetMap, "total_listen_minutes", "totalMinutes", "total_minutes"); ok {
		var rawMins float64
		if err := json.Unmarshal(minsRaw, &rawMins); err != nil || math.IsNaN(rawMins) || math.IsInf(rawMins, 0) || rawMins < 0 {
			return WorldRadioImportPatch{}, errors.New("config: invalid total_listen_minutes")
		}
		patch.Prefs.TotalListenMinutes = int(math.Round(rawMins))
		patch.HasTotalListenMinutes = true
		validCount++
	}

	if validCount == 0 {
		return WorldRadioImportPatch{}, errors.New("config: world radio preferences payload contains no recognized fields")
	}
	return patch, nil
}

// MergeWorldRadioPreferences safely merges an imported patch into existing
// local World Radio preferences, preserving existing favorites, custom stations,
// explored countries, and listen time instead of wiping them.
func MergeWorldRadioPreferences(existing WorldRadioPreferences, patch WorldRadioImportPatch) WorldRadioPreferences {
	merged := NormalizeWorldRadioPreferences(existing)

	if patch.HasFavorites && len(patch.Prefs.Favorites) > 0 {
		combined := make([]WorldRadioFavorite, 0, len(merged.Favorites)+len(patch.Prefs.Favorites))
		combined = append(combined, merged.Favorites...)
		combined = append(combined, patch.Prefs.Favorites...)
		merged.Favorites = normalizeFavoriteSlice(combined, WorldRadioMaxFavorites, false)
	}
	if patch.HasCustomStations && len(patch.Prefs.CustomStations) > 0 {
		combined := make([]WorldRadioFavorite, 0, len(merged.CustomStations)+len(patch.Prefs.CustomStations))
		combined = append(combined, merged.CustomStations...)
		combined = append(combined, patch.Prefs.CustomStations...)
		merged.CustomStations = normalizeFavoriteSlice(combined, WorldRadioMaxCustomStations, true)
	}
	if patch.HasExploredCountries && len(patch.Prefs.ExploredCountries) > 0 {
		combined := make([]string, 0, len(merged.ExploredCountries)+len(patch.Prefs.ExploredCountries))
		combined = append(combined, merged.ExploredCountries...)
		combined = append(combined, patch.Prefs.ExploredCountries...)
		merged.ExploredCountries = normalizeCountryList(combined, WorldRadioMaxExploredCountries)
	}
	if patch.HasSkipKnownLanguages && len(patch.Prefs.SkipKnownLanguages) > 0 {
		merged.SkipKnownLanguages = slices.Clone(patch.Prefs.SkipKnownLanguages)
	}
	if patch.HasLanguageFilterMode {
		merged.LanguageFilterMode = patch.Prefs.LanguageFilterMode
	}
	if patch.HasWhitelistLanguages {
		merged.WhitelistLanguages = slices.Clone(patch.Prefs.WhitelistLanguages)
	}
	if patch.HasGlobeTheme {
		merged.GlobeTheme = patch.Prefs.GlobeTheme
	}
	if patch.HasAutoRoamMinutes {
		merged.AutoRoamMinutes = patch.Prefs.AutoRoamMinutes
	}
	if patch.HasTotalListenMinutes && patch.Prefs.TotalListenMinutes > merged.TotalListenMinutes {
		merged.TotalListenMinutes = patch.Prefs.TotalListenMinutes
	}
	return NormalizeWorldRadioPreferences(merged)
}

// ImportWorldRadioClientPreferences parses either a full Schema v2.0
// client_preferences.world_radio envelope, a {world_radio: ...} wrapper, or a
// direct WorldRadioPreferences JSON object (canonical snake_case or legacy Web v1).
func ImportWorldRadioClientPreferences(raw []byte) (WorldRadioPreferences, error) {
	patch, err := ParseWorldRadioClientPreferences(raw)
	if err != nil {
		return WorldRadioPreferences{}, err
	}
	return NormalizeWorldRadioPreferences(patch.Prefs), nil
}
