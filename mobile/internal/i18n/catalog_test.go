package i18n

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func loadRawCatalog(t *testing.T, name string) map[string]string {
	t.Helper()
	raw, err := fs.ReadFile(localesFS, "locales/"+name+".json")
	if err != nil {
		t.Fatalf("read %s.json: %v", name, err)
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("parse %s.json: %v", name, err)
	}
	return m
}

var argPattern = regexp.MustCompile(`\{([a-zA-Z0-9_]+)(?:\s*,|\})`)

func extractPlaceholders(msg string) []string {
	matches := argPattern.FindAllStringSubmatch(msg, -1)
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		if _, ok := seen[m[1]]; !ok {
			seen[m[1]] = struct{}{}
			out = append(out, m[1])
		}
	}
	sort.Strings(out)
	return out
}

func TestCatalogKeyAndPlaceholderParityAndICUParse(t *testing.T) {
	enMap := loadRawCatalog(t, LocaleEN)
	zhMap := loadRawCatalog(t, LocaleZhHans)

	if enMap["@@locale"] != LocaleEN {
		t.Fatalf("en @@locale = %q", enMap["@@locale"])
	}
	if zhMap["@@locale"] != LocaleZhHans {
		t.Fatalf("zh-Hans @@locale = %q", zhMap["@@locale"])
	}

	var missingInZh, extraInZh []string
	for k := range enMap {
		if k == "@@locale" {
			continue
		}
		if _, ok := zhMap[k]; !ok {
			missingInZh = append(missingInZh, k)
		}
	}
	for k := range zhMap {
		if k == "@@locale" {
			continue
		}
		if _, ok := enMap[k]; !ok {
			extraInZh = append(extraInZh, k)
		}
	}
	sort.Strings(missingInZh)
	sort.Strings(extraInZh)
	if len(missingInZh) > 0 {
		t.Fatalf("keys missing in zh-Hans.json (%d): %v", len(missingInZh), missingInZh)
	}
	if len(extraInZh) > 0 {
		t.Fatalf("extra keys in zh-Hans.json (%d): %v", len(extraInZh), extraInZh)
	}

	for k, enVal := range enMap {
		if k == "@@locale" {
			continue
		}
		zhVal := zhMap[k]
		if strings.TrimSpace(enVal) == "" {
			t.Errorf("empty EN translation for key %q", k)
		}
		if strings.TrimSpace(zhVal) == "" {
			t.Errorf("empty zh-Hans translation for key %q", k)
		}
		if err := parseCatalogMessageForTest(enVal); err != nil {
			t.Errorf("EN key %q invalid ICU MessageFormat (%q): %v", k, enVal, err)
		}
		if err := parseCatalogMessageForTest(zhVal); err != nil {
			t.Errorf("zh-Hans key %q invalid ICU MessageFormat (%q): %v", k, zhVal, err)
		}

		enArgs := strings.Join(extractPlaceholders(enVal), ",")
		zhArgs := strings.Join(extractPlaceholders(zhVal), ",")
		if enArgs != zhArgs {
			t.Errorf("placeholder mismatch on %q: EN=[%s], zh-Hans=[%s]", k, enArgs, zhArgs)
		}

		for _, lang := range []string{LocaleEN, LocaleZhHans} {
			assertCatalogHasMessage(t, lang, k)
		}
	}
}

