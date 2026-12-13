package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/config"
)

const maxWorldRadioListenDeltaMinutes = 24 * 60

// WorldRadioPreferencesDTO is the explicit non-nil-slice bridge projection of
// config.WorldRadioPreferences for resilient Kotlin/Swift JSON decoding.
type WorldRadioPreferencesDTO struct {
	Favorites          []config.WorldRadioFavorite `json:"favorites"`
	ExploredCountries  []string                    `json:"explored_countries"`
	SkipKnownLanguages []string                    `json:"skip_known_languages"`
	LanguageFilterMode string                      `json:"language_filter_mode"`
	WhitelistLanguages []string                    `json:"whitelist_languages"`
	GlobeTheme         string                      `json:"globe_theme"`
	AutoRoamMinutes    int                         `json:"auto_roam_minutes"`
	TotalListenMinutes int                         `json:"total_listen_minutes"`
	CustomStations     []config.WorldRadioFavorite `json:"custom_stations"`
}

// WorldRadioExportResultDTO is returned by worldRadio.exportPreferences.
type WorldRadioExportResultDTO struct {
	SchemaVersion     int                                       `json:"schema_version"`
	ClientPreferences config.WorldRadioClientPreferencesPayload `json:"client_preferences"`
	JSON              string                                    `json:"json"`
}

func toWorldRadioPreferencesDTO(p config.WorldRadioPreferences) WorldRadioPreferencesDTO {
	norm := config.NormalizeWorldRadioPreferences(p)
	return WorldRadioPreferencesDTO{
		Favorites:          nonNilSlice(norm.Favorites),
		ExploredCountries:  nonNilSlice(norm.ExploredCountries),
		SkipKnownLanguages: nonNilSlice(norm.SkipKnownLanguages),
		LanguageFilterMode: norm.LanguageFilterMode,
		WhitelistLanguages: nonNilSlice(norm.WhitelistLanguages),
		GlobeTheme:         norm.GlobeTheme,
		AutoRoamMinutes:    norm.AutoRoamMinutes,
		TotalListenMinutes: norm.TotalListenMinutes,
		CustomStations:     nonNilSlice(norm.CustomStations),
	}
}

