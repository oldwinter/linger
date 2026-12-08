package feishu

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func feishuRandomCase(t *rapid.T, s, label string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i, r := range s {
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
		if r >= 'a' && r <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_%d", label, i)) {
			r -= 'a' - 'A'
		}
		b.WriteRune(r)
	}
	return b.String()
}

// Regression commits: f5e41fbde
func TestPropertyFeishuLoginURLDomainAllowlist(t *testing.T) {
	t.Parallel()
	allowedDomains := []string{"feishu.cn", "larksuite.com", "larkoffice.com", "feishu.net"}

	rapid.Check(t, func(t *rapid.T) {
		// 1. Valid credential-free HTTPS URLs on exact or subdomain of allowlisted domains
		// (empty or :443 port, <= 2048 bytes, no control chars) MUST be accepted.
		baseDomain := rapid.SampledFrom(allowedDomains).Draw(t, "baseDomain")
		subDepth := rapid.IntRange(0, 3).Draw(t, "subDepth")
		labels := make([]string, 0, subDepth+1)
		for i := range subDepth {
			lbl := rapid.StringMatching(`[a-z][a-z0-9-]{0,10}[a-z0-9]`).Draw(t, fmt.Sprintf("sub_%d", i))
			labels = append(labels, feishuRandomCase(t, lbl, fmt.Sprintf("subCase_%d", i)))
		}
		labels = append(labels, feishuRandomCase(t, baseDomain, "domCase"))
		host := strings.Join(labels, ".")
		port := rapid.SampledFrom([]string{"", ":443"}).Draw(t, "goodPort")
		path := "/" + rapid.StringMatching(`[a-zA-Z0-9/_-]{0,40}`).Draw(t, "goodPath")
		query := ""
		if rapid.Bool().Draw(t, "withQuery") {
			query = "?code=" + rapid.StringMatching(`[A-Za-z0-9_-]{4,20}`).Draw(t, "code")
		}
		padL := rapid.SampledFrom([]string{"", " "}).Draw(t, "padL")
		padR := rapid.SampledFrom([]string{"", " "}).Draw(t, "padR")
		validURL := padL + "https://" + host + port + path + query + padR

		if !isSafeFeishuLoginURL(validURL) {
			t.Fatalf("isSafeFeishuLoginURL rejected valid URL %q", validURL)
		}

		// 2. Adversarial / unsafe URLs MUST always be rejected.
		var badURL string
		switch rapid.IntRange(0, 7).Draw(t, "badKind") {
		case 0:
			// Non-HTTPS scheme.
			scheme := rapid.SampledFrom([]string{"http", "javascript", "data", "file", "ftp", "ws"}).Draw(t, "badScheme")
			badURL = scheme + "://open." + baseDomain + "/auth"
		case 1:
			// Suffix-spoofed host (e.g. evil-feishu.cn, notfeishu.cn).
			prefix := rapid.StringMatching(`[a-z]{1,8}[-a-z0-9]{0,6}`).Draw(t, "spoofPrefix")
			badURL = "https://" + prefix + baseDomain + "/auth"
		case 2:
			// Prefix-spoofed / subdomain-of-attacker host (e.g. feishu.cn.evil.com).
			attacker := rapid.StringMatching(`[a-z]{2,8}\.(com|org|net|io)`).Draw(t, "attacker")
			badURL = "https://" + baseDomain + "." + attacker + "/auth"
		case 3:
			// Embedded credentials.
			user := rapid.StringMatching(`[a-z]{2,8}`).Draw(t, "user")
			badURL = "https://" + user + ":pass@open." + baseDomain + "/auth"
		case 4:
			// Non-443 port.
			badPort := rapid.SampledFrom([]int{80, 444, 8080, 8443, 9000}).Draw(t, "badPort")
			badURL = fmt.Sprintf("https://open.%s:%d/auth", baseDomain, badPort)
		case 5:
			// Control characters inside URL.
			ctrl := rapid.SampledFrom([]string{"\r", "\n", "\t", "\x00", "\x1f", "\x7f"}).Draw(t, "ctrl")
			badURL = "https://open." + baseDomain + "/auth" + ctrl + "next"
		case 6:
			// Oversized (> 2048 bytes after trim).
			extra := rapid.IntRange(2050, 2200).Draw(t, "overLen")
			badURL = "https://open." + baseDomain + "/" + strings.Repeat("a", extra)
		default:
			// Empty, blank, or non-allowlisted domain / IP.
			badURL = rapid.SampledFrom([]string{
				"",
				"   ",
				"https://127.0.0.1/auth",
				"https://example.com/auth",
				"https://feishu.com/auth",
				"https://larksuite.cn/auth",
			}).Draw(t, "miscBad")
		}

		if isSafeFeishuLoginURL(badURL) {
			t.Fatalf("isSafeFeishuLoginURL accepted unsafe URL %q", badURL)
		}

		// 3. StartLogin enforces isSafeFeishuLoginURL end-to-end.
		badMailbox := NewMailbox(func(context.Context, string, map[string]any) (map[string]any, error) {
			return map[string]any{
				"status":           "ok",
				"verification_url": badURL,
				"expires_in":       300,
			}, nil
		}, nil)
		if _, err := badMailbox.StartLogin(context.Background(), "login_1"); err == nil {
			t.Fatalf("StartLogin accepted unsafe verification_url %q", badURL)
		} else {
			var compErr *ComputerError
			if !errors.As(err, &compErr) {
				t.Fatalf("StartLogin unsafe URL returned %T (%v), want *ComputerError", err, err)
			}
		}

		goodMailbox := NewMailbox(func(context.Context, string, map[string]any) (map[string]any, error) {
			return map[string]any{
				"status":           "ok",
				"verification_url": validURL,
				"expires_in":       300,
			}, nil
		}, nil)
		login, err := goodMailbox.StartLogin(context.Background(), "login_2")
		if err != nil {
			t.Fatalf("StartLogin rejected valid verification_url %q: %v", validURL, err)
		}
		if login.URL != strings.TrimSpace(validURL) {
			t.Fatalf("StartLogin URL = %q, want %q", login.URL, strings.TrimSpace(validURL))
		}
	})
}