func TestLocalePreferenceResolutionAndFormatting(t *testing.T) {
	t.Cleanup(func() {
		SetSystemLocaleFunc(nil)
		SetPreference(config.LanguageSystem)
	})

	SetSystemLocaleFunc(func() string { return "zh-CN" })
	SetPreference(config.LanguageSystem)
	if got := ActiveLocale(); got != LocaleZhHans {
		t.Fatalf("system zh-CN resolved to %q, want %q", got, LocaleZhHans)
	}
	if got := T("tab.rooms"); got != "\u623f\u95f4" {
		t.Fatalf("tab.rooms in zh-Hans = %q", got)
	}
	if got := Tf("chat.thread_replies", map[string]any{"count": 3}); !strings.Contains(got, "3") {
		t.Fatalf("chat.thread_replies = %q", got)
	}

	SetPreference(config.LanguageEN)
	if got := ActiveLocale(); got != LocaleEN {
		t.Fatalf("LanguageEN active = %q", got)
	}
	if got := T("tab.rooms"); got != "Rooms" {
		t.Fatalf("tab.rooms in EN = %q", got)
	}

	// Ensure autonyms match expected native names in both locales.
	if got := LanguageOptionLabel(config.LanguageZhHans); got != "\u7b80\u4f53\u4e2d\u6587" {
		t.Fatalf("LanguageOptionLabel(zh-Hans) = %q", got)
	}
	if got := LanguagePillLabel(config.LanguageZhHans); got != "\u4e2d\u6587" {
		t.Fatalf("LanguagePillLabel(zh-Hans) = %q", got)
	}

	// Verify CLDR room time & elapsed helpers across locales.
	ts := time.Now().Add(-5 * time.Minute)
	if got := FormatRoomTime(ts); got != "5m" {
		t.Fatalf("EN FormatRoomTime(-5m) = %q", got)
	}
	SetPreference(config.LanguageZhHans)
	if got := FormatRoomTime(ts); got != "5\u5206\u949f" {
		t.Fatalf("zh-Hans FormatRoomTime(-5m) = %q", got)
	}
	if got := FormatElapsed(125); got != "2\u52065\u79d2" {
		t.Fatalf("zh-Hans FormatElapsed(125) = %q", got)
	}
	if got := FormatElapsed(3665); got != "1\u5c0f\u65f61\u5206" {
		t.Fatalf("zh-Hans FormatElapsed(3665) = %q", got)
	}
	if got := DocStatusLabel("active"); got != "\u6b63\u5e38" {
		t.Fatalf("zh-Hans DocStatusLabel(active) = %q", got)
	}
	if got := StatusLabel("not_required"); got != "\u65e0\u9700\u5bc6\u94a5" {
		t.Fatalf("zh-Hans StatusLabel(not_required) = %q", got)
	}
	SetPreference(config.LanguageEN)
	if got := FormatElapsed(3665); got != "1h 1m" {
		t.Fatalf("EN FormatElapsed(3665) = %q", got)
	}
	if got := DocStatusLabel("active"); got != "Active" {
		t.Fatalf("EN DocStatusLabel(active) = %q", got)
	}
	if got := StatusLabel("not_required"); got != "No Key Needed" {
		t.Fatalf("EN StatusLabel(not_required) = %q", got)
	}
}

func TestConcurrentLocaleTransitionsInvariant(t *testing.T) {
	t.Cleanup(func() {
		SetSystemLocaleFunc(nil)
		SetPreference(config.LanguageSystem)
	})
	SetSystemLocaleFunc(func() string { return "zh-CN" })

	errCh := make(chan string, 16)
	stop := make(chan struct{})
	var readersWG, writersWG sync.WaitGroup

	// Readers verify lock-free atomic consistency between pref and active.
	for r := 0; r < 4; r++ {
		readersWG.Add(1)
		go func() {
			defer readersWG.Done()
			for {
				select {
				case <-stop:
					return
				default:
					snap := currentState.Load()
					if snap == nil {
						select {
						case errCh <- "nil snapshot":
						default:
						}
						return
					}
					if snap.pref == config.LanguageEN && snap.active != LocaleEN {
						select {
						case errCh <- "divergent EN state: " + snap.active:
						default:
						}
						return
					}
					if snap.pref == config.LanguageZhHans && snap.active != LocaleZhHans {
						select {
						case errCh <- "divergent zh-Hans state: " + snap.active:
						default:
						}
						return
					}
				}
			}
		}()
	}

	for w := 0; w < 3; w++ {
		writersWG.Add(1)
		go func(id int) {
			defer writersWG.Done()
			for i := 0; i < 1000; i++ {
				switch (i + id) % 5 {
				case 0:
					SetPreference(config.LanguageEN)
				case 1:
					SetPreference(config.LanguageZhHans)
				case 2:
					SetPreference(config.LanguageSystem)
				case 3:
					RefreshSystemLocale("zh-CN")
				default:
					RefreshSystemLocale("en-US")
				}
			}
		}(w)
	}
	writersWG.Wait()
	close(stop)
	readersWG.Wait()
	close(errCh)
	for msg := range errCh {
		t.Fatal(msg)
	}
}

