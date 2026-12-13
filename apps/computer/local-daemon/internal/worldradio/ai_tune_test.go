package worldradio

import (
	"slices"
	"testing"
	"time"
)

func TestParseAITuneDeterministicBilingual(t *testing.T) {
	nowUTC := time.Date(2026, 12, 13, 14, 0, 0, 0, time.UTC)

	t.Run("chinese late night tokyo jazz", func(t *testing.T) {
		// "\u6df1\u591c \u4e1c\u4eac \u7235\u58eb" -> late night Tokyo jazz
		res := parseAITuneDeterministic(AITuneRequest{
			Prompt:        "\u6df1\u591c \u4e1c\u4eac \u7235\u58eb",
			UserLanguages: []string{"zh", "en"},
		}, nowUTC)

		if res.UsedLocalLLM || res.ExternalBytes != 0 {
			t.Fatalf("unexpected llm/bytes flags: %+v", res)
		}
		if res.UTCOffsetMin == nil || res.UTCOffsetMax == nil {
			t.Fatalf("expected UTC offset band, got nil")
		}
		// At 14:00 UTC, local 22:00..04:00 corresponds to UTC+8..UTC+14.
		if *res.UTCOffsetMin != 8.0 || *res.UTCOffsetMax != 14.0 {
			t.Fatalf("offset band = [%v, %v], want [8, 14]", *res.UTCOffsetMin, *res.UTCOffsetMax)
		}
		if !slices.Contains(res.Tags, "jazz") {
			t.Fatalf("tags = %v, want jazz", res.Tags)
		}
		if !slices.Contains(res.CountryCodes, "JP") {
			t.Fatalf("country_codes = %v, want JP", res.CountryCodes)
		}
	})

	t.Run("chinese unfamiliar talk excludes user languages", func(t *testing.T) {
		// "\u542c\u4e0d\u61c2 \u8c08\u8bdd" -> unfamiliar talk
		res := parseAITuneDeterministic(AITuneRequest{
			Prompt:        "\u542c\u4e0d\u61c2\u7684\u8c08\u8bdd\u7535\u53f0",
			UserLanguages: []string{"zh", "en"},
		}, nowUTC)

		if !slices.Contains(res.Tags, "talk") || !slices.Contains(res.Tags, "news") {
			t.Fatalf("tags = %v, want news/talk", res.Tags)
		}
		if !slices.Equal(res.ExcludeLanguages, []string{"zh", "en"}) {
			t.Fatalf("exclude_languages = %v, want [zh en]", res.ExcludeLanguages)
		}
	})

	t.Run("english morning paris french ambient hifi", func(t *testing.T) {
		morningUTC := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
		res := parseAITuneDeterministic(AITuneRequest{
			Prompt:        "early morning ambient in Paris with French radio hi-fi",
			UserLanguages: []string{"en"},
		}, morningUTC)

		if res.UTCOffsetMin == nil || res.UTCOffsetMax == nil || *res.UTCOffsetMin != 5.0 || *res.UTCOffsetMax != 9.0 {
			t.Fatalf("morning offset band = [%v, %v], want [5, 9]", res.UTCOffsetMin, res.UTCOffsetMax)
		}
		if !slices.Contains(res.Tags, "ambient") {
			t.Fatalf("tags = %v, want ambient", res.Tags)
		}
		if !slices.Contains(res.WhitelistLanguages, "french") {
			t.Fatalf("whitelist_languages = %v, want french", res.WhitelistLanguages)
		}
		if !slices.Contains(res.CountryCodes, "FR") {
			t.Fatalf("country_codes = %v, want FR", res.CountryCodes)
		}
		if res.MinBitrateKbps == nil || *res.MinBitrateKbps != 192 {
			t.Fatalf("min_bitrate_kbps = %v, want 192", res.MinBitrateKbps)
		}
	})

	t.Run("cities and chinese language suffix disambiguation", func(t *testing.T) {
		// Spanish language ("\u897f\u73ed\u7259\u8bed") should whitelist spanish without forcing ES country code.
		res := parseAITuneDeterministic(AITuneRequest{
			Prompt: "\u897f\u73ed\u7259\u8bed \u57fa\u591a",
		}, nowUTC)
		if !slices.Contains(res.WhitelistLanguages, "spanish") {
			t.Fatalf("whitelist_languages = %v, want spanish", res.WhitelistLanguages)
		}
		if !slices.Equal(res.CountryCodes, []string{"EC"}) {
			t.Fatalf("country_codes = %v, want [EC] only", res.CountryCodes)
		}

		// Reykjavik, Lisbon, Seoul, London, Brazil
		res2 := parseAITuneDeterministic(AITuneRequest{
			Prompt: "Reykjavik Lisbon Seoul London Brazil",
		}, nowUTC)
		for _, code := range []string{"IS", "PT", "KR", "GB", "BR"} {
			if !slices.Contains(res2.CountryCodes, code) {
				t.Fatalf("country_codes = %v, missing %s", res2.CountryCodes, code)
			}
		}
	})

	t.Run("word boundaries avoid false genre/country hits", func(t *testing.T) {
		res := parseAITuneDeterministic(AITuneRequest{
			Prompt: "curious ukulele rocket popular brain",
		}, nowUTC)
		if len(res.Tags) != 0 || len(res.CountryCodes) != 0 {
			t.Fatalf("false positive matches: tags=%v countries=%v", res.Tags, res.CountryCodes)
		}
	})
}

func TestParseAITuneLLMJSON(t *testing.T) {
	raw := "```json\n{\"utc_offset_min\": 8, \"utc_offset_max\": 12, \"tags\": [\"Jazz\", \"LoFi\"], \"exclude_languages\": [], \"whitelist_languages\": [\"Japanese\"], \"country_codes\": [\"jp\", \"invalid\"], \"min_bitrate_kbps\": 128, \"mood_label\": \"Tokyo Late Jazz\", \"explanation\": \"Late night Japanese jazz.\"}\n```"
	parsed, ok := parseAITuneLLMJSON(raw)
	if !ok {
		t.Fatal("expected valid LLM JSON parse")
	}
	if !slices.Equal(parsed.Tags, []string{"jazz", "lofi"}) {
		t.Fatalf("tags = %v", parsed.Tags)
	}
	if !slices.Equal(parsed.CountryCodes, []string{"JP"}) {
		t.Fatalf("country_codes = %v", parsed.CountryCodes)
	}
	if !slices.Equal(parsed.WhitelistLanguages, []string{"japanese"}) {
		t.Fatalf("whitelist_languages = %v", parsed.WhitelistLanguages)
	}
}
