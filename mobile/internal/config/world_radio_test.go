package config

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

func TestWorldRadioPreferencesDefaultsAndPersistence(t *testing.T) {
	dir := t.TempDir()
	prefsPath := filepath.Join(dir, "preferences.json")
	secretsPath := filepath.Join(dir, "secrets.json")

	store := NewStore(NewFilePreferencesBackend(prefsPath), NewFileSecretsBackend(secretsPath))

	got := store.WorldRadioPreferences()
	if !slices.Equal(got.SkipKnownLanguages, []string{"zh", "en"}) {
		t.Fatalf("default SkipKnownLanguages = %v, want [zh en]", got.SkipKnownLanguages)
	}
	if got.LanguageFilterMode != WorldRadioFilterSkipKnown {
		t.Fatalf("default LanguageFilterMode = %q, want %q", got.LanguageFilterMode, WorldRadioFilterSkipKnown)
	}
	if got.GlobeTheme != WorldRadioThemeNocturneBrass {
		t.Fatalf("default GlobeTheme = %q, want %q", got.GlobeTheme, WorldRadioThemeNocturneBrass)
	}
	if got.AutoRoamMinutes != 0 || got.TotalListenMinutes != 0 {
		t.Fatalf("default timers = (%d, %d), want (0, 0)", got.AutoRoamMinutes, got.TotalListenMinutes)
	}

	updated, err := store.UpdateWorldRadioPreferences(func(wr *WorldRadioPreferences) error {
		wr.GlobeTheme = WorldRadioThemePorcelainInk
		wr.LanguageFilterMode = WorldRadioFilterWhitelist
		wr.WhitelistLanguages = []string{"JA", "fr-FR", "ja", "invalid_lang"}
		wr.AutoRoamMinutes = 30
		wr.TotalListenMinutes = 42
		wr.ExploredCountries = []string{"jp", "is", "JP", "bad"}
		wr.Favorites = []WorldRadioFavorite{
			{
				StationUUID: "st-tokyo-1",
				Name:        "J-Wave Jazz",
				CountryCode: "jp",
				City:        "Tokyo",
				Lat:         35.6762,
				Lon:         139.6503,
				StreamURL:   "https://stream.example.jp/jazz.mp3",
				HTTPSReady:  true,
			},
		}
		wr.CustomStations = []WorldRadioFavorite{
			{
				Name:        "BYO Lisbon",
				CountryCode: "pt",
				City:        "Lisbon",
				Lat:         38.7223,
				Lon:         -9.1393,
				StreamURL:   "https://stream.example.pt/fado.aac",
			},
			{
				Name:      "Blocked HTTP Stream",
				StreamURL: "http://insecure.example.com/live.mp3",
			},
		}
		return nil
	})
	if err != nil {
		t.Fatalf("UpdateWorldRadioPreferences: %v", err)
	}

	if updated.GlobeTheme != WorldRadioThemePorcelainInk {
		t.Fatalf("GlobeTheme = %q, want %q", updated.GlobeTheme, WorldRadioThemePorcelainInk)
	}
	if !slices.Equal(updated.WhitelistLanguages, []string{"ja", "fr"}) {
		t.Fatalf("WhitelistLanguages = %v, want [ja fr]", updated.WhitelistLanguages)
	}
	if !slices.Equal(updated.ExploredCountries, []string{"JP", "IS"}) {
		t.Fatalf("ExploredCountries = %v, want [JP IS]", updated.ExploredCountries)
	}
	if len(updated.CustomStations) != 1 || !updated.CustomStations[0].HTTPSReady {
		t.Fatalf("expected only HTTPS custom station retained, got %+v", updated.CustomStations)
	}

	// Reopen from disk and confirm clean round-trip.
	reopened := NewStore(NewFilePreferencesBackend(prefsPath), NewFileSecretsBackend(secretsPath))
	reloaded := reopened.WorldRadioPreferences()
	if !reloaded.Equal(updated) {
		t.Fatalf("reloaded prefs mismatch:\ngot:  %+v\nwant: %+v", reloaded, updated)
	}
}

