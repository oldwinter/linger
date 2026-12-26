package externalchannel

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func TestVerifyInboundSignatureAndParsing(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_750_000_000, 0).UTC()

	// Slack signature + app_mention parsing.
	slackSecret := "slack_sec_" + "0123456789abcdef"
	slackBody := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"app_mention","user":"U02","channel":"C03","ts":"1750000000.000100","text":"<@UBOT> triage this"}}`)
	tsStr := strconv.FormatInt(now.Unix(), 10)
	slackMAC := hmac.New(sha256.New, []byte(slackSecret))
	slackMAC.Write([]byte("v0:" + tsStr + ":"))
	slackMAC.Write(slackBody)
	slackHeaders := http.Header{
		"X-Slack-Request-Timestamp": []string{tsStr},
		"X-Slack-Signature":         []string{"v0=" + hex.EncodeToString(slackMAC.Sum(nil))},
	}
	if err := VerifyInboundSignature(ProviderSlack, slackSecret, slackHeaders, slackBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Slack signature, got %v", err)
	}
	parsedSlack, err := ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", slackHeaders, slackBody)
	if err != nil {
		t.Fatalf("parseSlackEvent failed: %v", err)
	}
	if !parsedSlack.DirectTrigger || parsedSlack.ExternalUserID != "U02" || parsedSlack.ChannelID != "C03" || parsedSlack.ThreadID != "1750000000.000100" {
		t.Fatalf("unexpected Slack event: %+v", parsedSlack)
	}

	// Slack bot message must be ignored to avoid loops.
	botBody := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"message","bot_id":"B01","user":"UBOT","channel":"C03","ts":"1750000001.000100","text":"echo"}}`)
	parsedBot, err := ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", nil, botBody)
	if err != nil || !parsedBot.Ignore {
		t.Fatalf("expected Slack bot message ignored, got %+v err=%v", parsedBot, err)
	}

	// GitHub signature + @mention parsing.
	ghSecret := "gh_sec_" + "0123456789abcdef"
	ghBody := []byte(`{"action":"created","repository":{"full_name":"acme/core"},"sender":{"login":"alice","name":"Alice","type":"User"},"issue":{"number":77},"comment":{"id":9001,"body":"@codebot please review","html_url":"https://github.com/acme/core/issues/77#issuecomment-9001"}}`)
	ghMAC := hmac.New(sha256.New, []byte(ghSecret))
	ghMAC.Write(ghBody)
	ghHeaders := http.Header{
		"X-Hub-Signature-256": []string{"sha256=" + hex.EncodeToString(ghMAC.Sum(nil))},
		"X-GitHub-Event":      []string{"issue_comment"},
		"X-GitHub-Delivery":   []string{"gh-del-77"},
	}
	if err := VerifyInboundSignature(ProviderGitHub, ghSecret, ghHeaders, ghBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid GitHub signature, got %v", err)
	}
	parsedGH, err := ParseInboundEvent(ProviderGitHub, "acme/core", "", "codebot", ghHeaders, ghBody)
	if err != nil {
		t.Fatalf("parseGitHubEvent failed: %v", err)
	}
	if !parsedGH.DirectTrigger || parsedGH.ThreadID != "#77" || parsedGH.ExternalUserID != "alice" {
		t.Fatalf("unexpected GitHub event: %+v", parsedGH)
	}

	// Linear signature + label bot:<handle> trigger.
	linSecret := "lin_sec_" + "0123456789abcdef"
	linBody := []byte(`{"type":"Issue","action":"update","organizationId":"org_1","webhookTimestamp":1750000000000,"actor":{"id":"usr_1","name":"Carol","type":"user"},"data":{"id":"iss_1","identifier":"ENG-101","title":"Fix timeout","team":{"id":"t1","key":"ENG"},"labels":[{"name":"bot:triage"}]}}`)
	linMAC := hmac.New(sha256.New, []byte(linSecret))
	linMAC.Write(linBody)
	linHeaders := http.Header{
		"Linear-Signature": []string{hex.EncodeToString(linMAC.Sum(nil))},
	}
	if err := VerifyInboundSignature(ProviderLinear, linSecret, linHeaders, linBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Linear signature, got %v", err)
	}
	parsedLin, err := ParseInboundEvent(ProviderLinear, "org_1", "", "triage", linHeaders, linBody)
	if err != nil {
		t.Fatalf("parseLinearEvent failed: %v", err)
	}
	if !parsedLin.DirectTrigger || parsedLin.ThreadID != "ENG-101" || parsedLin.ExternalUserID != "usr_1" {
		t.Fatalf("unexpected Linear event: %+v", parsedLin)
	}
}

