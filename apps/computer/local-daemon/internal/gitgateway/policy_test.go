package gitgateway

import (
	"errors"
	"net/http"
	"testing"
)

func TestCheckAPIRouteRejectsEncodedDotDotTraversal(t *testing.T) {
	policy := Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}}.Normalized()
	for _, raw := range []string{
		"/repos/oldwinter/linger/contents/..%2F..%2Fsecrets",
		"/repos/oldwinter/linger/contents/..%2f..%2f..%2fother-repo%2fpulls",
		"/repos/oldwinter/linger/branches/..%2F..%2Fpulls",
		"/repos/oldwinter/linger/contents/%2e%2e%2fsecrets",
		"/repos/oldwinter/linger/contents/%2F..%2Fpulls",
		"/repos/oldwinter/linger/contents/..%252F..%252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252f..%252f..%252fother-repo%252fpulls",
		"/repos/oldwinter/linger/contents/%252e%252e%252fsecrets",
		"/repos/oldwinter/linger/contents/..%25252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252525252Fsecrets",
		"/repos/oldwinter/linger/contents/..%252Fsecrets%25",
		"/repos/oldwinter/linger/contents/..%252F..%252Fsecrets%25ZZ",
		"/repos/oldwinter/linger/contents/..%25252Fsecrets%25",
	} {
		_, _, err := policy.CheckAPIRoute(http.MethodGet, raw, false)
		var policyErr *PolicyError
		if !errors.As(err, &policyErr) || policyErr.Code != "invalid_api_path" {
			t.Fatalf("encoded traversal error for %s = %v, want PolicyError invalid_api_path", raw, err)
		}
	}
}

func TestCheckAPIRoutePreservesDoubleEncodedLiteralSegments(t *testing.T) {
	policy := Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}}.Normalized()
	for _, tc := range []struct {
		rawPath string
		want    string
	}{
		{"/repos/oldwinter/linger/contents/100%2520.txt", "/repos/oldwinter/linger/contents/100%2520.txt"},
		{"/repos/oldwinter/linger/contents/100%2525.txt", "/repos/oldwinter/linger/contents/100%2525.txt"},
		{"/repos/oldwinter/linger/contents/foo%252Fbar", "/repos/oldwinter/linger/contents/foo%252Fbar"},
	} {
		repo, clean, err := policy.CheckAPIRoute(http.MethodGet, tc.rawPath, false)
		if err != nil || repo != "oldwinter/linger" || clean != tc.want {
			t.Fatalf("CheckAPIRoute(%q) = %q, %q, %v; want repo oldwinter/linger and clean %q", tc.rawPath, repo, clean, err, tc.want)
		}
	}
}

func TestCheckAPIRouteAllowsEncodedSlashBranchNames(t *testing.T) {
	policy := Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}}.Normalized()
	for _, raw := range []string{
		"/repos/oldwinter/linger/compare/main...feat%2Fpassport",
		"/repos/oldwinter/linger/branches/feat%2Fpassport",
	} {
		if _, _, err := policy.CheckAPIRoute(http.MethodGet, raw, false); err != nil {
			t.Fatalf("encoded branch slash rejected: %s: %v", raw, err)
		}
	}
	if hasEncodedTraversal("refs/heads/feat/passport") {
		t.Fatal("ordinary git branch path marked as traversal")
	}
}