func TestWorldRadioPreferencesCapsAndSanitization(t *testing.T) {
	favs := make([]WorldRadioFavorite, 0, 225)
	for i := 0; i < 225; i++ {
		favs = append(favs, WorldRadioFavorite{
			StationUUID: fmt.Sprintf("station-%03d", i),
			Name:        fmt.Sprintf("Station %03d", i),
			CountryCode: "de",
			Lat:         999,
			Lon:         -999,
			StreamURL:   fmt.Sprintf("https://radio.example.org/stream/%d.mp3", i),
			HTTPSReady:  true,
		})
	}
	norm := NormalizeWorldRadioPreferences(WorldRadioPreferences{
		Favorites:          favs,
		LanguageFilterMode: "bogus",
		GlobeTheme:         "neon_purple",
		AutoRoamMinutes:    17,
		TotalListenMinutes: -12,
	})
	if len(norm.Favorites) != WorldRadioMaxFavorites {
		t.Fatalf("Favorites capped len = %d, want %d", len(norm.Favorites), WorldRadioMaxFavorites)
	}
	if norm.Favorites[0].Lat != 90 || norm.Favorites[0].Lon != -180 {
		t.Fatalf("coordinates not clamped: lat=%v lon=%v", norm.Favorites[0].Lat, norm.Favorites[0].Lon)
	}
	if norm.LanguageFilterMode != WorldRadioFilterSkipKnown {
		t.Fatalf("LanguageFilterMode = %q, want %q", norm.LanguageFilterMode, WorldRadioFilterSkipKnown)
	}
	if norm.GlobeTheme != WorldRadioThemeNocturneBrass {
		t.Fatalf("GlobeTheme = %q, want %q", norm.GlobeTheme, WorldRadioThemeNocturneBrass)
	}
	if norm.AutoRoamMinutes != 0 || norm.TotalListenMinutes != 0 {
		t.Fatalf("invalid timers not normalized: roam=%d listen=%d", norm.AutoRoamMinutes, norm.TotalListenMinutes)
	}

	// Spoofed https_ready=true on an http:// URL must be forced false.
	spoofed, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
		StationUUID: "spoof",
		Name:        "Cleartext",
		StreamURL:   "http://radio.example.com/live",
		HTTPSReady:  true,
	}, false)
	if !ok || spoofed.HTTPSReady {
		t.Fatalf("expected http:// favorite to have HTTPSReady=false, got ok=%v fav=%+v", ok, spoofed)
	}
}

