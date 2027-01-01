package corebridge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func dispatchWorldRadio(t *testing.T, rt *Runtime, actionType string, payload any) ActionResponse {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload for %s: %v", actionType, err)
		}
		rawPayload = b
	}
	reqBytes, err := json.Marshal(ActionRequest{
		V:       SchemaVersion,
		ID:      "req-" + actionType,
		Type:    actionType,
		Payload: rawPayload,
	})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	respBytes, _ := rt.Dispatch(reqBytes)
	var resp ActionResponse
	if err := json.Unmarshal(respBytes, &resp); err != nil {
		t.Fatalf("unmarshal response for %s: %v (raw=%s)", actionType, err, string(respBytes))
	}
	return resp
}

func decodeWorldRadioPrefsField(t *testing.T, data any) WorldRadioPreferencesDTO {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatalf("marshal data: %v", err)
	}
	var env struct {
		Prefs WorldRadioPreferencesDTO `json:"prefs"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("unmarshal prefs field: %v (raw=%s)", err, string(raw))
	}
	return env.Prefs
}

func marshalWorldRadioStartConfig(t *testing.T, dataDir string, platform string) []byte {
	t.Helper()
	cfgJSON, err := json.Marshal(StartConfig{
		DataDir:        dataDir,
		Platform:       platform,
		AutoConnect:    false,
		StartDiscovery: false,
	})
	if err != nil {
		t.Fatalf("marshal StartConfig: %v", err)
	}
	return cfgJSON
}

func TestWorldRadioStartConfigJSONEscapesWindowsPaths(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		dataDir string
	}{
		{
			name:    "windows_temp_dir_backslash_U",
			dataDir: `C:\Users\Administrator\AppData\Local\Temp\TestWorldRadio123`,
		},
		{
			name:    "windows_nested_with_quotes_and_escapes",
			dataDir: `C:\Users\name\nested\test "quoted"\tab\new`,
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cfgJSON := marshalWorldRadioStartConfig(t, tc.dataDir, "")
			if !json.Valid(cfgJSON) {
				t.Fatalf("expected valid JSON for %q, got %s", tc.dataDir, string(cfgJSON))
			}
			var decoded StartConfig
			if err := json.Unmarshal(cfgJSON, &decoded); err != nil {
				t.Fatalf("unmarshal StartConfig for %q: %v (raw=%s)", tc.dataDir, err, string(cfgJSON))
			}
			if decoded.DataDir != tc.dataDir {
				t.Fatalf("decoded DataDir = %q, want %q", decoded.DataDir, tc.dataDir)
			}
			if decoded.AutoConnect || decoded.StartDiscovery {
				t.Fatalf("expected AutoConnect=false and StartDiscovery=false, got %+v", decoded)
			}
		})
	}
}

func TestWorldRadioActionsLifecycleAndExportImport(t *testing.T) {
	t.Parallel()
	rt, err := Start(marshalWorldRadioStartConfig(t, t.TempDir(), "android"), newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// 1. Default preferences
	resp := dispatchWorldRadio(t, rt, "worldRadio.getPreferences", nil)
	if !resp.OK {
		t.Fatalf("worldRadio.getPreferences failed: %+v", resp)
	}
	prefs := decodeWorldRadioPrefsField(t, resp.Data)
	if prefs.LanguageFilterMode != config.WorldRadioFilterSkipKnown ||
		prefs.GlobeTheme != config.WorldRadioThemeNocturneBrass ||
		len(prefs.SkipKnownLanguages) != 2 {
		t.Fatalf("unexpected default prefs: %+v", prefs)
	}

	// 2. Toggle favorite on and off
	station := config.WorldRadioFavorite{
		StationUUID: "uuid-fip-paris",
		Name:        "FIP Paris",
		CountryCode: "FR",
		City:        "Paris",
		Lat:         48.8566,
		Lon:         2.3522,
		StreamURL:   "https://icecast.radiofrance.fr/fip-midfi.mp3",
		HTTPSReady:  true,
	}
	addResp := dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", map[string]any{"station": station})
	if !addResp.OK {
		t.Fatalf("toggleFavorite add failed: %+v", addResp)
	}
	afterAdd := decodeWorldRadioPrefsField(t, addResp.Data)
	if len(afterAdd.Favorites) != 1 || afterAdd.Favorites[0].StationUUID != "uuid-fip-paris" {
		t.Fatalf("expected 1 favorite after add, got %+v", afterAdd.Favorites)
	}

	// Toggle same station off
	remResp := dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", map[string]any{"station_uuid": "uuid-fip-paris"})
	if !remResp.OK {
		t.Fatalf("toggleFavorite remove failed: %+v", remResp)
	}
	afterRem := decodeWorldRadioPrefsField(t, remResp.Data)
	if len(afterRem.Favorites) != 0 {
		t.Fatalf("expected 0 favorites after toggle off, got %+v", afterRem.Favorites)
	}

	// Re-add favorite for export test
	if !dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", station).OK {
		t.Fatal("failed re-adding favorite")
	}

	// 3. Set filters (partial update preserves other fields)
	fltResp := dispatchWorldRadio(t, rt, "worldRadio.setFilters", map[string]any{
		"language_filter_mode": "whitelist",
		"whitelist_languages":  []string{"ja", "fr"},
		"globe_theme":          "dotscape_glass",
		"auto_roam_minutes":    30,
	})
	if !fltResp.OK {
		t.Fatalf("setFilters failed: %+v", fltResp)
	}
	afterFlt := decodeWorldRadioPrefsField(t, fltResp.Data)
	if afterFlt.LanguageFilterMode != "whitelist" ||
		afterFlt.GlobeTheme != "dotscape_glass" ||
		afterFlt.AutoRoamMinutes != 30 ||
		len(afterFlt.WhitelistLanguages) != 2 {
		t.Fatalf("unexpected prefs after setFilters: %+v", afterFlt)
	}

	// 4. Record listen minutes + explored country
	listenResp := dispatchWorldRadio(t, rt, "worldRadio.recordListen", map[string]any{
		"minutes":      12,
		"country_code": "fr",
	})
	if !listenResp.OK {
		t.Fatalf("recordListen failed: %+v", listenResp)
	}
	afterListen := decodeWorldRadioPrefsField(t, listenResp.Data)
	if afterListen.TotalListenMinutes != 12 || len(afterListen.ExploredCountries) != 1 || afterListen.ExploredCountries[0] != "FR" {
		t.Fatalf("unexpected prefs after recordListen: %+v", afterListen)
	}

	// Negative minutes rejected
	badListen := dispatchWorldRadio(t, rt, "worldRadio.recordListen", map[string]any{"minutes": -5})
	if badListen.OK || badListen.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for negative minutes, got %+v", badListen)
	}

	// 5. Add custom HTTPS station; reject cleartext HTTP station
	httpReject := dispatchWorldRadio(t, rt, "worldRadio.addCustomStation", map[string]any{
		"name":       "Insecure Stream",
		"stream_url": "http://cleartext.example.com/radio.mp3",
	})
	if httpReject.OK || httpReject.Code != "INSECURE_STREAM_URL" {
		t.Fatalf("expected INSECURE_STREAM_URL for http:// custom station, got %+v", httpReject)
	}

	customOK := dispatchWorldRadio(t, rt, "worldRadio.addCustomStation", map[string]any{
		"name":         "Zurich Jazz BYO",
		"country_code": "CH",
		"city":         "Zurich",
		"lat":          47.3769,
		"lon":          8.5417,
		"stream_url":   "https://stream.srg-ssr.ch/m/rsj/mp3_128",
	})
	if !customOK.OK {
		t.Fatalf("addCustomStation HTTPS failed: %+v", customOK)
	}
	afterCustom := decodeWorldRadioPrefsField(t, customOK.Data)
	if len(afterCustom.CustomStations) != 1 || !afterCustom.CustomStations[0].HTTPSReady {
		t.Fatalf("expected 1 HTTPS custom station, got %+v", afterCustom.CustomStations)
	}

	// 6. Export Schema v2.0 JSON
	expResp := dispatchWorldRadio(t, rt, "worldRadio.exportPreferences", nil)
	if !expResp.OK {
		t.Fatalf("exportPreferences failed: %+v", expResp)
	}
	rawExp, _ := json.Marshal(expResp.Data)
	var expDTO WorldRadioExportResultDTO
	if err := json.Unmarshal(rawExp, &expDTO); err != nil {
		t.Fatalf("unmarshal export DTO: %v", err)
	}
	if expDTO.SchemaVersion != config.WorldRadioClientPreferencesSchemaVersion || expDTO.JSON == "" {
		t.Fatalf("unexpected export DTO: %+v", expDTO)
	}

	// 7. Import into a brand-new Runtime and confirm full parity
	rt2, err := Start(marshalWorldRadioStartConfig(t, t.TempDir(), ""), newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start rt2: %v", err)
	}
	defer func() { _ = rt2.Stop() }()

	impResp := dispatchWorldRadio(t, rt2, "worldRadio.importPreferences", map[string]any{
		"json": expDTO.JSON,
	})
	if !impResp.OK {
		t.Fatalf("importPreferences failed: %+v", impResp)
	}
	imported := decodeWorldRadioPrefsField(t, impResp.Data)
	if imported.GlobeTheme != "dotscape_glass" ||
		imported.TotalListenMinutes != 12 ||
		len(imported.Favorites) != 1 ||
		len(imported.CustomStations) != 1 ||
		len(imported.ExploredCountries) != 1 {
		t.Fatalf("imported preferences mismatch: %+v", imported)
	}
}

func TestWorldRadioActionsConcurrentDispatchRace(t *testing.T) {
	t.Parallel()
	rt, err := Start(marshalWorldRadioStartConfig(t, t.TempDir(), ""), newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r1 := dispatchWorldRadio(t, rt, "worldRadio.recordListen", map[string]any{
				"minutes":      1,
				"country_code": "JP",
			})
			if !r1.OK {
				t.Errorf("concurrent recordListen %d failed: %+v", idx, r1)
			}
			_ = dispatchWorldRadio(t, rt, "worldRadio.getPreferences", nil)
		}(i)
	}
	wg.Wait()

	finalResp := dispatchWorldRadio(t, rt, "worldRadio.getPreferences", nil)
	prefs := decodeWorldRadioPrefsField(t, finalResp.Data)
	if prefs.TotalListenMinutes != 12 {
		t.Fatalf("TotalListenMinutes = %d, want 12", prefs.TotalListenMinutes)
	}
}

func TestWorldRadioCrossPlatformImportMergesSafelyAndRejectsInvalidPayloads(t *testing.T) {
	t.Parallel()
	rawFixture, err := os.ReadFile(filepath.Join("..", "..", "contracts", "fixtures", "world-radio-preferences-vectors.json"))
	if err != nil {
		t.Fatalf("read shared golden fixture: %v", err)
	}
	var vectors struct {
		CanonicalV2Envelope          json.RawMessage   `json:"canonical_v2_envelope"`
		CanonicalAutoThemeEnvelope   json.RawMessage   `json:"canonical_auto_theme_envelope"`
		LegacyWebV1ClientPreferences json.RawMessage   `json:"legacy_web_v1_client_preferences"`
		InvalidPayloads              []json.RawMessage `json:"invalid_payloads"`
	}
	if err := json.Unmarshal(rawFixture, &vectors); err != nil {
		t.Fatalf("unmarshal golden fixture: %v", err)
	}

	rt, err := Start(marshalWorldRadioStartConfig(t, t.TempDir(), ""), newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Seed pre-existing Mobile favorite, explored country, and listen time.
	favResp := dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", map[string]any{
		"station_uuid": "st-berlin-local",
		"name":         "Berlin FluxFM",
		"country_code": "DE",
		"city":         "Berlin",
		"lat":          52.52,
		"lon":          13.405,
		"stream_url":   "https://streams.fluxfm.de/live/mp3-320/streams.fluxfm.de/",
		"https_ready":  true,
	})
	if !favResp.OK {
		t.Fatalf("seed favorite failed: %+v", favResp)
	}
	listenResp := dispatchWorldRadio(t, rt, "worldRadio.recordListen", map[string]any{
		"minutes":      20,
		"country_code": "DE",
	})
	if !listenResp.OK {
		t.Fatalf("seed listen failed: %+v", listenResp)
	}

	// 1. Invalid / unrecognized payloads MUST fail closed and MUST NOT wipe existing favorites.
	for i, bad := range append(vectors.InvalidPayloads, json.RawMessage(`"{broken json"`)) {
		resp := dispatchWorldRadio(t, rt, "worldRadio.importPreferences", map[string]any{
			"json": string(bad),
		})
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("invalid payload [%d] (%s) expected INVALID_PAYLOAD, got %+v", i, string(bad), resp)
		}
	}
	afterBad := decodeWorldRadioPrefsField(t, dispatchWorldRadio(t, rt, "worldRadio.getPreferences", nil).Data)
	if len(afterBad.Favorites) != 1 || afterBad.Favorites[0].StationUUID != "st-berlin-local" || afterBad.TotalListenMinutes != 20 {
		t.Fatalf("invalid imports mutated pre-existing preferences: %+v", afterBad)
	}

	// 2. Import real Web v1 camelCase export JSON -> merges cleanly without wiping Berlin favorite.
	impWebV1 := dispatchWorldRadio(t, rt, "worldRadio.importPreferences", map[string]any{
		"json": string(vectors.LegacyWebV1ClientPreferences),
	})
	if !impWebV1.OK {
		t.Fatalf("importPreferences(legacy Web v1) failed: %+v", impWebV1)
	}
	merged := decodeWorldRadioPrefsField(t, impWebV1.Data)
	if len(merged.Favorites) != 2 || merged.Favorites[0].StationUUID != "st-berlin-local" || merged.Favorites[1].StationUUID != "st-fip-paris" {
		t.Fatalf("expected merged favorites [st-berlin-local, st-fip-paris], got %+v", merged.Favorites)
	}
	if !slices.Equal(merged.ExploredCountries, []string{"DE", "FR", "JP"}) {
		t.Fatalf("expected merged explored_countries [DE FR JP], got %v", merged.ExploredCountries)
	}
	if merged.GlobeTheme != config.WorldRadioThemeDotscapeGlass ||
		merged.LanguageFilterMode != config.WorldRadioFilterWhitelist ||
		!slices.Equal(merged.WhitelistLanguages, []string{"ja", "is"}) ||
		!slices.Equal(merged.SkipKnownLanguages, []string{"zh", "en", "fr"}) ||
		merged.AutoRoamMinutes != 30 ||
		merged.TotalListenMinutes != 42 ||
		len(merged.CustomStations) != 1 ||
		merged.CustomStations[0].StationUUID != "custom-zurich-jazz" {
		t.Fatalf("merged Web v1 prefs mismatch: %+v", merged)
	}

	// 3. Importing canonical auto-theme payload preserves "auto" and keeps prior favorites + max listen minutes.
	impAuto := dispatchWorldRadio(t, rt, "worldRadio.importPreferences", map[string]any{
		"json": string(vectors.CanonicalAutoThemeEnvelope),
	})
	if !impAuto.OK {
		t.Fatalf("importPreferences(canonical auto) failed: %+v", impAuto)
	}
	afterAuto := decodeWorldRadioPrefsField(t, impAuto.Data)
	if afterAuto.GlobeTheme != config.WorldRadioThemeAuto ||
		afterAuto.LanguageFilterMode != config.WorldRadioFilterAll ||
		afterAuto.TotalListenMinutes != 42 ||
		len(afterAuto.Favorites) != 3 {
		t.Fatalf("after auto import mismatch: %+v", afterAuto)
	}

	// 4. Exported Mobile JSON conforms to canonical Schema v2 envelope with all merged items.
	expResp := dispatchWorldRadio(t, rt, "worldRadio.exportPreferences", nil)
	if !expResp.OK {
		t.Fatalf("exportPreferences failed: %+v", expResp)
	}
	rawExp, _ := json.Marshal(expResp.Data)
	var expDTO WorldRadioExportResultDTO
	if err := json.Unmarshal(rawExp, &expDTO); err != nil {
		t.Fatalf("unmarshal export DTO: %v", err)
	}
	roundTrip, err := config.ImportWorldRadioClientPreferences([]byte(expDTO.JSON))
	if err != nil {
		t.Fatalf("round-trip parse Mobile export: %v", err)
	}
	if roundTrip.GlobeTheme != config.WorldRadioThemeAuto || len(roundTrip.Favorites) != 3 || len(roundTrip.CustomStations) != 1 {
		t.Fatalf("Mobile export round-trip mismatch: %+v", roundTrip)
	}
}

func TestWorldRadioActionsRejectSSRFIMDSCredentialsAndOversizedURLs(t *testing.T) {
	t.Parallel()
	rt, err := Start(marshalWorldRadioStartConfig(t, t.TempDir(), ""), newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Seed one valid favorite so we verify rejected calls never mutate existing state.
	seedResp := dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", map[string]any{
		"station_uuid": "st-valid-seed",
		"name":         "FIP Paris",
		"country_code": "FR",
		"stream_url":   "https://icecast.radiofrance.fr/fip-midfi.mp3",
		"https_ready":  true,
	})
	if !seedResp.OK {
		t.Fatalf("seed favorite failed: %+v", seedResp)
	}

	oversizedHTTPIMDS := "http://169.254.169.254/latest/meta-data/" + strings.Repeat("a", 5000)
	adversarialURLs := []string{
		"https://127.0.0.1:8443/stream",
		"https://169.254.169.254/latest/meta-data/",
		"https://[::1]/stream",
		"https://[fd00:ec2::254]/latest/meta-data/",
		"https://[fe80::1%25en0]/stream",
		"https://10.0.0.1/internal",
		"https://100.100.100.200/latest/meta-data/",
		"https://0177.0.0.1/stream",
		"https://2130706433/stream",
		"https://0x7f000001/stream",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://user:secretpass@radio.example.com/live.mp3",
		"http://alice:supersecret@internal.corp/stream",
		oversizedHTTPIMDS,
	}

	for _, badURL := range adversarialURLs {
		customResp := dispatchWorldRadio(t, rt, "worldRadio.addCustomStation", map[string]any{
			"name":       "Malicious Custom",
			"stream_url": badURL,
		})
		if customResp.OK || customResp.Code != "INSECURE_STREAM_URL" {
			t.Errorf("addCustomStation(%q) = %+v, want INSECURE_STREAM_URL rejection", badURL, customResp)
		}

		favResp := dispatchWorldRadio(t, rt, "worldRadio.toggleFavorite", map[string]any{
			"station_uuid": "st-malicious",
			"name":         "Malicious Fav",
			"stream_url":   badURL,
		})
		if favResp.OK {
			t.Errorf("toggleFavorite(%q) succeeded unexpectedly: %+v", badURL, favResp)
		}
	}

	// Import containing only SSRF/credentialed/oversized favorites must fail closed without mutating existing prefs.
	maliciousImport := map[string]any{
		"schema_version": 2,
		"client_preferences": map[string]any{
			"world_radio": map[string]any{
				"favorites": []map[string]any{
					{"station_uuid": "bad-1", "name": "IMDS", "stream_url": oversizedHTTPIMDS},
					{"station_uuid": "bad-2", "name": "Creds", "stream_url": "http://alice:supersecret@internal.corp/stream"},
					{"station_uuid": "bad-3", "name": "Loopback", "stream_url": "https://127.0.0.1:8443/stream"},
				},
			},
		},
	}
	maliciousBytes, _ := json.Marshal(maliciousImport)
	impBad := dispatchWorldRadio(t, rt, "worldRadio.importPreferences", map[string]any{
		"json": string(maliciousBytes),
	})
	if impBad.OK || impBad.Code != "INVALID_PAYLOAD" {
		t.Fatalf("importPreferences(only malicious favorites) = %+v, want INVALID_PAYLOAD", impBad)
	}

	// Mixed import retains valid public stations and strips malicious ones.
	mixedImport := map[string]any{
		"schema_version": 2,
		"client_preferences": map[string]any{
			"world_radio": map[string]any{
				"favorites": []map[string]any{
					{"station_uuid": "bad-imds", "name": "IMDS", "stream_url": "https://169.254.169.254/latest/meta-data/"},
					{"station_uuid": "good-soma", "name": "SomaFM", "stream_url": "https://ice1.somafm.com/groovesalad-128-mp3", "https_ready": true},
				},
				"custom_stations": []map[string]any{
					{"station_uuid": "bad-custom", "name": "AWS v6 IMDS", "stream_url": "https://[fd00:ec2::254]/latest/meta-data/"},
					{"station_uuid": "good-custom", "name": "Swiss Jazz", "stream_url": "https://stream.srg-ssr.ch/m/rsj/mp3_128", "https_ready": true},
				},
			},
		},
	}
	mixedBytes, _ := json.Marshal(mixedImport)
	impMixed := dispatchWorldRadio(t, rt, "worldRadio.importPreferences", map[string]any{
		"json": string(mixedBytes),
	})
	if !impMixed.OK {
		t.Fatalf("importPreferences(mixed) failed: %+v", impMixed)
	}
	after := decodeWorldRadioPrefsField(t, impMixed.Data)
	if len(after.Favorites) != 2 || len(after.CustomStations) != 1 || after.CustomStations[0].StationUUID != "good-custom" {
		t.Fatalf("expected only valid public favorites/custom stations retained, got %+v", after)
	}
}
