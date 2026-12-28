package mcpproxy

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestClassifyServerErrorAndClosedTemplateSanitization(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name          string
		serverID      string
		displayName   string
		err           error
		wantReason    string
		wantDetail    string
		wantRetryable bool
	}{
		{
			name:          "timeout via deadline exceeded",
			serverID:      "linear",
			displayName:   "Linear",
			err:           context.DeadlineExceeded,
			wantReason:    ReasonTimeout,
			wantDetail:    "MCP server timed out while starting",
			wantRetryable: true,
		},
		{
			name:          "credentials missing via 401",
			serverID:      "github",
			displayName:   "GitHub",
			err:           HTTPStatusError{Method: "initialize", StatusCode: http.StatusUnauthorized},
			wantReason:    ReasonCredentialsMissing,
			wantDetail:    "MCP server requires credentials",
			wantRetryable: true,
		},
		{
			name:          "policy blocked via 403",
			serverID:      "corp-db",
			displayName:   "Corp DB",
			err:           HTTPStatusError{Method: "tools/list", StatusCode: http.StatusForbidden},
			wantReason:    ReasonPolicyBlocked,
			wantDetail:    "MCP server is blocked by policy",
			wantRetryable: false,
		},
		{
			name:          "explicit policy error",
			serverID:      "internal",
			displayName:   "Internal",
			err:           ErrPolicyBlocked,
			wantReason:    ReasonPolicyBlocked,
			wantDetail:    "MCP server is blocked by policy",
			wantRetryable: false,
		},
		{
			name:          "generic start error strips all raw secrets and paths via closed template",
			serverID:      "github",
			displayName:   "GitHub",
			err:           errors.New("token ABC123SECRET api_key XYZ999 unprefixed aB3dE6fG9hI2jK5lM8nO1pQ4 /srv/private/key.pem /workspace/secret /mnt/data/cred.json C:\\Users\\alice\\secret"),
			wantReason:    ReasonStartFailed,
			wantDetail:    "MCP server failed to start",
			wantRetryable: true,
		},
	}

	forbidden := []string{
		"ABC123SECRET",
		"XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		"C:\\Users\\alice\\secret",
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			diag := ClassifyServerError(tc.serverID, tc.displayName, tc.err)
			if diag.Reason != tc.wantReason || diag.Retryable != tc.wantRetryable || diag.Detail != tc.wantDetail {
				t.Fatalf("ClassifyServerError() = %+v, want reason=%q detail=%q retryable=%v", diag, tc.wantReason, tc.wantDetail, tc.wantRetryable)
			}
			for _, secret := range forbidden {
				if strings.Contains(diag.Detail, secret) || strings.Contains(diag.ServerID, secret) || strings.Contains(diag.DisplayName, secret) {
					t.Fatalf("diagnosis leaked %q: %+v", secret, diag)
				}
			}
		})
	}
}

func TestClassifyServerErrorSanitizesUnsafeIdentifiers(t *testing.T) {
	t.Parallel()

	unsafeInputs := []string{
		"token ABC123SECRET",
		"api_key XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		`C:\Users\alice\secret`,
		"https://user:pass@mcp.example/v1",
	}

	for _, raw := range unsafeInputs {
		diag := ClassifyServerError(raw, raw, errors.New("boom: "+raw))
		if diag.ServerID != defaultSafeServerID {
			t.Fatalf("SanitizeServerID(%q) = %q, want %q", raw, diag.ServerID, defaultSafeServerID)
		}
		if diag.DisplayName != defaultSafeDisplayName {
			t.Fatalf("SanitizeDisplayName(%q) = %q, want %q", raw, diag.DisplayName, defaultSafeDisplayName)
		}
		if diag.Detail != "MCP server failed to start" {
			t.Fatalf("Detail(%q) = %q, want canonical template", raw, diag.Detail)
		}
		for _, leaked := range []string{"ABC123SECRET", "XYZ999", "aB3dE6fG9hI2jK5lM8nO1pQ4", "/srv/", "/workspace/", "/mnt/", `C:\Users`, "pass@"} {
			if strings.Contains(diag.ServerID, leaked) || strings.Contains(diag.DisplayName, leaked) || strings.Contains(diag.Detail, leaked) {
				t.Fatalf("leaked %q for raw %q: %+v", leaked, raw, diag)
			}
		}
	}
}