func TestWorldRadioExportImportSchemaV2RoundTrip(t *testing.T) {
	original := NormalizeWorldRadioPreferences(WorldRadioPreferences{
		Favorites: []WorldRadioFavorite{
			{
				StationUUID: "uuid-reykjavik",
				Name:        "RUV Ras 2",
				CountryCode: "IS",
				City:        "Reykjavik",
				Lat:         64.1466,
				Lon:         -21.9426,
				StreamURL:   "https://ruv-radio-live.akamaized.net/ras2.m3u8",
				HTTPSReady:  true,
			},
		},
		ExploredCountries:  []string{"IS", "JP", "PT"},
		SkipKnownLanguages: []string{"zh", "en"},
		LanguageFilterMode: WorldRadioFilterSkipKnown,
		WhitelistLanguages: []string{"is", "ja"},
		GlobeTheme:         WorldRadioThemeDotscapeGlass,
		AutoRoamMinutes:    15,
		TotalListenMinutes: 95,
		CustomStations: []WorldRadioFavorite{
			{
				StationUUID: "custom-byo",
				Name:        "My HTTPS Stream",
				CountryCode: "CH",
				City:        "Zurich",
				Lat:         47.3769,
				Lon:         8.5417,
				StreamURL:   "https://stream.srg-ssr.ch/m/rsj/mp3_128",
				HTTPSReady:  true,
			},
		},
	})

	exported, err := ExportWorldRadioClientPreferences(original)
	if err != nil {
		t.Fatalf("ExportWorldRadioClientPreferences: %v", err)
	}

	// Verify exact LingerX Schema v2.0 envelope keys.
	var rawMap map[string]any
	if err := json.Unmarshal(exported, &rawMap); err != nil {
		t.Fatalf("unmarshal exported JSON: %v", err)
	}
	if int(rawMap["schema_version"].(float64)) != WorldRadioClientPreferencesSchemaVersion {
		t.Fatalf("schema_version = %v, want %d", rawMap["schema_version"], WorldRadioClientPreferencesSchemaVersion)
	}
	cp, ok := rawMap["client_preferences"].(map[string]any)
	if !ok || cp["world_radio"] == nil {
		t.Fatalf("expected client_preferences.world_radio in envelope: %s", string(exported))
	}

	imported, err := ImportWorldRadioClientPreferences(exported)
	if err != nil {
		t.Fatalf("ImportWorldRadioClientPreferences(envelope): %v", err)
	}
	if !imported.Equal(original) {
		t.Fatalf("round-trip mismatch:\ngot:  %+v\nwant: %+v", imported, original)
	}

	// Also accepts direct world_radio wrapper and bare payload.
	bare, err := json.Marshal(original)
	if err != nil {
		t.Fatalf("marshal bare: %v", err)
	}
	importedBare, err := ImportWorldRadioClientPreferences(bare)
	if err != nil || !importedBare.Equal(original) {
		t.Fatalf("bare import mismatch: err=%v got=%+v", err, importedBare)
	}

	// Rejects empty and oversized payloads.
	if _, err := ImportWorldRadioClientPreferences([]byte("   ")); err == nil {
		t.Fatal("expected error for empty import JSON")
	}
	oversized := []byte(`{"globe_theme":"` + strings.Repeat("a", WorldRadioMaxImportBytes+16) + `"}`)
	if _, err := ImportWorldRadioClientPreferences(oversized); err == nil {
		t.Fatal("expected error for oversized import JSON")
	}
}

func TestWorldRadioConcurrentStoreUpdatesRaceSafe(t *testing.T) {
	store := NewStore(NewMemoryPreferencesBackend(), NewMemorySecretsBackend())
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, err := store.UpdateWorldRadioPreferences(func(wr *WorldRadioPreferences) error {
				wr.TotalListenMinutes += 1
				wr.ExploredCountries = append(wr.ExploredCountries, fmt.Sprintf("%c%c", 'A'+(idx%26), 'A'+((idx+3)%26)))
				return nil
			})
			if err != nil {
				t.Errorf("concurrent update %d failed: %v", idx, err)
			}
			_ = store.Preferences()
		}(i)
	}
	wg.Wait()
	final := store.WorldRadioPreferences()
	if final.TotalListenMinutes != 16 {
		t.Fatalf("TotalListenMinutes = %d, want 16", final.TotalListenMinutes)
	}
}