func TestAllReferencedCatalogKeysExist(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("resolve working directory: %v", err)
	}
	mobileRoot := filepath.Clean(filepath.Join(wd, "..", ".."))
	enMap := loadRawCatalog(t, LocaleEN)
	zhMap := loadRawCatalog(t, LocaleZhHans)

	extCallRe := regexp.MustCompile(`\bi18n\.(?:T|Tf)\(\s*"([^"\\]+)"`)
	extTpRe := regexp.MustCompile(`\bi18n\.Tp\([^,]+,\s*"([^"\\]+)"`)
	localCallRe := regexp.MustCompile(`\b(?:T|Tf)\(\s*"([^"\\]+)"`)

	var missing []string
	seen := map[string]struct{}{}
	for _, sub := range []string{"cmd", "corebridge", "internal"} {
		root := filepath.Join(mobileRoot, sub)
		err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			data, rErr := os.ReadFile(p)
			if rErr != nil {
				return rErr
			}
			rel, _ := filepath.Rel(mobileRoot, p)
			inI18nPkg := strings.HasPrefix(filepath.ToSlash(rel), "internal/i18n/")
			for lineNo, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(strings.TrimSpace(line), "//") {
					continue
				}
				var keys []string
				for _, m := range extCallRe.FindAllStringSubmatch(line, -1) {
					keys = append(keys, m[1])
				}
				for _, m := range extTpRe.FindAllStringSubmatch(line, -1) {
					keys = append(keys, m[1])
				}
				if inI18nPkg {
					for _, m := range localCallRe.FindAllStringSubmatch(line, -1) {
						keys = append(keys, m[1])
					}
				}
				for _, key := range keys {
					_, inEN := enMap[key]
					_, inZH := zhMap[key]
					if !inEN || !inZH {
						entry := rel + ":" + key
						if _, dup := seen[entry]; !dup {
							seen[entry] = struct{}{}
							missing = append(missing, filepath.ToSlash(rel)+":"+strings.TrimSpace(line)+" (line "+strconvItoa(lineNo+1)+", missing key "+key+")")
						}
					}
				}
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("missing i18n catalog keys referenced in Go source (%d):\n%s", len(missing), strings.Join(missing, "\n"))
	}
}

func strconvItoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func TestLabelHelpersAndWindowTitle(t *testing.T) {
	t.Cleanup(func() {
		SetSystemLocaleFunc(nil)
		SetPreference(config.LanguageSystem)
	})

	if got := MyGoLocaleTarget(config.LanguageSystem); got != "" {
		t.Fatalf("MyGoLocaleTarget(system) = %q, want empty", got)
	}
	if got := MyGoLocaleTarget(config.LanguageEN); got != LocaleEN {
		t.Fatalf("MyGoLocaleTarget(en) = %q", got)
	}
	if got := MyGoLocaleTarget(config.LanguageZhHans); got != LocaleZhHans {
		t.Fatalf("MyGoLocaleTarget(zh-Hans) = %q", got)
	}

	SetPreference(config.LanguageEN)
	if !strings.Contains(WindowTitle("Studio Mac"), "Studio Mac") {
		t.Fatalf("WindowTitle(Studio Mac) EN = %q", WindowTitle("Studio Mac"))
	}

	SetPreference(config.LanguageZhHans)
	if !strings.Contains(WindowTitle("Studio Mac"), "Studio Mac") || WindowTitle("Studio Mac") == WindowTitle("") {
		t.Fatalf("WindowTitle(Studio Mac) ZH = %q", WindowTitle("Studio Mac"))
	}

	if got := VoiceErrorLabel("connection_lost"); got != Tp(LocaleZhHans, "voice.err.connection_lost", nil) {
		t.Errorf("VoiceErrorLabel(connection_lost) = %q", got)
	}
	for code, key := range map[string]string{
		"UNAUTHENTICATED":          "err.session_expired",
		"SESSION_EXPIRED":          "err.session_expired",
		"FORBIDDEN":                "err.forbidden",
		"NOT_FOUND":                "err.not_found",
		"RATE_LIMITED":             "err.rate_limited",
		"SERVICE_UNAVAILABLE":      "err.service_unavailable",
		"INVALID_LIVEKIT_ENDPOINT": "voice.err.livekit_connect_failed",
		"VOICE_ERROR":              "err.unexpected",
		"TIMEOUT":                  "err.timeout",
		"NETWORK":                  "err.network_unreachable",
		"TLS_MISMATCH":             "err.tls_mismatch",
		"PLAIN_HTTP":               "err.plain_http_disallowed",
	} {
		if got, want := VoiceErrorLabel(code), Tp(LocaleZhHans, key, nil); got != want {
			t.Errorf("VoiceErrorLabel(%s) = %q, want %q", code, got, want)
		}
	}
	if got := VoiceErrorLabel("UNMAPPED_FAILURE_42"); got != Tp(LocaleZhHans, "err.unexpected", nil) {
		t.Errorf("VoiceErrorLabel(unknown) = %q, want localized generic", got)
	}
	if got := VoiceErrorLabel(""); got != "" {
		t.Errorf("VoiceErrorLabel(empty) = %q, want empty", got)
	}

	checks := []struct {
		name string
		got  string
		raw  string
	}{
		{"ServerURLModeLabel", ServerURLModeLabel("local"), "local"},
		{"LocalModelActionLabel.download", LocalModelActionLabel("download"), "download"},
		{"LocalModelActionLabel.cancel", LocalModelActionLabel("cancel"), "cancel"},
		{"LocalModelActionLabel.force_load", LocalModelActionLabel("force_load"), "force_load"},
		{"LocalModelActionLabel.make_room_load", LocalModelActionLabel("make_room_load"), "make_room_load"},
		{"BrowserModeLabel", BrowserModeLabel("extension"), "extension"},
		{"ReactionLabel", ReactionLabel("thumbs_up"), "thumbs_up"},
		{"MemoryKindLabel", MemoryKindLabel("daily"), "daily"},
		{"TerminalBlockKindLabel", TerminalBlockKindLabel("permission"), "permission"},
		{"DocVersionSourceLabel", DocVersionSourceLabel("editor"), "editor"},
		{"DocHistoryTriggerLabel", DocHistoryTriggerLabel("checkpoint"), "checkpoint"},
		{"WorkActivityKindLabel", WorkActivityKindLabel("state_transitioned"), "state_transitioned"},
		{"TaskControlLabel", TaskControlLabel("run"), "run"},
		{"RuleSourceLabel", RuleSourceLabel("learned"), "learned"},
		{"BiometricKindLabel", BiometricKindLabel("face"), "face"},
		{"AgentActionLabel", AgentActionLabel("update"), "update"},
		{"DecisionKindLabel.external_access_request", DecisionKindLabel("external_access_request"), "external_access_request"},
		{"ExternalProviderLabel.slack", ExternalProviderLabel("slack"), "slack"},
		{"ExternalProviderLabel.github", ExternalProviderLabel("github"), "github"},
		{"ExternalProviderLabel.linear", ExternalProviderLabel("linear"), "linear"},
		{"SearchSourceLabel", SearchSourceLabel("work_item"), "work_item"},
		{"StatusLabel.browser_unavailable", StatusLabel("browser_unavailable"), "browser_unavailable"},
		{"StatusLabel.loading_local_model", StatusLabel("loading_local_model"), "loading_local_model"},
		{"SystemPermissionLabel.screen_recording", SystemPermissionLabel("screen_recording"), "screen_recording"},
		{"SystemPermissionLabel.accessibility", SystemPermissionLabel("accessibility"), "accessibility"},
		{"SystemPermissionLabel.microphone", SystemPermissionLabel("microphone"), "microphone"},
		{"TelemetryBottleneckLabel.memory_bw_bound", TelemetryBottleneckLabel("memory_bw_bound"), "memory_bw_bound"},
		{"TelemetryBottleneckLabel.kv_cache_bound", TelemetryBottleneckLabel("kv_cache_bound"), "kv_cache_bound"},
		{"TelemetryBottleneckLabel.vram_pressure", TelemetryBottleneckLabel("vram_pressure"), "vram_pressure"},
		{"TelemetryBottleneckLabel.thermal_throttled", TelemetryBottleneckLabel("thermal_throttled"), "thermal_throttled"},
		{"TelemetryBottleneckLabel.prefill_compute_bound", TelemetryBottleneckLabel("prefill_compute_bound"), "prefill_compute_bound"},
		{"TelemetryBottleneckLabel.healthy", TelemetryBottleneckLabel("healthy"), "healthy"},
		{"TelemetryBottleneckLabel.idle", TelemetryBottleneckLabel("idle"), "idle"},
		{"PrivacyTaskKindLabel.background_memory", PrivacyTaskKindLabel("background_memory"), "background_memory"},
		{"PrivacyTaskKindLabel.wiki_refresh", PrivacyTaskKindLabel("wiki_refresh"), "wiki_refresh"},
		{"PrivacyTaskKindLabel.proactive_shadow", PrivacyTaskKindLabel("proactive_shadow"), "proactive_shadow"},
		{"PrivacyTaskKindLabel.meeting_notes", PrivacyTaskKindLabel("meeting_notes"), "meeting_notes"},
		{"PrivacyTaskKindLabel.title_generation", PrivacyTaskKindLabel("title_generation"), "title_generation"},
		{"PrivacyTaskKindLabel.tool_review", PrivacyTaskKindLabel("tool_review"), "tool_review"},
		{"PrivacyTaskKindLabel.interactive_chat", PrivacyTaskKindLabel("interactive_chat"), "interactive_chat"},
		{"PrivacyTaskKindLabel.deep_coding", PrivacyTaskKindLabel("deep_coding"), "deep_coding"},
		{"PrivacyTaskKindLabel.task_delegation", PrivacyTaskKindLabel("task_delegation"), "task_delegation"},
		{"PrivacyTaskKindLabel.hyphenated", PrivacyTaskKindLabel("background-memory"), "background-memory"},
	}
	for _, tc := range checks {
		if tc.got == "" || tc.got == tc.raw {
			t.Errorf("%s(%q) in zh-Hans = %q (expected localized label)", tc.name, tc.raw, tc.got)
		}
	}
	if got := PrivacyTaskKindLabel("\u81ea\u5b9a\u4e49_\u4efb\u52a1\U0001f680"); !utf8.ValidString(got) || got != "\u81ea\u5b9a\u4e49 \u4efb\u52a1\U0001f680" {
		t.Errorf("PrivacyTaskKindLabel non-ASCII fallback = %q (valid=%v)", got, utf8.ValidString(got))
	}
	if got := PrivacyTaskKindLabel("custom_audit-job"); got != "Custom Audit Job" {
		t.Errorf("PrivacyTaskKindLabel ASCII fallback = %q, want Custom Audit Job", got)
	}
	if got := T("state.toast.host_updated"); got == "state.toast.host_updated" || got == "" {
		t.Errorf("state.toast.host_updated in zh-Hans = %q", got)
	}
	SetPreference(config.LanguageEN)
	if got := T("state.toast.host_updated"); got == "state.toast.host_updated" || got == "" {
		t.Errorf("state.toast.host_updated in EN = %q", got)
	}
	if got := PrivacyTaskKindLabel("background_memory"); got != "Background memory" {
		t.Errorf("PrivacyTaskKindLabel(background_memory) EN = %q", got)
	}
	SetPreference(config.LanguageZhHans)
	if got := ServerURLModeLabel("custom_mode"); got != "custom_mode" {
		t.Errorf("unknown fallback = %q, want custom_mode", got)
	}
}

