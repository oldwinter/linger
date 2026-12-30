package config

import (
	"slices"
	"testing"
)

func TestDocumentPreviewOriginIsolationAndListenerConfig(t *testing.T) {
	tests := []struct {
		name     string
		web      string
		cors     []string
		preview  string
		isolated bool
	}{
		{
			name:     "same localhost origin",
			web:      "http://localhost:3000",
			preview:  "http://localhost:3000",
			isolated: false,
		},
		{
			name:     "same localhost hostname different port shares cookies",
			web:      "http://localhost:3000",
			preview:  "http://localhost:41234",
			isolated: false,
		},
		{
			name:     "same localhost hostname with trailing DNS dot shares cookies",
			web:      "http://localhost:3000",
			preview:  "http://localhost.:41234",
			isolated: false,
		},
		{
			name:     "child subdomain of localhost shares loopback domain hierarchy",
			web:      "http://localhost:3000",
			preview:  "http://preview.localhost:41234",
			isolated: false,
		},
		{
			name:     "same IPv4 loopback hostname different port shares cookies",
			web:      "http://127.0.0.1:3000",
			preview:  "http://127.0.0.1:41234",
			isolated: false,
		},
		{
			name:     "IPv4 loopback preview rejected when 127.0.0.1 is in CORSAllowedOrigins",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://127.0.0.1:41234",
			isolated: false,
		},
		{
			name:     "IPv4-mapped IPv6 loopback preview rejected when 127.0.0.1 is in CORSAllowedOrigins",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://[::ffff:127.0.0.1]:41234",
			isolated: false,
		},
		{
			name:     "localhost preview rejected when localhost is in CORSAllowedOrigins",
			web:      "http://127.0.0.1:3000",
			cors:     []string{"http://127.0.0.1:3000", "http://localhost:3000"},
			preview:  "http://localhost:41234",
			isolated: false,
		},
		{
			name:     "IPv6 loopback preview rejected when ::1 is in CORSAllowedOrigins",
			web:      "http://[::1]:3000",
			cors:     []string{"http://[::1]:3000", "http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://[0:0:0:0:0:0:0:1]:41234",
			isolated: false,
		},
		{
			name:     "localhost vs IPv4 loopback same port shares web proxy",
			web:      "http://localhost:3000",
			preview:  "http://127.0.0.1:3000",
			isolated: false,
		},
		{
			name:     "localhost vs IPv4 loopback trailing dot same port shares web proxy",
			web:      "http://localhost:3000",
			preview:  "http://127.0.0.1.:3000",
			isolated: false,
		},
		{
			name:     "localhost vs IPv4 loopback distinct port isolated when CORS excludes 127.0.0.1",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000"},
			preview:  "http://127.0.0.1:41234",
			isolated: true,
		},
		{
			name:     "IPv4 loopback vs localhost distinct port isolated when CORS excludes localhost",
			web:      "http://127.0.0.1:3000",
			preview:  "http://localhost:41234",
			isolated: true,
		},
		{
			name:     "IPv6 loopback distinct port isolated from localhost and 127.0.0.1 CORS origins",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://[::1]:41234",
			isolated: true,
		},
		{
			name:     "IPv6 loopback same port rejected against localhost web proxy",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://[::1]:3000",
			isolated: false,
		},
		{
			name:     "distinct IPv4 loopback address distinct port isolated from 127.0.0.1",
			web:      "http://localhost:3000",
			cors:     []string{"http://localhost:3000", "http://127.0.0.1:3000"},
			preview:  "http://127.0.0.2:41234",
			isolated: true,
		},
		{
			name:     "remote same host",
			web:      "https://app.example.test",
			preview:  "https://app.example.test",
			isolated: false,
		},
		{
			name:     "remote same host with trailing DNS dot",
			web:      "https://app.example.test",
			preview:  "https://app.example.test.",
			isolated: false,
		},
		{
			name:     "remote same host different port shares cookies",
			web:      "https://app.example.test",
			preview:  "https://app.example.test:8443",
			isolated: false,
		},
		{
			name:     "child subdomain rejected against apex domain",
			web:      "https://example.com",
			cors:     []string{"https://example.com"},
			preview:  "https://preview.example.com",
			isolated: false,
		},
		{
			name:     "parent apex domain rejected against subdomain",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com"},
			preview:  "https://example.com",
			isolated: false,
		},
		{
			name:     "sibling subdomain rejected under shared eTLD+1",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com"},
			preview:  "https://preview.example.com",
			isolated: false,
		},
		{
			name:     "sibling subdomain rejected against additional CORSAllowedOrigins site",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com", "https://admin.example.org"},
			preview:  "https://preview.example.org",
			isolated: false,
		},
		{
			name:     "multi-part public suffix same eTLD+1 rejected (example.co.uk)",
			web:      "https://example.co.uk",
			cors:     []string{"https://example.co.uk"},
			preview:  "https://preview.example.co.uk",
			isolated: false,
		},
		{
			name:     "multi-part public suffix sibling subdomain rejected (example.co.uk)",
			web:      "https://app.example.co.uk",
			cors:     []string{"https://app.example.co.uk"},
			preview:  "https://preview.example.co.uk",
			isolated: false,
		},
		{
			name:     "multi-part public suffix distinct eTLD+1 allowed (a.co.uk vs b.co.uk)",
			web:      "https://a.co.uk",
			cors:     []string{"https://a.co.uk"},
			preview:  "https://b.co.uk",
			isolated: true,
		},
		{
			name:     "bare multi-label public suffix rejected fail-closed",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com"},
			preview:  "https://co.uk",
			isolated: false,
		},
		{
			name:     "malformed multi-dot hostname rejected fail-closed",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com"},
			preview:  "https://preview.example.net..",
			isolated: false,
		},
		{
			name:     "malformed CORSAllowedOrigins entry rejected fail-closed",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com", "https://bad..origin.example"},
			preview:  "https://preview.example.net",
			isolated: false,
		},
		{
			name:     "independent cross-site preview origin allowed (.example.net vs .example.com)",
			web:      "https://app.example.com",
			cors:     []string{"https://app.example.com"},
			preview:  "https://preview-artifacts.example.net",
			isolated: true,
		},
		{
			name:     "independent cross-site preview origin allowed (usercontent.dev vs linger.app)",
			web:      "https://linger.app",
			cors:     []string{"https://linger.app"},
			preview:  "https://preview.usercontent.dev",
			isolated: true,
		},
		{
			name:     "remote distinct preview host is isolated",
			web:      "https://app.example.test",
			cors:     []string{"https://app.example.test"},
			preview:  "https://preview.example-usercontent.test",
			isolated: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := Config{
				PublicWebURL:                tt.web,
				CORSAllowedOrigins:          tt.cors,
				DocumentPreviewPublicOrigin: tt.preview,
			}
			if got := cfg.DocumentPreviewOriginIsIsolated(); got != tt.isolated {
				t.Fatalf("DocumentPreviewOriginIsIsolated() = %v, want %v", got, tt.isolated)
			}
		})
	}

	// Default local dev Load() with WEB_PUBLIC_ORIGIN=http://localhost:3000 adds
	// http://127.0.0.1:3000 to CORSAllowedOrigins, so http://127.0.0.1:41234
	// shares cookie hostname 127.0.0.1 and MUST NOT report isolated.
	clearTeamHubEnvironment(t)
	t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
	t.Setenv("WEB_PUBLIC_ORIGIN", "http://localhost:3000")
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS", "127.0.0.1:41234")
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", "http://127.0.0.1:41234")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.DocumentPreviewHTTPAddress != "127.0.0.1:41234" {
		t.Fatalf("DocumentPreviewHTTPAddress = %q", cfg.DocumentPreviewHTTPAddress)
	}
	if cfg.DocumentPreviewOriginIsIsolated() {
		t.Fatalf("expected 127.0.0.1:41234 NOT to be isolated when CORSAllowedOrigins=%v includes 127.0.0.1:3000", cfg.CORSAllowedOrigins)
	}
	if !cfg.HasDistinctDocumentPreviewOrigin() {
		t.Fatal("expected 127.0.0.1:41234 to remain a distinct preview origin for CORS blocking")
	}
	if slices.Contains(cfg.CORSAllowedOrigins, cfg.DocumentPreviewPublicOrigin) {
		t.Fatalf("CORSAllowedOrigins unexpectedly included preview origin: %v", cfg.CORSAllowedOrigins)
	}

	// Using a distinct IPv6 loopback preview origin under default localhost
	// Load() stays isolated from both localhost:3000 and 127.0.0.1:3000.
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS", "[::1]:41234")
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", "http://[::1]:41234")
	ipv6Cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() with [::1] preview error = %v", err)
	}
	if !ipv6Cfg.DocumentPreviewOriginIsIsolated() {
		t.Fatalf("expected http://[::1]:41234 to be isolated from %v", ipv6Cfg.CORSAllowedOrigins)
	}

	// Explicit default ports and single trailing DNS root dots normalize away so
	// browser Origin headers and dedicated preview Host matching stay consistent.
	t.Setenv("WEB_PUBLIC_ORIGIN", "https://app.example.test:443")
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS", "")
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", "https://PREVIEW.example-usercontent.test.:443")
	t.Setenv("LIVEKIT_API_KEY", "lk_prod_test_key")
	t.Setenv("LIVEKIT_API_SECRET", "lk_prod_test_secret_1234567890")
	httpsCfg, err := Load()
	if err != nil {
		t.Fatalf("Load() with explicit :443 error = %v", err)
	}
	if httpsCfg.PublicWebURL != "https://app.example.test" {
		t.Fatalf("PublicWebURL = %q, want https://app.example.test", httpsCfg.PublicWebURL)
	}
	if httpsCfg.DocumentPreviewPublicOrigin != "https://preview.example-usercontent.test" {
		t.Fatalf("DocumentPreviewPublicOrigin = %q, want https://preview.example-usercontent.test", httpsCfg.DocumentPreviewPublicOrigin)
	}
	if !httpsCfg.DocumentPreviewOriginIsIsolated() {
		t.Fatal("expected cross-site https://preview.example-usercontent.test to be isolated from https://app.example.test")
	}

	// Same-site preview subdomain loads cleanly (for safe sandboxed fallback)
	// but MUST report DocumentPreviewOriginIsIsolated() == false.
	t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", "https://preview.example.test:443")
	sameSiteCfg, err := Load()
	if err != nil {
		t.Fatalf("Load() with same-site preview error = %v", err)
	}
	if sameSiteCfg.DocumentPreviewOriginIsIsolated() {
		t.Fatal("expected same-site https://preview.example.test NOT to be isolated from https://app.example.test")
	}
	if !sameSiteCfg.HasDistinctDocumentPreviewOrigin() {
		t.Fatal("expected same-site https://preview.example.test to stay marked as a distinct preview origin")
	}

	normalized, err := ParseCORSAllowedOrigins("https://app.example.test:443,http://localhost:80,https://app.example.test:8443")
	if err != nil {
		t.Fatalf("ParseCORSAllowedOrigins() error = %v", err)
	}
	wantNormalized := []string{"https://app.example.test", "http://localhost", "https://app.example.test:8443"}
	if !slices.Equal(normalized, wantNormalized) {
		t.Fatalf("ParseCORSAllowedOrigins() = %v, want %v", normalized, wantNormalized)
	}
}

