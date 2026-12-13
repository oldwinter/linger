import type { WorldRadioAudioEngineStatus } from "./world-radio-audio-engine";

export type WorldRadioSourceMode = "world-radio" | "local-ambient";

export type WorldRadioGlobeThemePreference =
  | "auto"
  | "nocturne-brass"
  | "dotscape-glass"
  | "porcelain-ink";

export type WorldRadioResolvedGlobeTheme =
  | "nocturne-brass"
  | "dotscape-glass"
  | "porcelain-ink";

export type WorldRadioLanguageFilterMode = "skip-known" | "learn" | "all";

export type WorldRadioAutoRoamMinutes = 0 | 15 | 30 | 60;

export type WorldRadioSolarPhase = "day" | "night" | "dawn" | "dusk";

export interface WorldRadioStation {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly countryCode: string;
  readonly city: string;
  readonly lat: number;
  readonly lon: number;
  readonly languages: readonly string[];
  readonly tags: readonly string[];
  readonly bitrate: number;
  readonly codec: string;
  readonly httpsReady: boolean;
  readonly custom?: boolean;
}

export interface WorldRadioFavoriteStation {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly countryCode: string;
  readonly city: string;
  readonly lat: number;
  readonly lon: number;
  readonly languages: readonly string[];
  readonly tags: readonly string[];
  readonly bitrate: number;
  readonly codec: string;
  readonly httpsReady: boolean;
  readonly savedAtMs: number;
}

export interface WorldRadioColumnarCatalog {
  readonly version: 1;
  readonly generatedAt: string;
  readonly attribution: string;
  readonly stationCount: number;
  readonly countryCount: number;
  readonly tables: {
    readonly countries: readonly string[];
    readonly cities: readonly string[];
    readonly languages: readonly string[];
    readonly tags: readonly string[];
    readonly codecs: readonly string[];
  };
  readonly columns: {
    readonly id: readonly string[];
    readonly name: readonly string[];
    readonly url: readonly string[];
    readonly cc: readonly number[];
    readonly city: readonly number[];
    readonly lat: readonly number[];
    readonly lon: readonly number[];
    readonly langs: readonly (readonly number[])[];
    readonly tags: readonly (readonly number[])[];
    readonly bitrate: readonly number[];
    readonly codec: readonly number[];
    readonly httpsReady: readonly (0 | 1)[];
  };
}

export interface WorldRadioAiTuneFilter {
  readonly countries?: readonly string[];
  readonly excludeLanguages?: readonly string[];
  readonly includeLanguages?: readonly string[];
  readonly tags?: readonly string[];
  readonly localHourMin?: number;
  readonly localHourMax?: number;
  readonly solarPhase?: WorldRadioSolarPhase;
}

export interface WorldRadioAiTuneChip {
  readonly id: string;
  readonly kind:
    | "country"
    | "exclude-lang"
    | "include-lang"
    | "tag"
    | "hours"
    | "solar";
  readonly value: string;
  readonly label: string;
}

export interface WorldRadioTranslationResult {
  readonly ok: boolean;
  readonly originalText?: string;
  readonly translatedText?: string;
  readonly detectedLanguage?: string;
  readonly modelName?: string;
  readonly unavailableReason?: string;
  readonly capturedAtMs: number;
}

export interface WorldRadioWeatherInfo {
  readonly temperatureC: number;
  readonly weatherCode: number;
  readonly isDay: boolean;
  readonly fetchedAtMs: number;
}

export interface WorldRadioBreakState {
  readonly active: boolean;
  readonly durationMinutes: number;
  readonly endsAtMs: number | null;
  readonly recallOnAgentReady: boolean;
  readonly watchingRoomIds: readonly string[];
  readonly recalled: boolean;
  readonly recallReason: string | null;
  readonly recallRoomId: string | null;
}

export interface WorldRadioPersistedPreferences {
  readonly version: 1;
  readonly sourceMode: WorldRadioSourceMode;
  readonly globeTheme: WorldRadioGlobeThemePreference;
  readonly languageFilterMode: WorldRadioLanguageFilterMode;
  readonly skipKnownLanguages: readonly string[];
  readonly learnLanguages: readonly string[];
  readonly countryLock: string | null;
  readonly autoRoamMinutes: WorldRadioAutoRoamMinutes;
  readonly weatherEnabled: boolean;
  readonly duckFactor: number;
  readonly favorites: readonly WorldRadioFavoriteStation[];
  readonly customStations: readonly WorldRadioStation[];
  readonly exploredCountries: readonly string[];
  readonly totalMinutes: number;
  readonly lastStationId: string | null;
}

export type CanonicalWorldRadioGlobeTheme =
  | "auto"
  | "nocturne_brass"
  | "dotscape_glass"
  | "porcelain_ink";

export type CanonicalWorldRadioLanguageFilterMode =
  | "skip_known"
  | "whitelist"
  | "all";