func TestVerifyInboundSignatureAndParsingWave15BHardening(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_750_000_000, 0).UTC()
	secret := "ec_sec_" + "0123456789abcdef"

	signBody := func(body []byte) string {
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(body)
		return hex.EncodeToString(mac.Sum(nil))
	}

	t.Run("linear malformed, null, non-positive, and duplicate webhookTimestamp fail closed", func(t *testing.T) {
		fresh := strconv.FormatInt(now.UnixMilli(), 10)
		stale := strconv.FormatInt(now.Add(-20*time.Minute).UnixMilli(), 10)
		for _, badBody := range [][]byte{
			[]byte(`{"type":"Issue","webhookTimestamp":"not-a-number"}`),
			[]byte(`{"type":"Issue","webhookTimestamp":12345.67}`),
			[]byte(`{"type":"Issue","webhookTimestamp":null}`),
			[]byte(`{"type":"Issue","webhookTimestamp":0}`),
			[]byte(`{"type":"Issue","webhookTimestamp":-5}`),
			[]byte(`{"type":"Issue","webhookTimestamp":` + stale + `,"webhookTimestamp":` + fresh + `}`),
			[]byte(`{"type":"Issue","webhookTimestamp":` + fresh + `,"webhookTimestamp":` + stale + `}`),
		} {
			hdr := http.Header{"Linear-Signature": []string{signBody(badBody)}}
			if err := VerifyInboundSignature(ProviderLinear, secret, hdr, badBody, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
				t.Errorf("Linear body=%s got err=%v, want ErrSignatureInvalid", string(badBody), err)
			}
		}
	})

	t.Run("duplicate smuggled signature headers fail closed", func(t *testing.T) {
		body := []byte(`{"ok":true}`)
		tsStr := strconv.FormatInt(now.Unix(), 10)
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte("v0:" + tsStr + ":"))
		mac.Write(body)

		slackHdr := http.Header{}
		slackHdr.Add("X-Slack-Request-Timestamp", tsStr)
		slackHdr.Add("X-Slack-Request-Timestamp", strconv.FormatInt(now.Add(-15*time.Minute).Unix(), 10))
		slackHdr.Set("X-Slack-Signature", "v0="+hex.EncodeToString(mac.Sum(nil)))
		if err := VerifyInboundSignature(ProviderSlack, secret, slackHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate Slack timestamp header err=%v, want ErrSignatureInvalid", err)
		}

		ghHdr := http.Header{}
		ghHdr.Add("X-Hub-Signature-256", "sha256="+signBody(body))
		ghHdr.Add("X-Hub-Signature-256", "sha256=0000000000000000000000000000000000000000000000000000000000000000")
		if err := VerifyInboundSignature(ProviderGitHub, secret, ghHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate GitHub signature header err=%v, want ErrSignatureInvalid", err)
		}
	})

	t.Run("linear ignores integration, bot, and self actors", func(t *testing.T) {
		for _, actorType := range []string{"integration", "bot", "application", "oauthClient"} {
			body := []byte(`{"type":"Comment","organizationId":"org_1","actor":{"id":"u1","name":"Bot","type":"` + actorType + `"},"data":{"id":"c1","body":"@triage hi","issue":{"identifier":"ENG-1"}}}`)
			parsed, err := ParseInboundEvent(ProviderLinear, "org_1", "bot_id_1", "triage", nil, body)
			if err != nil || !parsed.Ignore {
				t.Errorf("actor.type=%q: expected ignored, got %+v err=%v", actorType, parsed, err)
			}
		}
		selfBody := []byte(`{"type":"Comment","organizationId":"org_1","actor":{"id":"bot_id_1","name":"Self","type":"user"},"data":{"id":"c2","body":"@triage echo","issue":{"identifier":"ENG-1"}}}`)
		parsedSelf, err := ParseInboundEvent(ProviderLinear, "org_1", "bot_id_1", "triage", nil, selfBody)
		if err != nil || !parsedSelf.Ignore || parsedSelf.IgnoreReason != "self_sender" {
			t.Fatalf("expected Linear self_sender ignored, got %+v err=%v", parsedSelf, err)
		}
	})

	t.Run("mention handle matching rejects email addresses and prefix collisions", func(t *testing.T) {
		if matchesMentionHandle("Email alice@codebot.com about this", "codebot") {
			t.Error("email domain should not match @codebot")
		}
		if matchesMentionHandle("Ping @codebot2 or @codebot-staging", "codebot") {
			t.Error("prefix-colliding handle should not match @codebot")
		}
		if matchesMentionHandle("Contact bob@example.com for access", "") {
			t.Error("email address should not trigger generic @ mention")
		}
		for _, valid := range []string{"@codebot please check", "Hey (@codebot), thoughts?", "cc @codebot:"} {
			if !matchesMentionHandle(valid, "codebot") {
				t.Errorf("valid mention %q did not match @codebot", valid)
			}
		}
	})

	t.Run("workspace binding isolation blocks cross-workspace and cross-org events", func(t *testing.T) {
		if !workspaceMatchesBinding(ProviderSlack, "T01", "T01") {
			t.Error("matching Slack team should pass")
		}
		if workspaceMatchesBinding(ProviderSlack, "T01", "T99") {
			t.Error("mismatched Slack team must fail")
		}
		if workspaceMatchesBinding(ProviderLinear, "org_1", "org_2") {
			t.Error("mismatched Linear org must fail")
		}
		if !workspaceMatchesBinding(ProviderGitHub, "acme/core", "Acme/Core") {
			t.Error("case-insensitive matching GitHub repo should pass")
		}
		if !workspaceMatchesBinding(ProviderGitHub, "acme", "acme/core") {
			t.Error("org-level GitHub binding should match org repo")
		}
		if workspaceMatchesBinding(ProviderGitHub, "acme", "acme-evil/core") {
			t.Error("org-level GitHub binding must not match prefix-colliding org")
		}
		if workspaceMatchesBinding(ProviderGitHub, "acme/core", "acme/other") {
			t.Error("repo-level GitHub binding must not match sibling repo")
		}
	})

	t.Run("sanitizeExternalURL blocks javascript, data, file, userinfo, and control chars", func(t *testing.T) {
		for _, bad := range []string{
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"https://user:pass@github.com/acme/repo/issues/1",
			"https://github.com/acme/repo\nX-Injected: 1",
		} {
			if got := sanitizeExternalURL(bad); got != "" {
				t.Errorf("sanitizeExternalURL(%q) = %q, want empty", bad, got)
			}
		}
		if got := sanitizeExternalURL("https://github.com/acme/core/issues/77"); got != "https://github.com/acme/core/issues/77" {
			t.Errorf("valid external URL rejected: %q", got)
		}
	})
}