func TestWorldRadioCrossPlatformGoldenFixturesAndRejectInvalid(t *testing.T) {
	rawFixture, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "fixtures", "world-radio-preferences-vectors.json"))
	if err != nil {
		t.Fatalf("read shared golden fixture: %v", err)
	}
	var vectors struct {
		CanonicalV2Envelope          json.RawMessage   `json:"canonical_v2_envelope"`
		CanonicalAutoThemeEnvelope   json.RawMessage   `json:"canonical_auto_theme_envelope"`
		LegacyWebV1ClientPreferences json.RawMessage   `json:"legacy_web_v1_client_preferences"`
		LegacyMobileV2Envelope       json.RawMessage   `json:"legacy_mobile_v2_envelope"`
		InvalidPayloads              []json.RawMessage `json:"invalid_payloads"`
	}
	if err := json.Unmarshal(rawFixture, &vectors); err != nil {
		t.Fatalf("unmarshal golden fixture: %v", err)
	}

	// 1. Legacy Web v1 camelCase + kebab-case payload restores 100% losslessly.
	webV1, err := ImportWorldRadioClientPreferences(vectors.LegacyWebV1ClientPreferences)
	if err != nil {
		t.Fatalf("ImportWorldRadioClientPreferences(legacy Web v1): %v", err)
	}
	if len(webV1.Favorites) != 1 || webV1.Favorites[0].StationUUID != "st-fip-paris" || webV1.Favorites[0].StreamURL != "https://icecast.radiofrance.fr/fip-midfi.mp3" {
		t.Fatalf("legacy Web v1 favorites mismatch: %+v", webV1.Favorites)
	}
	if !slices.Equal(webV1.ExploredCountries, []string{"FR", "JP"}) {
		t.Fatalf("legacy Web v1 explored_countries = %v, want [FR JP]", webV1.ExploredCountries)
	}
	if !slices.Equal(webV1.SkipKnownLanguages, []string{"zh", "en", "fr"}) {
		t.Fatalf("legacy Web v1 skip_known_languages = %v, want [zh en fr]", webV1.SkipKnownLanguages)
	}
	if webV1.LanguageFilterMode != WorldRadioFilterWhitelist || !slices.Equal(webV1.WhitelistLanguages, []string{"ja", "is"}) {
		t.Fatalf("legacy Web v1 language filter mismatch: mode=%q wl=%v", webV1.LanguageFilterMode, webV1.WhitelistLanguages)
	}
	if webV1.GlobeTheme != WorldRadioThemeDotscapeGlass || webV1.AutoRoamMinutes != 30 || webV1.TotalListenMinutes != 42 {
		t.Fatalf("legacy Web v1 prefs mismatch: %+v", webV1)
	}
	if len(webV1.CustomStations) != 1 || webV1.CustomStations[0].StationUUID != "custom-zurich-jazz" {
		t.Fatalf("legacy Web v1 custom_stations mismatch: %+v", webV1.CustomStations)
	}

	// 2. Canonical v2 envelope matches legacy Web v1 result identically.
	canon, err := ImportWorldRadioClientPreferences(vectors.CanonicalV2Envelope)
	if err != nil {
		t.Fatalf("ImportWorldRadioClientPreferences(canonical v2): %v", err)
	}
	if !canon.Equal(webV1) {
		t.Fatalf("canonical v2 vs legacy Web v1 mismatch:\ncanon: %+v\nwebV1: %+v", canon, webV1)
	}

	// 3. "auto" globe theme & "all" language filter mode are preserved safely.
	autoPrefs, err := ImportWorldRadioClientPreferences(vectors.CanonicalAutoThemeEnvelope)
	if err != nil {
		t.Fatalf("ImportWorldRadioClientPreferences(auto theme): %v", err)
	}
	if autoPrefs.GlobeTheme != WorldRadioThemeAuto || autoPrefs.LanguageFilterMode != WorldRadioFilterAll {
		t.Fatalf("expected globe_theme=auto and filter_mode=all, got %+v", autoPrefs)
	}

	// 4. Every invalid or unrecognized payload must return an explicit error.
	for i, bad := range vectors.InvalidPayloads {
		if _, err := ParseWorldRadioClientPreferences(bad); err == nil {
			t.Fatalf("invalid_payloads[%d] (%s) succeeded unexpectedly", i, string(bad))
		}
	}
}

