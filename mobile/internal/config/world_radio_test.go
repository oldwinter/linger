package config

import (
	"encoding/json"
	"fmt"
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