export interface ExportedWorldRadioStation {
  readonly station_uuid: string;
  readonly name: string;
  readonly stream_url: string;
  readonly country_code: string;
  readonly city: string;
  readonly lat: number;
  readonly lon: number;
  readonly https_ready: boolean;
  readonly languages?: readonly string[];
  readonly tags?: readonly string[];
  readonly bitrate?: number;
  readonly codec?: string;
  readonly saved_at_ms?: number;
}

export interface ExportedWorldRadioPreferences {
  readonly schema_version: 2;
  readonly favorites: readonly ExportedWorldRadioStation[];
  readonly explored_countries: readonly string[];
  readonly skip_known_languages: readonly string[];
  readonly language_filter_mode: CanonicalWorldRadioLanguageFilterMode;
  readonly whitelist_languages: readonly string[];
  readonly globe_theme: CanonicalWorldRadioGlobeTheme;
  readonly auto_roam_minutes: WorldRadioAutoRoamMinutes;
  readonly total_listen_minutes: number;
  readonly custom_stations: readonly ExportedWorldRadioStation[];
}

export interface ExportedWorldRadioEnvelope {
  readonly schema_version: 2;
  readonly client_preferences: {
    readonly world_radio: ExportedWorldRadioPreferences;
  };
}

export interface WorldRadioDesktopState {
  readonly labEnabled: boolean;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly muted: boolean;
  readonly sourceMode: WorldRadioSourceMode;
  readonly airGapped: boolean;
  readonly stationId: string;
  readonly stationName: string;
  readonly city: string;
  readonly countryCode: string;
  readonly localTime: string;
  readonly bitrateKbps?: number;
  readonly icyTitle?: string;
  readonly weatherLabel?: string;
  readonly breakMode?: {
    readonly active: boolean;
    readonly watchingCount: number;
    readonly recalled: boolean;
    readonly recallReason?: string;
  };
}

export type WorldRadioDesktopCommandAction =
  | "toggle"
  | "next"
  | "mute"
  | "open_stage"
  | "break_recall"
  | "dismiss_recall";

export interface WorldRadioDesktopCommand {
  readonly action: WorldRadioDesktopCommandAction;
  readonly breakMinutes?: number;
  readonly reason?: string;
  readonly roomId?: string;
}

export type WorldRadioRecallReason =
  | "agent_completed"
  | "needs_you"
  | "break_timer_complete";

export type WorldRadioPowerEvent = "suspend" | "lock" | "resume" | "unlock";

export type WorldRadioErrorCode =
  | "all_streams_failed"
  | "air_gapped"
  | "no_matching_stations"
  | null;

export interface WorldRadioState {
  readonly accountId: string | undefined;
  readonly labEnabled: boolean;
  readonly publicDirectoryEnabled: boolean;
  readonly catalogLoaded: boolean;
  readonly catalogLoading: boolean;
  readonly catalogAttribution: string;
  readonly catalogCountryCount: number;
  readonly stations: readonly WorldRadioStation[];
  readonly currentStation: WorldRadioStation | null;
  readonly sourceMode: WorldRadioSourceMode;
  readonly playbackStatus: WorldRadioAudioEngineStatus;
  readonly muted: boolean;
  readonly volume: number;
  readonly icyTitle: string | null;
  readonly streamBitrateKbps: number | null;
  readonly streamBytesDown: number;
  readonly daemonBridgeAvailable: boolean;
  readonly daemonHasLocalAsr: boolean;
  readonly daemonHasLocalTts: boolean;
  readonly airGapped: boolean;
  readonly errorCode: WorldRadioErrorCode;
  readonly hasActiveSession: boolean;
  readonly popoverOpen: boolean;
  readonly globeTheme: WorldRadioGlobeThemePreference;
  readonly languageFilterMode: WorldRadioLanguageFilterMode;
  readonly skipKnownLanguages: readonly string[];
  readonly learnLanguages: readonly string[];
  readonly countryLock: string | null;
  readonly autoRoamMinutes: WorldRadioAutoRoamMinutes;
  readonly weatherEnabled: boolean;
  readonly weatherByStationId: Readonly<Record<string, WorldRadioWeatherInfo>>;
  readonly duckFactor: number;
  readonly favorites: readonly WorldRadioFavoriteStation[];
  readonly customStations: readonly WorldRadioStation[];
  readonly exploredCountries: readonly string[];
  readonly totalMinutes: number;
  readonly aiTunePrompt: string;
  readonly aiTuneFilter: WorldRadioAiTuneFilter;
  readonly aiTuneChips: readonly WorldRadioAiTuneChip[];
  readonly aiTuneBusy: boolean;
  readonly translationBusy: boolean;
  readonly lastTranslation: WorldRadioTranslationResult | null;
  readonly breakState: WorldRadioBreakState;
  readonly whisperActive: boolean;
  readonly lastWhisperText: string | null;
  readonly lastDesktopCommand: WorldRadioDesktopCommand | null;
}