func (r *Runtime) dispatchWorldRadioAction(
	_ context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "worldRadio.getPreferences":
		data, code, err := r.handleWorldRadioGetPreferences()
		return data, code, true, err

	case "worldRadio.toggleFavorite":
		data, code, err := r.handleWorldRadioToggleFavorite(payload)
		return data, code, true, err

	case "worldRadio.setFilters":
		data, code, err := r.handleWorldRadioSetFilters(payload)
		return data, code, true, err

	case "worldRadio.recordListen":
		data, code, err := r.handleWorldRadioRecordListen(payload)
		return data, code, true, err

	case "worldRadio.addCustomStation":
		data, code, err := r.handleWorldRadioAddCustomStation(payload)
		return data, code, true, err

	case "worldRadio.exportPreferences":
		data, code, err := r.handleWorldRadioExportPreferences()
		return data, code, true, err

	case "worldRadio.importPreferences":
		data, code, err := r.handleWorldRadioImportPreferences(payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleWorldRadioGetPreferences() (any, string, error) {
	prefs := r.store.WorldRadioPreferences()
	return map[string]any{
		"prefs": toWorldRadioPreferencesDTO(prefs),
	}, "", nil
}

type worldRadioStationPayload struct {
	Station     *config.WorldRadioFavorite `json:"station,omitempty"`
	StationUUID string                     `json:"station_uuid,omitempty"`
	Name        string                     `json:"name,omitempty"`
	CountryCode string                     `json:"country_code,omitempty"`
	City        string                     `json:"city,omitempty"`
	Lat         float64                    `json:"lat,omitempty"`
	Lon         float64                    `json:"lon,omitempty"`
	StreamURL   string                     `json:"stream_url,omitempty"`
	HTTPSReady  bool                       `json:"https_ready,omitempty"`
	Remove      bool                       `json:"remove,omitempty"`
}

func (p worldRadioStationPayload) toFavorite() config.WorldRadioFavorite {
	if p.Station != nil {
		return *p.Station
	}
	return config.WorldRadioFavorite{
		StationUUID: p.StationUUID,
		Name:        p.Name,
		CountryCode: p.CountryCode,
		City:        p.City,
		Lat:         p.Lat,
		Lon:         p.Lon,
		StreamURL:   p.StreamURL,
		HTTPSReady:  p.HTTPSReady,
	}
}

func (r *Runtime) handleWorldRadioToggleFavorite(payload json.RawMessage) (any, string, error) {
	var p worldRadioStationPayload
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	rawFav := p.toFavorite()
	lookupUUID := strings.ToLower(strings.TrimSpace(rawFav.StationUUID))
	lookupURL := strings.ToLower(strings.TrimSpace(rawFav.StreamURL))
	if lookupUUID == "" && lookupURL == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: worldRadio.toggleFavorite requires station_uuid or stream_url")
	}

	var (
		favorited   bool
		stationUUID string
		errCode     string
	)
	updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
		// Check if already present -> remove.
		for i, existing := range wr.Favorites {
			matchUUID := lookupUUID != "" && strings.EqualFold(existing.StationUUID, lookupUUID)
			matchURL := lookupURL != "" && strings.EqualFold(existing.StreamURL, lookupURL)
			if matchUUID || matchURL {
				wr.Favorites = append(wr.Favorites[:i], wr.Favorites[i+1:]...)
				favorited = false
				stationUUID = existing.StationUUID
				return nil
			}
		}

		// Adding a new favorite requires a valid, SSRF-safe stream URL.
		if strings.TrimSpace(rawFav.StreamURL) == "" {
			errCode = "INVALID_PAYLOAD"
			return errors.New("corebridge: worldRadio.toggleFavorite requires a valid stream_url")
		}
		if _, valErr := config.ValidateWorldRadioStreamURL(rawFav.StreamURL, false); valErr != nil {
			if errors.Is(valErr, config.ErrWorldRadioSSRFBlocked) || errors.Is(valErr, config.ErrWorldRadioDisallowedScheme) {
				errCode = "INSECURE_STREAM_URL"
			} else {
				errCode = "INVALID_PAYLOAD"
			}
			return valErr
		}
		norm, ok := config.NormalizeWorldRadioFavorite(rawFav, false)
		if !ok {
			errCode = "INVALID_PAYLOAD"
			return errors.New("corebridge: worldRadio.toggleFavorite requires a valid stream_url")
		}
		if len(wr.Favorites) >= config.WorldRadioMaxFavorites {
			errCode = "LIMIT_REACHED"
			return fmt.Errorf("corebridge: world radio favorites limit (%d) reached", config.WorldRadioMaxFavorites)
		}
		wr.Favorites = append(wr.Favorites, norm)
		favorited = true
		stationUUID = norm.StationUUID
		return nil
	})
	if err != nil {
		return nil, errCode, err
	}
	r.coalescer.MarkDirty("core", "settings")
	return map[string]any{
		"favorited":    favorited,
		"station_uuid": stationUUID,
		"prefs":        toWorldRadioPreferencesDTO(updated),
	}, "", nil
}

func (r *Runtime) handleWorldRadioSetFilters(payload json.RawMessage) (any, string, error) {
	var p struct {
		LanguageFilterMode *string   `json:"language_filter_mode,omitempty"`
		SkipKnownLanguages *[]string `json:"skip_known_languages,omitempty"`
		WhitelistLanguages *[]string `json:"whitelist_languages,omitempty"`
		GlobeTheme         *string   `json:"globe_theme,omitempty"`
		AutoRoamMinutes    *int      `json:"auto_roam_minutes,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
		if p.LanguageFilterMode != nil {
			wr.LanguageFilterMode = config.NormalizeWorldRadioFilterMode(*p.LanguageFilterMode)
		}
		if p.SkipKnownLanguages != nil {
			wr.SkipKnownLanguages = *p.SkipKnownLanguages
		}
		if p.WhitelistLanguages != nil {
			wr.WhitelistLanguages = *p.WhitelistLanguages
		}
		if p.GlobeTheme != nil {
			wr.GlobeTheme = config.NormalizeWorldRadioGlobeTheme(*p.GlobeTheme)
		}
		if p.AutoRoamMinutes != nil {
			wr.AutoRoamMinutes = config.NormalizeWorldRadioAutoRoamMinutes(*p.AutoRoamMinutes)
		}
		return nil
	})
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "settings")
	return map[string]any{
		"prefs": toWorldRadioPreferencesDTO(updated),
	}, "", nil
}

func (r *Runtime) handleWorldRadioRecordListen(payload json.RawMessage) (any, string, error) {
	var p struct {
		Minutes     int    `json:"minutes"`
		CountryCode string `json:"country_code,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if p.Minutes < 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: worldRadio.recordListen minutes must be non-negative")
	}
	delta := p.Minutes
	if delta > maxWorldRadioListenDeltaMinutes {
		delta = maxWorldRadioListenDeltaMinutes
	}
	country := config.NormalizeWorldRadioCountryCode(p.CountryCode)

	updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
		wr.TotalListenMinutes += delta
		if country != "" {
			wr.ExploredCountries = append(wr.ExploredCountries, country)
		}
		return nil
	})
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "settings")
	return map[string]any{
		"prefs": toWorldRadioPreferencesDTO(updated),
	}, "", nil
}