func TestSetDiagnoseReadinessHealthyAndDegraded(t *testing.T) {
	t.Parallel()

	emptySet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-empty", ExecutionLeaseID: "lease-0"})
	if err != nil {
		t.Fatal(err)
	}
	defer emptySet.Close()
	if emptySet.HasServers() {
		t.Fatal("empty set must report HasServers() == false")
	}

	healthySet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-healthy", ExecutionLeaseID: "lease-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer healthySet.Close()
	if err := healthySet.AddLocal(LocalBinding{
		Name:      "linear",
		URL:       "http://127.0.0.1:9001/mcp",
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	if !healthySet.HasServers() {
		t.Fatal("healthy set with binding must report HasServers() == true")
	}
	healthy := healthySet.DiagnoseReadiness(context.Background())
	if healthy.Status != DiagnosisStatusHealthy || len(healthy.Servers) != 0 || healthy.Retryable {
		t.Fatalf("healthy diagnosis = %+v", healthy)
	}

	degradedSet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-degraded", ExecutionLeaseID: "lease-2"})
	if err != nil {
		t.Fatal(err)
	}
	defer degradedSet.Close()
	if err := degradedSet.AddLocal(LocalBinding{
		Name:      "github",
		URL:       "http://127.0.0.1:9002/mcp",
		WaitReady: func(context.Context) error { return ErrCredentialsMissing },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	if err := degradedSet.AddLocal(LocalBinding{
		Name:      "linear",
		URL:       "http://127.0.0.1:9003/mcp",
		WaitReady: func(context.Context) error { return context.DeadlineExceeded },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	degraded := degradedSet.DiagnoseReadiness(context.Background())
	if degraded.Status != DiagnosisStatusDegraded || !degraded.Retryable || len(degraded.Servers) != 2 {
		t.Fatalf("degraded diagnosis = %+v", degraded)
	}
	if degraded.Servers[0].ServerID != "github" || degraded.Servers[0].Reason != ReasonCredentialsMissing {
		t.Fatalf("server[0] = %+v", degraded.Servers[0])
	}
	if degraded.Servers[1].ServerID != "linear" || degraded.Servers[1].Reason != ReasonTimeout {
		t.Fatalf("server[1] = %+v", degraded.Servers[1])
	}
}

func assertValidUniqueDiagnosisIDs(t *testing.T, servers []ServerDiagnosis) []string {
	t.Helper()
	ids := make([]string, 0, len(servers))
	seen := make(map[string]struct{}, len(servers))
	for _, srv := range servers {
		if len(srv.ServerID) > maxDiagnosisIDLen {
			t.Fatalf("server_id %q exceeds max len %d (got %d)", srv.ServerID, maxDiagnosisIDLen, len(srv.ServerID))
		}
		if !safeServerIDPattern.MatchString(srv.ServerID) {
			t.Fatalf("server_id %q violates safeServerIDPattern", srv.ServerID)
		}
		if SanitizeServerID(srv.ServerID) != srv.ServerID {
			t.Fatalf("server_id %q does not round-trip through SanitizeServerID (got %q)", srv.ServerID, SanitizeServerID(srv.ServerID))
		}
		if _, dup := seen[srv.ServerID]; dup {
			t.Fatalf("duplicate server_id %q in %+v", srv.ServerID, servers)
		}
		seen[srv.ServerID] = struct{}{}
		ids = append(ids, srv.ServerID)
	}
	return ids
}

func TestSetDiagnoseReadinessDeduplicatesCollidingIDsAndEnforcesMaxLen(t *testing.T) {
	t.Parallel()

	t.Run("fallback collision with literal mcp_server_2 in both registration orders", func(t *testing.T) {
		orders := [][]string{
			{"https://a.invalid", "https://b.invalid", "mcp_server_2"},
			{"mcp_server_2", "https://a.invalid", "https://b.invalid"},
		}
		want := []string{"mcp_server", "mcp_server_2", "mcp_server_2_2"}
		for idx, names := range orders {
			set, err := Open(context.Background(), nil, OperationIdentity{
				OperationID:      fmt.Sprintf("op-collision-%d", idx),
				ExecutionLeaseID: fmt.Sprintf("lease-collision-%d", idx),
			})
			if err != nil {
				t.Fatal(err)
			}
			for portIdx, name := range names {
				if err := set.AddLocal(LocalBinding{
					Name:      name,
					URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9100+idx*10+portIdx),
					WaitReady: func(context.Context) error { return context.DeadlineExceeded },
					Close:     func() error { return nil },
				}); err != nil {
					t.Fatal(err)
				}
			}
			summary := set.DiagnoseReadiness(context.Background())
			_ = set.Close()
			got := assertValidUniqueDiagnosisIDs(t, summary.Servers)
			if strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("order %d: got IDs %v, want %v", idx, got, want)
			}
		}
	})

	t.Run("64-char identical names and 62-char shared prefix with literal _2", func(t *testing.T) {
		long64 := strings.Repeat("a", 64)
		prefix21 := strings.Repeat("a", 21)
		prefix20 := strings.Repeat("a", 20)
		dotPrefix62 := "s." + strings.Repeat("a", 60)

		setIdentical, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-len64", ExecutionLeaseID: "lease-len64"})
		if err != nil {
			t.Fatal(err)
		}
		defer setIdentical.Close()
		for i := range 11 {
			if err := setIdentical.AddLocal(LocalBinding{
				Name:      strings.Repeat(" ", i) + long64,
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9200+i),
				WaitReady: func(context.Context) error { return context.DeadlineExceeded },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		identicalSummary := setIdentical.DiagnoseReadiness(context.Background())
		identicalIDs := assertValidUniqueDiagnosisIDs(t, identicalSummary.Servers)
		wantIdentical := []string{
			long64,
			prefix21 + "_2",
			prefix21 + "_3",
			prefix21 + "_4",
			prefix21 + "_5",
			prefix21 + "_6",
			prefix21 + "_7",
			prefix21 + "_8",
			prefix21 + "_9",
			prefix20 + "_10",
			prefix20 + "_11",
		}
		if strings.Join(identicalIDs, ",") != strings.Join(wantIdentical, ",") {
			t.Fatalf("identical 64-char IDs = %v, want %v", identicalIDs, wantIdentical)
		}

		// Shared 62-char dot-bearing prefix in both ASCII sort orders relative to '_2'.
		prefixCases := []struct {
			name  string
			names []string
			want  []string
		}{
			{
				name:  "literal _2 sorts before bb",
				names: []string{dotPrefix62 + "bb", " " + dotPrefix62 + "bb", dotPrefix62 + "_2"},
				want:  []string{dotPrefix62 + "_2", dotPrefix62 + "bb", dotPrefix62 + "_3"},
			},
			{
				name:  "AA sorts before literal _2",
				names: []string{dotPrefix62 + "AA", " " + dotPrefix62 + "AA", dotPrefix62 + "_2"},
				want:  []string{dotPrefix62 + "AA", dotPrefix62 + "_2", dotPrefix62 + "_3"},
			},
		}
		for caseIdx, tc := range prefixCases {
			setPrefix, err := Open(context.Background(), nil, OperationIdentity{
				OperationID:      fmt.Sprintf("op-prefix-%d", caseIdx),
				ExecutionLeaseID: fmt.Sprintf("lease-prefix-%d", caseIdx),
			})
			if err != nil {
				t.Fatal(err)
			}
			for i, name := range tc.names {
				if err := setPrefix.AddLocal(LocalBinding{
					Name:      name,
					URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9300+caseIdx*10+i),
					WaitReady: func(context.Context) error { return context.DeadlineExceeded },
					Close:     func() error { return nil },
				}); err != nil {
					t.Fatal(err)
				}
			}
			prefixSummary := setPrefix.DiagnoseReadiness(context.Background())
			_ = setPrefix.Close()
			got := assertValidUniqueDiagnosisIDs(t, prefixSummary.Servers)
			if strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("%s: got IDs %v, want %v", tc.name, got, tc.want)
			}
		}
	})

	t.Run("64-char dot-chopping, _21 suffix, and secret-prefix fallback remain round-trip safe", func(t *testing.T) {
		dotChop2 := "s" + strings.Repeat("a", 60) + "1.x"
		setChop2, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-chop2", ExecutionLeaseID: "lease-chop2"})
		if err != nil {
			t.Fatal(err)
		}
		defer setChop2.Close()
		for i, name := range []string{dotChop2, " " + dotChop2} {
			if err := setChop2.AddLocal(LocalBinding{
				Name:      name,
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9600+i),
				WaitReady: func(context.Context) error { return context.DeadlineExceeded },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		gotChop2 := assertValidUniqueDiagnosisIDs(t, setChop2.DiagnoseReadiness(context.Background()).Servers)
		wantChop2 := []string{dotChop2, "s" + strings.Repeat("a", 20) + "_2"}
		if strings.Join(gotChop2, ",") != strings.Join(wantChop2, ",") {
			t.Fatalf("dot-chop 2x IDs = %v, want %v", gotChop2, wantChop2)
		}

		dotChop12 := "s" + strings.Repeat("a", 59) + "1.xy"
		setChop12, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-chop12", ExecutionLeaseID: "lease-chop12"})
		if err != nil {
			t.Fatal(err)
		}
		defer setChop12.Close()
		for i := range 12 {
			if err := setChop12.AddLocal(LocalBinding{
				Name:      strings.Repeat(" ", i) + dotChop12,
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9620+i),
				WaitReady: func(context.Context) error { return context.DeadlineExceeded },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		gotChop12 := assertValidUniqueDiagnosisIDs(t, setChop12.DiagnoseReadiness(context.Background()).Servers)
		wantChop12 := []string{
			dotChop12,
			"s" + strings.Repeat("a", 59) + "1._2",
			"s" + strings.Repeat("a", 59) + "1._3",
			"s" + strings.Repeat("a", 59) + "1._4",
			"s" + strings.Repeat("a", 59) + "1._5",
			"s" + strings.Repeat("a", 59) + "1._6",
			"s" + strings.Repeat("a", 59) + "1._7",
			"s" + strings.Repeat("a", 59) + "1._8",
			"s" + strings.Repeat("a", 59) + "1._9",
			"s" + strings.Repeat("a", 19) + "_10",
			"s" + strings.Repeat("a", 19) + "_11",
			"s" + strings.Repeat("a", 19) + "_12",
		}
		if strings.Join(gotChop12, ",") != strings.Join(wantChop12, ",") {
			t.Fatalf("dot-chop 12x IDs = %v, want %v", gotChop12, wantChop12)
		}

		// 20 servers forcing suffix _21 via dot-chopping short-prefix fallback.
		set21, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-suffix21", ExecutionLeaseID: "lease-suffix21"})
		if err != nil {
			t.Fatal(err)
		}
		defer set21.Close()
		names21 := make([]string, 0, maxDiagnosisServers)
		for n := 10; n <= 20; n++ {
			names21 = append(names21, fmt.Sprintf("s%s_%d", strings.Repeat("a", 19), n))
		}
		for n := 3; n <= 9; n++ {
			names21 = append(names21, fmt.Sprintf("s%s._%d", strings.Repeat("a", 60), n))
		}
		names21 = append(names21, "s"+strings.Repeat("a", 60)+"._2", " "+"s"+strings.Repeat("a", 60)+"._2")
		for i, name := range names21 {
			if err := set21.AddLocal(LocalBinding{
				Name:      name,
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9650+i),
				WaitReady: func(context.Context) error { return context.DeadlineExceeded },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		got21 := assertValidUniqueDiagnosisIDs(t, set21.DiagnoseReadiness(context.Background()).Servers)
		wantSuffix21 := "s" + strings.Repeat("a", 19) + "_21"
		if len(got21) != maxDiagnosisServers || got21[len(got21)-1] != wantSuffix21 {
			t.Fatalf("20-server _21 IDs = %v, want last=%q", got21, wantSuffix21)
		}

		// Appending _2 creating a secret prefix or keyword falls back cleanly to mcp_server_2.
		for _, tc := range []struct {
			name string
			base string
		}{
			{name: "secret prefix sk-12345", base: "sk-12345"},
			{name: "short truncation keyword _secret_", base: strings.Repeat("a", 14) + "_secretive"},
		} {
			entries := []ServerDiagnosis{
				ClassifyServerError(tc.base, tc.base, context.DeadlineExceeded),
				ClassifyServerError(tc.base, tc.base, context.DeadlineExceeded),
			}
			deduplicateServerDiagnoses(entries)
			got := assertValidUniqueDiagnosisIDs(t, entries)
			want := []string{tc.base, "mcp_server_2"}
			if strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("%s: got IDs %v, want %v", tc.name, got, want)
			}
		}
	})
}

func TestSetDiagnoseReadinessRetryableDerivedAfterTruncation(t *testing.T) {
	t.Parallel()

	t.Run("21st retryable server truncated out leaves summary non-retryable", func(t *testing.T) {
		set, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-trunc-false", ExecutionLeaseID: "lease-trunc-false"})
		if err != nil {
			t.Fatal(err)
		}
		defer set.Close()
		for i := 1; i <= 21; i++ {
			waitErr := ErrPolicyBlocked
			if i == 21 {
				waitErr = context.DeadlineExceeded
			}
			errToReturn := waitErr
			if err := set.AddLocal(LocalBinding{
				Name:      fmt.Sprintf("s%02d", i),
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9400+i),
				WaitReady: func(context.Context) error { return errToReturn },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		summary := set.DiagnoseReadiness(context.Background())
		if len(summary.Servers) != maxDiagnosisServers {
			t.Fatalf("len(Servers) = %d, want %d", len(summary.Servers), maxDiagnosisServers)
		}
		for _, srv := range summary.Servers {
			if srv.Retryable {
				t.Fatalf("expected all retained servers non-retryable, got %+v", srv)
			}
		}
		if summary.Retryable {
			t.Fatalf("summary.Retryable = true despite all %d retained servers having Retryable=false", len(summary.Servers))
		}
	})

	t.Run("20th retryable server retained keeps summary retryable", func(t *testing.T) {
		set, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-trunc-true", ExecutionLeaseID: "lease-trunc-true"})
		if err != nil {
			t.Fatal(err)
		}
		defer set.Close()
		for i := 1; i <= 21; i++ {
			waitErr := ErrPolicyBlocked
			if i == 20 {
				waitErr = context.DeadlineExceeded
			}
			errToReturn := waitErr
			if err := set.AddLocal(LocalBinding{
				Name:      fmt.Sprintf("s%02d", i),
				URL:       fmt.Sprintf("http://127.0.0.1:%d/mcp", 9500+i),
				WaitReady: func(context.Context) error { return errToReturn },
				Close:     func() error { return nil },
			}); err != nil {
				t.Fatal(err)
			}
		}
		summary := set.DiagnoseReadiness(context.Background())
		if len(summary.Servers) != maxDiagnosisServers {
			t.Fatalf("len(Servers) = %d, want %d", len(summary.Servers), maxDiagnosisServers)
		}
		if !summary.Retryable {
			t.Fatalf("summary.Retryable = false despite retained 20th server being retryable: %+v", summary.Servers[19])
		}
	})
}

func TestDeduplicateServerDiagnosesDirectOrderParityAndOpaqueSecretGuard(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  []string
		want []string
	}{
		{
			name: "two fallbacks then literal mcp_server_2",
			raw:  []string{"https://a.invalid", "https://b.invalid", "mcp_server_2"},
			want: []string{"mcp_server", "mcp_server_2", "mcp_server_2_2"},
		},
		{
			name: "literal mcp_server_2 then two fallbacks",
			raw:  []string{"mcp_server_2", "https://a.invalid", "https://b.invalid"},
			want: []string{"mcp_server_2", "mcp_server", "mcp_server_3"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entries := make([]ServerDiagnosis, 0, len(tc.raw))
			for _, raw := range tc.raw {
				entries = append(entries, ClassifyServerError(raw, raw, context.DeadlineExceeded))
			}
			deduplicateServerDiagnoses(entries)
			got := assertValidUniqueDiagnosisIDs(t, entries)
			if strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("got IDs %v, want %v", got, tc.want)
			}
		})
	}

	// Raw opaque secrets ending with _<digits> must be redacted fail-closed in
	// BOTH server_id and display_name without suffix stripping.
	opaqueSecrets := []string{
		"abcdefghijklmnopqrstuv_2",
		"abcdefghijklmnopqrst_1234",
		"abcdefghijklmnopqrstuvwxyz_99",
		"aB3dE6fG9hI2jK5lM8nO1pQ4_2",
		"tokenvaluewithdigitsonly_99",
	}
	for _, secret := range opaqueSecrets {
		diag := ClassifyServerError(secret, secret, context.DeadlineExceeded)
		if diag.ServerID != defaultSafeServerID {
			t.Fatalf("SanitizeServerID(%q) = %q, want %q", secret, diag.ServerID, defaultSafeServerID)
		}
		if diag.DisplayName != defaultSafeDisplayName {
			t.Fatalf("SanitizeDisplayName(%q) = %q, want %q", secret, diag.DisplayName, defaultSafeDisplayName)
		}
	}
}
