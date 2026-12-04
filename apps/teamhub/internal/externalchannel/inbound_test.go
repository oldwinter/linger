package externalchannel

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func TestVerifyInboundSignatureAndParsing(t *testing.T) {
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