func TestWorldRadioURLGuardRejectsSSRFIMDSCredentialsAndOversized(t *testing.T) {
	oversizedHTTPS := "https://radio.example.com/" + strings.Repeat("a", WorldRadioMaxStreamURLLength)
	oversizedHTTPIMDS := "http://169.254.169.254/latest/meta-data/" + strings.Repeat("x", 5000)

	blockedTargets := []string{
		"https://127.0.0.1:8443/stream",
		"https://127.255.255.254/stream",
		"https://localhost:8443/stream",
		"https://LOCALHOST./stream",
		"https://api.localhost/stream",
		"https://[::1]/stream",
		"https://[::1]:8443/stream",
		"https://0.0.0.0:8443/stream",
		"https://0.1.2.3/stream",
		"https://[::]/stream",
		"https://10.0.0.1/internal",
		"https://172.16.5.4/stream",
		"https://172.31.255.254/stream",
		"https://192.168.1.10/stream",
		"https://100.64.0.1/stream",
		"https://100.100.100.200/latest/meta-data/",
		"https://169.254.169.254/latest/meta-data/",
		"https://169.254.0.1/stream",
		"https://[fe80::1]/stream",
		"https://[fe80::1%25en0]/stream",
		"https://[fd00:ec2::254]/latest/meta-data/",
		"https://[fd00:ec2::254%25en0]/latest/meta-data/",
		"https://[2606:4700:4700::1111%25en0]/stream",
		"https://[fc00::1]/stream",
		"https://[fd12:3456:789a::1]/stream",
		"https://[fec0::1]/stream",
		"https://224.0.0.1/stream",
		"https://240.0.0.1/stream",
		"https://255.255.255.255/stream",
		"https://[ff02::1]/stream",
		"https://[::ffff:127.0.0.1]/stream",
		"https://[::ffff:169.254.169.254]/stream",
		"https://[::127.0.0.1]/stream",
		"https://[::ffff:0:127.0.0.1]/stream",
		"https://[64:ff9b::7f00:1]/stream",
		"https://[2002:7f00:1::]/stream",
		"https://[2001::1]/stream",
		"https://[2001:db8::1]/stream",
		"https://192.0.2.1/stream",
		"https://198.18.0.1/stream",
		"https://198.51.100.1/stream",
		"https://203.0.113.1/stream",
		"https://0177.0.0.1/stream",
		"https://2130706433/stream",
		"https://2852039166/latest/meta-data/",
		"https://0x7f000001/stream",
		"https://0xa9fea9fe/latest/meta-data/",
		"https://127.1/stream",
		"https://127.0.1/stream",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://metadata.goog/computeMetadata/v1/",
		"https://metadata.goog./computeMetadata/v1/",
		"https://instance-data.ec2.internal/latest/meta-data/",
		"https://metadata.azure.internal/metadata/instance",
		"https://mac-studio.local/stream",
		"https://service.internal/stream",
		"https://router.home.arpa/stream",
		"https://intranet/stream",
		"https://user:secretpass@radio.example.com/live.mp3",
		"https://user@radio.example.com/live.mp3",
		"https://:secret@radio.example.com/live.mp3",
		"https://@radio.example.com/live.mp3",
		"http://alice:supersecret@internal.corp/stream",
		"http://alice:supersecret@radio.example.com/stream",
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:8000/stream",
		"http://10.0.0.1/internal",
		"http://[fd00:ec2::254]/latest/meta-data/",
		"file:///etc/passwd",
		"ftp://93.184.216.34/stream.mp3",
		"gopher://93.184.216.34/1",
		"javascript:alert(1)",
		"https://radio.example.com/live\r\n",
		"https://radio.example.com:0/live",
		"https://radio.example.com:99999/live",
		oversizedHTTPS,
		oversizedHTTPIMDS,
	}

	for _, raw := range blockedTargets {
		if got, err := ValidateWorldRadioHTTPSURL(raw); err == nil {
			t.Errorf("ValidateWorldRadioHTTPSURL(%q) = %q, want error", raw, got)
		}
		if fav, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
			StationUUID: "adv-https",
			Name:        "Adversarial",
			StreamURL:   raw,
			HTTPSReady:  true,
		}, true); ok {
			t.Errorf("NormalizeWorldRadioFavorite(%q, requireHTTPS=true) succeeded: %+v", raw, fav)
		}
		if fav, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
			StationUUID: "adv-any",
			Name:        "Adversarial",
			StreamURL:   raw,
			HTTPSReady:  false,
		}, false); ok {
			t.Errorf("NormalizeWorldRadioFavorite(%q, requireHTTPS=false) succeeded: %+v", raw, fav)
		}
		// Also verify http:// variant for every https:// adversarial URL.
		if strings.HasPrefix(raw, "https://") {
			httpVariant := "http://" + strings.TrimPrefix(raw, "https://")
			if fav, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
				StationUUID: "adv-http-variant",
				Name:        "Adversarial HTTP",
				StreamURL:   httpVariant,
			}, false); ok {
				t.Errorf("NormalizeWorldRadioFavorite(%q, requireHTTPS=false) succeeded: %+v", httpVariant, fav)
			}
		}
	}

	// Valid public HTTPS stream URLs (including exact 2048-byte boundary and public IP literals) pass.
	exactPrefix := "https://radio.example.com/"
	exactMaxHTTPS := exactPrefix + strings.Repeat("a", WorldRadioMaxStreamURLLength-len(exactPrefix))
	allowedHTTPS := []string{
		"https://ice1.somafm.com/groovesalad-128-mp3",
		"HTTPS://icecast.radiofrance.fr/fip-midfi.mp3",
		"https://93.184.216.34:8443/live",
		"https://[2606:2800:220:1:248:1893:25c8:1946]:8443/stream",
		"https://[::ffff:93.184.216.34]/stream",
		exactMaxHTTPS,
	}
	for _, raw := range allowedHTTPS {
		clean, err := ValidateWorldRadioHTTPSURL(raw)
		if err != nil {
			t.Errorf("ValidateWorldRadioHTTPSURL(%q) returned unexpected error: %v", raw, err)
			continue
		}
		if !strings.HasPrefix(clean, "https://") {
			t.Errorf("ValidateWorldRadioHTTPSURL(%q) = %q, want canonical https://", raw, clean)
		}
		fav, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
			StationUUID: "valid-https",
			Name:        "Valid Public Station",
			StreamURL:   raw,
		}, true)
		if !ok || !fav.HTTPSReady {
			t.Errorf("NormalizeWorldRadioFavorite(%q, true) = (%+v, %v), want ok+HTTPSReady", raw, fav, ok)
		}
	}

	// Exact 2049-byte public HTTP URL must be rejected even with requireHTTPS=false.
	httpOverPrefix := "http://radio.example.com/"
	oversizedPublicHTTP := httpOverPrefix + strings.Repeat("b", WorldRadioMaxStreamURLLength-len(httpOverPrefix)+1)
	if fav, ok := NormalizeWorldRadioFavorite(WorldRadioFavorite{
		StationUUID: "oversized-http",
		StreamURL:   oversizedPublicHTTP,
	}, false); ok {
		t.Fatalf("NormalizeWorldRadioFavorite(2049-byte http, false) succeeded: %+v", fav)
	}
}