func TestCatalogLingerXBrandingInvariant(t *testing.T) {
	legacyBrandRe := regexp.MustCompile(`\bLinger\b`)
	anotherMeTypoRe := regexp.MustCompile(`(?i)\bAnotherme\b`)
	forbidden := []string{
		"Linger Mobile",
		"Linger Desktop",
		"Linger Host",
		"Linger Chrome",
		"Linger \u79fb\u52a8\u7aef",
		"Linger \u684c\u9762\u7aef",
		"Linger \u4e3b\u673a",
		"linger://pair",
	}
	for _, loc := range []string{LocaleEN, LocaleZhHans} {
		m := loadRawCatalog(t, loc)
		for k, v := range m {
			if k == "@@locale" {
				continue
			}
			if legacyBrandRe.MatchString(v) {
				t.Errorf("%s.json key %q contains bare legacy brand Linger: %q", loc, k, v)
			}
			if anotherMeTypoRe.MatchString(v) {
				t.Errorf("%s.json key %q contains misspelled Anotherme (want Another Me): %q", loc, k, v)
			}
			for _, bad := range forbidden {
				if strings.Contains(v, bad) {
					t.Errorf("%s.json key %q contains legacy pre-rebrand string %q: %q", loc, k, bad, v)
				}
			}
		}
	}
}