func TestCanonicalOriginAndNormalizeHostnameTrailingDots(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"https://preview.example.net", "https://preview.example.net"},
		{"https://preview.example.net.", "https://preview.example.net"},
		{"https://PREVIEW.EXAMPLE.NET.:443", "https://preview.example.net"},
		{"http://LOCALHOST.:80", "http://localhost"},
		{"http://[0:0:0:0:0:0:0:1]:41234", "http://[::1]:41234"},
		{"https://[::1]:443", "https://[::1]"},
	} {
		got, err := ParseOrigin(tc.raw)
		if err != nil {
			t.Fatalf("ParseOrigin(%q) unexpected error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ParseOrigin(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	for _, bad := range []string{
		"",
		"https://.",
		"https://..",
		"https://preview.example.net..",
		"https://.preview.example.net",
		"https://preview..example.net",
		"http://127.0.0.1.:41234",
		"https://preview.example.net:",
		"https://preview.example.net:0",
		"https://preview.example.net:70000",
		"https://preview.example.net,https://preview.example.net",
		"https://[fe80::1%25eth0]",
	} {
		if got, err := ParseOrigin(bad); err == nil {
			t.Fatalf("ParseOrigin(%q) unexpectedly succeeded with %q", bad, got)
		}
	}

	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"Preview.Example.Net.", "preview.example.net"},
		{"[::1]", "::1"},
		{"0:0:0:0:0:0:0:1", "::1"},
		{"preview.example.net..", ""},
		{"preview..example.net", ""},
		{".example.net", ""},
		{".", ""},
		{"127.0.0.1.", ""},
		{"0177.0.0.1", ""},
		{"0177.0.0.1.", ""},
		{"127.1", ""},
		{"0x7f000001", ""},
		{"2130706433", ""},
		{"0x7f.0.0.1", ""},
		{"0177.1", ""},
		{"127.0.0.01", ""},
		{"[::ffff:127.0.0.1]", ""},
		{"[::ffff:7f00:1]", ""},
		{"preview.example.net. ", ""},
		{" preview.example.net", ""},
		{"", ""},
	} {
		if got := NormalizeHostname(tc.raw); got != tc.want {
			t.Fatalf("NormalizeHostname(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestDocumentPreviewRejectsNonCanonicalIPv4IPv4MappedIPv6AndFragments(t *testing.T) {
	rejectedOrigins := []string{
		"http://0177.0.0.1:41234",
		"http://0177.0.0.1:3000",
		"http://127.1:41234",
		"http://0x7f000001:41234",
		"http://2130706433:41234",
		"http://0x7f.0.0.1:41234",
		"http://0x7f.1:41234",
		"http://0177.1:41234",
		"http://127.0.0.01:41234",
		"http://0177.0.0.1.:41234",
		"http://127.0.0.1.:41234",
		"http://[::ffff:127.0.0.1]:41234",
		"http://[::ffff:7f00:1]:41234",
		"http://[0:0:0:0:0:ffff:127.0.0.1]:41234",
		"https://preview.other-domain.net#",
		"https://preview.other-domain.net#frag",
		"https://preview.other-domain.net?",
	}

	for _, origin := range rejectedOrigins {
		t.Run("rejected_"+origin, func(t *testing.T) {
			if got, err := ParseOrigin(origin); err == nil {
				t.Fatalf("ParseOrigin(%q) = %q, want error", origin, got)
			}
			for _, web := range []string{"http://localhost:3000", "https://app.example.com"} {
				cfg := Config{
					PublicWebURL:                web,
					CORSAllowedOrigins:          []string{web},
					DocumentPreviewPublicOrigin: origin,
				}
				if cfg.DocumentPreviewOriginIsIsolated() {
					t.Fatalf("DocumentPreviewOriginIsIsolated(web=%q, preview=%q) = true, want false", web, origin)
				}
			}

			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			t.Setenv("WEB_PUBLIC_ORIGIN", "http://localhost:3000")
			t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", origin)
			if cfg, err := Load(); err == nil {
				t.Fatalf("Load() unexpectedly accepted preview origin %q -> %q", origin, cfg.DocumentPreviewPublicOrigin)
			}
		})
	}

	// Unspecified addresses (0.0.0.0, [::]) must never be classified as isolated.
	for _, unspec := range []string{"http://0.0.0.0:41234", "http://[::]:41234"} {
		cfg := Config{
			PublicWebURL:                "https://app.example.com",
			CORSAllowedOrigins:          []string{"https://app.example.com"},
			DocumentPreviewPublicOrigin: unspec,
		}
		if cfg.DocumentPreviewOriginIsIsolated() {
			t.Fatalf("DocumentPreviewOriginIsIsolated(preview=%q) = true, want false", unspec)
		}
	}

	// WEB_PUBLIC_ORIGIN must also reject trailing '#' and non-canonical IPv4.
	for _, badWeb := range []string{"https://app.example.com#", "http://0177.0.0.1:3000", "http://[::ffff:127.0.0.1]:3000"} {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("WEB_PUBLIC_ORIGIN", badWeb)
		t.Setenv("LIVEKIT_API_KEY", "lk_prod_test_key")
		t.Setenv("LIVEKIT_API_SECRET", "lk_prod_test_secret_1234567890")
		if cfg, err := Load(); err == nil {
			t.Fatalf("Load() unexpectedly accepted WEB_PUBLIC_ORIGIN=%q -> %q", badWeb, cfg.PublicWebURL)
		}
	}

	// Benign valid cross-site and canonical non-loopback IPv4 preview origins remain accepted and isolated.
	for _, validPreview := range []string{
		"https://preview.other-domain.net",
		"https://docs-preview-2.other-domain.net:8443",
		"http://198.51.100.10:41234",
	} {
		t.Run("benign_"+validPreview, func(t *testing.T) {
			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			t.Setenv("WEB_PUBLIC_ORIGIN", "https://app.example.com")
			t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", validPreview)
			t.Setenv("LIVEKIT_API_KEY", "lk_prod_test_key")
			t.Setenv("LIVEKIT_API_SECRET", "lk_prod_test_secret_1234567890")
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load() rejected valid preview origin %q: %v", validPreview, err)
			}
			if !cfg.DocumentPreviewOriginIsIsolated() {
				t.Fatalf("DocumentPreviewOriginIsIsolated(%q) = false, want true", validPreview)
			}
		})
	}
}

func TestParseStrictPortAndLeadingZeroOriginPortsRejected(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want string
		ok   bool
	}{
		{"1", "1", true},
		{"80", "80", true},
		{"443", "443", true},
		{"3000", "3000", true},
		{"8443", "8443", true},
		{"65535", "65535", true},
		{"", "", false},
		{"0", "", false},
		{"00", "", false},
		{"080", "", false},
		{"0443", "", false},
		{"03000", "", false},
		{"+3000", "", false},
		{"-3000", "", false},
		{" 80", "", false},
		{"80 ", "", false},
		{"65536", "", false},
		{"999999", "", false},
		{"\uff18\uff10", "", false},
		{"\u0663\u0660\u0660\u0660", "", false},
	} {
		got, ok := ParseStrictPort(tc.raw)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("ParseStrictPort(%q) = (%q, %v), want (%q, %v)", tc.raw, got, ok, tc.want, tc.ok)
		}
	}

	// Leading-zero loopback alias must never report as a distinct preview origin.
	leadingZeroSamePort := Config{
		PublicWebURL:                "http://localhost:3000",
		DocumentPreviewPublicOrigin: "http://localhost:03000",
	}
	if leadingZeroSamePort.HasDistinctDocumentPreviewOrigin() {
		t.Fatal("HasDistinctDocumentPreviewOrigin(localhost:3000 vs localhost:03000) = true, want false")
	}

	badPortOrigins := []string{
		"http://[::1]:03000",
		"http://[::1]:080",
		"https://preview.other-domain.net:0443",
		"http://198.51.100.10:+3000",
		"http://198.51.100.10:0",
		"http://localhost:03000",
	}
	for _, origin := range badPortOrigins {
		t.Run("reject_"+origin, func(t *testing.T) {
			if got, err := ParseOrigin(origin); err == nil {
				t.Fatalf("ParseOrigin(%q) = %q, want error", origin, got)
			}
			for _, web := range []string{"http://localhost:3000", "https://app.example.com"} {
				cfg := Config{
					PublicWebURL:                web,
					CORSAllowedOrigins:          []string{web},
					DocumentPreviewPublicOrigin: origin,
				}
				if cfg.DocumentPreviewOriginIsIsolated() {
					t.Fatalf("DocumentPreviewOriginIsIsolated(web=%q, preview=%q) = true, want false", web, origin)
				}
				if cfg.HasDistinctDocumentPreviewOrigin() {
					t.Fatalf("HasDistinctDocumentPreviewOrigin(web=%q, preview=%q) = true, want false", web, origin)
				}
			}

			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			t.Setenv("WEB_PUBLIC_ORIGIN", "http://localhost:3000")
			t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", origin)
			if cfg, err := Load(); err == nil {
				t.Fatalf("Load() unexpectedly accepted TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN=%q -> %q", origin, cfg.DocumentPreviewPublicOrigin)
			}
		})
	}

	// Benign canonical ports continue passing Load() and isolation checks.
	for _, tc := range []struct {
		web      string
		preview  string
		wantPrev string
		isolated bool
	}{
		{"http://localhost:3000", "http://[::1]:41234", "http://[::1]:41234", true},
		{"https://app.example.com:443", "https://preview.other-domain.net:443", "https://preview.other-domain.net", true},
		{"http://app.example.com:80", "http://preview.other-domain.net:80", "http://preview.other-domain.net", true},
		{"https://app.example.com", "https://preview.other-domain.net:8443", "https://preview.other-domain.net:8443", true},
	} {
		t.Run("benign_port_"+tc.preview, func(t *testing.T) {
			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			t.Setenv("WEB_PUBLIC_ORIGIN", tc.web)
			t.Setenv("TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN", tc.preview)
			t.Setenv("LIVEKIT_API_KEY", "lk_prod_test_key")
			t.Setenv("LIVEKIT_API_SECRET", "lk_prod_test_secret_1234567890")
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load(web=%q, preview=%q) error = %v", tc.web, tc.preview, err)
			}
			if cfg.DocumentPreviewPublicOrigin != tc.wantPrev {
				t.Fatalf("DocumentPreviewPublicOrigin = %q, want %q", cfg.DocumentPreviewPublicOrigin, tc.wantPrev)
			}
			if cfg.DocumentPreviewOriginIsIsolated() != tc.isolated {
				t.Fatalf("DocumentPreviewOriginIsIsolated() = %v, want %v", cfg.DocumentPreviewOriginIsIsolated(), tc.isolated)
			}
		})
	}
}