func (r *Runtime) handleWorldRadioAddCustomStation(payload json.RawMessage) (any, string, error) {
	var p worldRadioStationPayload
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	rawFav := p.toFavorite()

	if p.Remove {
		lookupUUID := strings.ToLower(strings.TrimSpace(rawFav.StationUUID))
		lookupURL := strings.ToLower(strings.TrimSpace(rawFav.StreamURL))
		if lookupUUID == "" && lookupURL == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: removing a custom station requires station_uuid or stream_url")
		}
		removed := false
		updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
			for i, existing := range wr.CustomStations {
				if (lookupUUID != "" && strings.EqualFold(existing.StationUUID, lookupUUID)) ||
					(lookupURL != "" && strings.EqualFold(existing.StreamURL, lookupURL)) {
					wr.CustomStations = append(wr.CustomStations[:i], wr.CustomStations[i+1:]...)
					removed = true
					break
				}
			}
			return nil
		})
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{
			"removed": removed,
			"prefs":   toWorldRadioPreferencesDTO(updated),
		}, "", nil
	}

	if _, err := config.ValidateWorldRadioHTTPSURL(rawFav.StreamURL); err != nil {
		return nil, "INSECURE_STREAM_URL", err
	}
	norm, ok := config.NormalizeWorldRadioFavorite(rawFav, true)
	if !ok {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: invalid custom station payload")
	}

	var errCode string
	updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
		for i, existing := range wr.CustomStations {
			if strings.EqualFold(existing.StationUUID, norm.StationUUID) ||
				strings.EqualFold(existing.StreamURL, norm.StreamURL) {
				wr.CustomStations[i] = norm
				return nil
			}
		}
		if len(wr.CustomStations) >= config.WorldRadioMaxCustomStations {
			errCode = "LIMIT_REACHED"
			return fmt.Errorf("corebridge: custom station limit (%d) reached", config.WorldRadioMaxCustomStations)
		}
		wr.CustomStations = append(wr.CustomStations, norm)
		return nil
	})
	if err != nil {
		return nil, errCode, err
	}
	r.coalescer.MarkDirty("core", "settings")
	return map[string]any{
		"station": norm,
		"prefs":   toWorldRadioPreferencesDTO(updated),
	}, "", nil
}

func (r *Runtime) handleWorldRadioExportPreferences() (any, string, error) {
	prefs := r.store.WorldRadioPreferences()
	rawJSON, err := config.ExportWorldRadioClientPreferences(prefs)
	if err != nil {
		return nil, "MARSHAL_ERROR", err
	}
	return WorldRadioExportResultDTO{
		SchemaVersion: config.WorldRadioClientPreferencesSchemaVersion,
		ClientPreferences: config.WorldRadioClientPreferencesPayload{
			WorldRadio: prefs,
		},
		JSON: string(rawJSON),
	}, "", nil
}

func (r *Runtime) handleWorldRadioImportPreferences(payload json.RawMessage) (any, string, error) {
	if len(strings.TrimSpace(string(payload))) == 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: worldRadio.importPreferences requires a payload")
	}
	var wrapper struct {
		JSON string `json:"json,omitempty"`
	}
	var rawToParse []byte
	if json.Unmarshal(payload, &wrapper) == nil && strings.TrimSpace(wrapper.JSON) != "" {
		rawToParse = []byte(wrapper.JSON)
	} else {
		rawToParse = payload
	}

	patch, err := config.ParseWorldRadioClientPreferences(rawToParse)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	updated, err := r.store.UpdateWorldRadioPreferences(func(wr *config.WorldRadioPreferences) error {
		*wr = config.MergeWorldRadioPreferences(*wr, patch)
		return nil
	})
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "settings")
	return map[string]any{
		"imported": true,
		"prefs":    toWorldRadioPreferencesDTO(updated),
	}, "", nil
}