func stripTechnicalGlossaryTokens(v string) string {
	urlRe := regexp.MustCompile(`https?://(?:[A-Za-z0-9._~:/?#@$&*+=%-]|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})+`)
	multiPathRe := regexp.MustCompile(`(^|[^A-Za-z0-9])/(?:[a-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})(?:/(?:[A-Za-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}))+`)
	singlePathRe := regexp.MustCompile(`(^|[\s"'` + "`" + `(\[\x{3001}\x{3002}\x{ff08}\x{ff0c}\x{ff1a}\x{ff1b}])/[a-z0-9_.:~-]+`)
	placeholderRe := regexp.MustCompile(`\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}`)
	out := urlRe.ReplaceAllString(v, " ")
	out = multiPathRe.ReplaceAllString(out, "$1 ")
	out = singlePathRe.ReplaceAllString(out, "$1 ")
	out = placeholderRe.ReplaceAllString(out, " ")
	return out
}

func containsLegacyZhLiCheng(v string) bool {
	// Exclude only complete legitimate Chinese technical compounds where the two
	// characters span compound boundaries (e.g. example program, use-case program).
	allowedCompoundsRe := regexp.MustCompile("[\u793a\u7528\u8303\u5b9e\u6848]\u4f8b\u7a0b[\u5e8f\u5f0f]")
	cleaned := allowedCompoundsRe.ReplaceAllString(v, " ")
	return strings.Contains(cleaned, "\u4f8b\u7a0b")
}