func TestParseInboundEventExplicitMention(t *testing.T) {
	t.Parallel()

	// Slack app_mention is an explicit mention.
	appMention := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"app_mention","user":"U02","channel":"C03","thread_ts":"1750000000.000100","ts":"1750000005.000100","text":"<@UBOT> wake back up"}}`)
	parsed, err := ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", nil, appMention)
	if err != nil || !parsed.ExplicitMention || !parsed.DirectTrigger {
		t.Fatalf("Slack app_mention = %+v err=%v, want ExplicitMention=true", parsed, err)
	}

	// Slack thread reply without @mention is NOT an explicit mention.
	plainReply := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"message","user":"U02","channel":"C03","thread_ts":"1750000000.000100","ts":"1750000006.000100","text":"still chatting here"}}`)
	parsed, err = ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", nil, plainReply)
	if err != nil || parsed.ExplicitMention || parsed.DirectTrigger {
		t.Fatalf("Slack plain reply = %+v err=%v, want ExplicitMention=false", parsed, err)
	}

	// Slack DM without @mention has DirectTrigger=true, ExplicitMention=false; with <@UBOT> has ExplicitMention=true.
	dmPlain := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"message","channel_type":"im","user":"U02","channel":"D03","ts":"1750000007.000100","text":"hi"}}`)
	parsed, err = ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", nil, dmPlain)
	if err != nil || !parsed.DirectTrigger || parsed.ExplicitMention {
		t.Fatalf("Slack plain DM = %+v err=%v, want DirectTrigger=true ExplicitMention=false", parsed, err)
	}
	dmMention := []byte(`{"type":"event_callback","team_id":"T01","event":{"type":"message","channel_type":"im","user":"U02","channel":"D03","ts":"1750000008.000100","text":"<@UBOT> rejoin"}}`)
	parsed, err = ParseInboundEvent(ProviderSlack, "T01", "UBOT", "releasebot", nil, dmMention)
	if err != nil || !parsed.DirectTrigger || !parsed.ExplicitMention {
		t.Fatalf("Slack mention DM = %+v err=%v, want ExplicitMention=true", parsed, err)
	}

	// GitHub @handle comment sets ExplicitMention=true; plain comment sets ExplicitMention=false.
	ghHdr := http.Header{"X-GitHub-Event": []string{"issue_comment"}, "X-GitHub-Delivery": []string{"del-1"}}
	ghMention := []byte(`{"action":"created","repository":{"full_name":"acme/core"},"sender":{"login":"alice","name":"Alice","type":"User"},"issue":{"number":77},"comment":{"id":9001,"body":"@codebot check again"}}`)
	parsed, err = ParseInboundEvent(ProviderGitHub, "acme/core", "", "codebot", ghHdr, ghMention)
	if err != nil || !parsed.ExplicitMention {
		t.Fatalf("GitHub mention = %+v err=%v, want ExplicitMention=true", parsed, err)
	}
	ghPlain := []byte(`{"action":"created","repository":{"full_name":"acme/core"},"sender":{"login":"alice","name":"Alice","type":"User"},"issue":{"number":77},"comment":{"id":9002,"body":"looks good to me"}}`)
	parsed, err = ParseInboundEvent(ProviderGitHub, "acme/core", "", "codebot", ghHdr, ghPlain)
	if err != nil || parsed.ExplicitMention {
		t.Fatalf("GitHub plain comment = %+v err=%v, want ExplicitMention=false", parsed, err)
	}

	// Linear @handle comment sets ExplicitMention=true; label-only update sets DirectTrigger=true, ExplicitMention=false.
	linMention := []byte(`{"type":"Comment","action":"create","organizationId":"org_1","actor":{"id":"u1","name":"Carol","type":"user"},"data":{"id":"c1","body":"@triage come back","issue":{"identifier":"ENG-101"}}}`)
	parsed, err = ParseInboundEvent(ProviderLinear, "org_1", "", "triage", nil, linMention)
	if err != nil || !parsed.ExplicitMention {
		t.Fatalf("Linear mention comment = %+v err=%v, want ExplicitMention=true", parsed, err)
	}
	linLabelOnly := []byte(`{"type":"Issue","action":"update","organizationId":"org_1","actor":{"id":"u1","name":"Carol","type":"user"},"data":{"id":"iss_1","identifier":"ENG-101","title":"Fix timeout","team":{"id":"t1","key":"ENG"},"labels":[{"name":"bot:triage"}]}}`)
	parsed, err = ParseInboundEvent(ProviderLinear, "org_1", "", "triage", nil, linLabelOnly)
	if err != nil || !parsed.DirectTrigger || parsed.ExplicitMention {
		t.Fatalf("Linear label-only = %+v err=%v, want DirectTrigger=true ExplicitMention=false", parsed, err)
	}
}
