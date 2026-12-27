package wikisync

import (
	"strings"
	"testing"
)

func TestPrivateGardenAllowlistBlocksPathNormalizationBypasses(t *testing.T) {
	t.Parallel()

	publishMD := "---\npublish: true\n---\n\n# Secret\n"
	bypassPaths := []string{
		"./contacts/ceo-personal.md",
		"topics/../contacts/ceo-personal.md",
		`contacts\ceo-personal.md`,
		"notes/contacts/ceo-personal.md",
		"./sessions/private-chat.md",
		"topics/../daily/2026-12-27.md",
		"topics/../../clients/vip-account.md",
		`topics\timeline\2026-12.md`,
		"topics/../index.md",
		"./index.md",
		"%69ndex.md",
		"topics/%69ndex",
		"topics%2FIndex%2Emd",
		"%63ontacts%2Fperson.md",
	}

	for _, p := range bypassPaths {
		col := CollectionFromPageKey(p)
		if !IsPermanentlyPrivateGardenPage(p, col) {
			t.Errorf("IsPermanentlyPrivateGardenPage(%q, %q) = false, want true", p, col)
		}
		if IsGardenPagePublishable(p, col, publishMD, true) {
			t.Errorf("IsGardenPagePublishable(%q, %q, publishMD, true) = true, want false", p, col)
		}
	}
}

func TestSanitizeForGardenRedactsNonCanonicalPrivateLinksAndIPv6Intranet(t *testing.T) {
	t.Parallel()

	raw := strings.Join([]string{
		"# Public Architecture",
		"",
		"Non-canonical links: [[topics/../contacts/alice-ceo]], [[contacts\\bob-cfo]], [[notes/contacts/carol-vp]].",
		"Markdown links: [Alice](topics/../contacts/alice-ceo.md), [Bob](contacts\\bob-cfo.md), [Daily](topics/../daily/2026-12-27.md).",
		"Intranet IPv6/unspecified URLs: http://[::ffff:127.0.0.1]:8080/admin, http://[::ffff:7f00:1]:8080/debug, http://[fd00::1]/secret, http://[fc12::1]/panel, http://[fe80::1]/meta, http://[fe80::1%25en0]/zoned, http://0.0.0.0:9000/metrics, http://[::]:9000/status.",
		"Public links kept: https://example.com/contacts/help, https://[2606:4700:4700::1111]/dns, and RFC5737 doc IP 203.0.113.10.",
	}, "\n")

	res := SanitizeForGarden(GardenExportInput{
		PageKey:    "topics/public-arch.md",
		Title:      "Public Architecture",
		Collection: "topics",
		Markdown:   raw,
		Options:    DefaultGardenExportOptions(),
	})
	if res.Blocked {
		t.Fatalf("unexpected secret block: %+v", res.Findings)
	}
	out := res.SanitizedMarkdown
	for _, forbidden := range []string{
		"alice-ceo",
		"bob-cfo",
		"carol-vp",
		"2026-12-27",
		"::ffff:127.0.0.1",
		"::ffff:7f00:1",
		"fd00::1",
		"fc12::1",
		"fe80::1",
		"fe80::1%25en0",
		"0.0.0.0:9000",
		"[::]:9000",
	} {
		if strings.Contains(out, forbidden) {
			t.Errorf("SanitizedMarkdown leaked %q:\n%s", forbidden, out)
		}
	}
	for _, kept := range []string{
		"https://example.com/contacts/help",
		"https://[2606:4700:4700::1111]/dns",
		"203.0.113.10",
		"[redacted-contact]",
		"[redacted-internal-address]",
	} {
		if !strings.Contains(out, kept) {
			t.Errorf("SanitizedMarkdown missing %q:\n%s", kept, out)
		}
	}
}