func TestCatalogZhHansGlossaryGovernance(t *testing.T) {
	// Enforces the shared zh-CN/zh-Hans glossary rules (apps/web/src/i18n/locales/zh-CN.glossary.md)
	// plus Mobile's intentional zh-Hans localization policy for Agent and Room.
	disallowed := []struct {
		rule string
		re   *regexp.Regexp
	}{
		{"untranslated Quick Note", regexp.MustCompile(`(?i)\bQuick\s+Note\b`)},
		{"untranslated Pocket Notes", regexp.MustCompile(`(?i)\bPocket\s+Notes?\b`)},
		{"legacy Pocket Notes variant", regexp.MustCompile("\u4fbf\u7b3a|\u4eca\u5929\u7684\u7b14\u8bb0")},
		{"untranslated Daily/Weekly report", regexp.MustCompile(`(?i)\b(?:Daily|Weekly)\s+report\b`)},
		{"untranslated Voice Mode", regexp.MustCompile(`(?i)\bVoice\s+Mode\b`)},
		{"untranslated Quick Install", regexp.MustCompile(`(?i)\bQuick\s+Install\b`)},
		{"untranslated API key", regexp.MustCompile(`\b(?:API\s+[Kk]ey|xAI\s+Key)\b`)},
		{"polite second-person pronoun", regexp.MustCompile("\u60a8")},
		{"non-standard Revoke translation", regexp.MustCompile("\u540a\u9500")},
		{"non-standard Mobile Companion label", regexp.MustCompile("\u624b\u673a\u4f34\u4fa3")},
		{"non-standard Open Pairing label", regexp.MustCompile("\u6253\u5f00\u914d\u5bf9")},
		{"raw TLS pinning badge", regexp.MustCompile("TLS\\s*\u5df2\u56fa\u5b9a")},
		{"non-standard Computer Use label", regexp.MustCompile("\u684c\u9762\u64cd\u4f5c")},
		{"legacy Routine label in zh-Hans", regexp.MustCompile(`(?i)\bRoutines?\b`)},
		{"non-standard Routine translation (ding-shi-ren-wu)", regexp.MustCompile("\u5b9a\u65f6\u4efb\u52a1")},
		// Mobile zh-Hans consistently localizes Agent and Room to avoid mixed English/Chinese drift.
		{"mixed English Agent in zh-Hans", regexp.MustCompile(`\bAgents?\b`)},
		{"mixed English Room in zh-Hans", regexp.MustCompile(`\bRooms?\b`)},
	}

	routineWordRe := regexp.MustCompile(`(?i)\bRoutines?\b`)
	bareNoteRe := regexp.MustCompile("\u7b14\u8bb0")
	enMap := loadRawCatalog(t, LocaleEN)
	for k, v := range enMap {
		if k == "@@locale" {
			continue
		}
		if routineWordRe.MatchString(stripTechnicalGlossaryTokens(v)) {
			t.Errorf("en.json key %q contains legacy Routine label: %q", k, v)
		}
	}
	if got := enMap["work.routines.edit_btn"]; got != "Edit Automation" {
		t.Errorf("en.json key work.routines.edit_btn = %q, want %q", got, "Edit Automation")
	}

	zhMap := loadRawCatalog(t, LocaleZhHans)
	for k, v := range zhMap {
		if k == "@@locale" {
			continue
		}
		stripped := stripTechnicalGlossaryTokens(v)
		for _, pat := range disallowed {
			if pat.re.MatchString(stripped) {
				t.Errorf("zh-Hans.json key %q violates glossary rule %q: %q", k, pat.rule, v)
			}
		}
		if containsLegacyZhLiCheng(v) {
			t.Errorf("zh-Hans.json key %q violates glossary rule non-standard Routine translation (li-cheng): %q", k, v)
		}
		if strings.HasPrefix(k, "work.pocket.") && bareNoteRe.MatchString(v) {
			t.Errorf("zh-Hans.json key %q uses bare note instead of canonical Pocket Notes term: %q", k, v)
		}
	}

	// Verify guard precision: catch real regressions while allowing technical paths
	// and legitimate Chinese compounds such as example-program.
	for _, allowed := range []string{
		"\u8fd0\u884c\u793a\u4f8b\u7a0b\u5e8f",
		"\u7528\u4f8b\u7a0b\u5e8f\u6d4b\u8bd5\u901a\u8fc7",
		"/v0/routines/{routineId}",
		"https://example.com/v0/routines/{routineId}",
		"\u8c03\u7528 /v0/routines/{routineId} \u63a5\u53e3",
		"\u67e5\u770b {{routineId}} \u4e0e {routines} \u81ea\u52a8\u5316",
	} {
		if routineWordRe.MatchString(stripTechnicalGlossaryTokens(allowed)) || containsLegacyZhLiCheng(allowed) {
			t.Errorf("glossary guard falsely flagged legitimate text: %q", allowed)
		}
	}
	for _, bad := range []string{
		"Edit Routine",
		"\u65b0\u5efa\u4f8b\u7a0b",
		"\u7f16\u8f91\u4f8b\u7a0b",
		"\u663e\u793a\u4f8b\u7a0b\u5217\u8868",
		"\u6253\u5f00 Routines \u9875\u9762",
		"\u4efb\u52a1/Routines",
		"https://example.com/v0/routines/1\uff0c\u7136\u540e\u6253\u5f00\u300cRoutines\u300d",
	} {
		if !routineWordRe.MatchString(stripTechnicalGlossaryTokens(bad)) && !containsLegacyZhLiCheng(bad) {
			t.Errorf("glossary guard failed to catch legacy Routine regression: %q", bad)
		}
	}

	// Anchor canonical terms across key Mobile surfaces so glossary regressions fail immediately.
	anchors := []struct {
		key      string
		contains string
	}{
		{"app.title", "LingerX"},
		{"tab.rooms", "\u623f\u95f4"},
		{"live.tab.agents", "\u667a\u80fd\u4f53"},
		{"work.tab.pocket", "\u968f\u624b\u8bb0"},
		{"work.pocket.send_another_me", "Another Me"},
		{"connect.zero_config_hint", "\u79fb\u52a8\u7aef\u4f34\u4fa3"},
		{"connect.zero_config_hint", "\u5f00\u542f\u914d\u5bf9"},
		{"live.runs.delegated_by", "\u6267\u884c\u667a\u80fd\u4f53"},
		{"work.issues.executing_agent", "\u6267\u884c\u667a\u80fd\u4f53"},
		{"switcher.revoke_btn", "\u64a4\u9500"},
		{"status.revoked", "\u5df2\u64a4\u9500"},
		{"work.tab.routines", "\u81ea\u52a8\u5316"},
		{"work.routines.create_btn", "\u521b\u5efa\u81ea\u52a8\u5316"},
		{"work.routines.edit_btn", "\u7f16\u8f91\u81ea\u52a8\u5316"},
	}
	for _, a := range anchors {
		got := zhMap[a.key]
		if !strings.Contains(got, a.contains) {
			t.Errorf("zh-Hans.json key %q = %q, expected canonical glossary term %q", a.key, got, a.contains)
		}
	}
}