func TestWorldRadioURLGuardParityWithSharedNetaddrVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "secguard-go", "netaddr", "testdata", "vectors.json"))
	if err != nil {
		t.Fatalf("read shared netaddr vectors: %v", err)
	}
	var vf struct {
		IPVectors []struct {
			Input  string `json:"input"`
			Public bool   `json:"public"`
		} `json:"ip_vectors"`
		HostVectors []struct {
			Input           string `json:"input"`
			PublicHostValid bool   `json:"public_host_valid"`
		} `json:"host_vectors"`
	}
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal shared netaddr vectors: %v", err)
	}
	for _, tc := range vf.IPVectors {
		addr, parseErr := netip.ParseAddr(tc.Input)
		if parseErr != nil {
			t.Fatalf("ParseAddr(%q): %v", tc.Input, parseErr)
		}
		if got := isWorldRadioPublicIP(addr); got != tc.Public {
			t.Errorf("isWorldRadioPublicIP(%q) = %v, want %v", tc.Input, got, tc.Public)
		}
	}
	for _, tc := range vf.HostVectors {
		got := validateWorldRadioPublicHost(tc.Input) == nil
		if got != tc.PublicHostValid {
			t.Errorf("validateWorldRadioPublicHost(%q) valid=%v, want %v", tc.Input, got, tc.PublicHostValid)
		}
	}
}
