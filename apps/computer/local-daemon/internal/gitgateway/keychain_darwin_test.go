//go:build darwin

package gitgateway

import (
	"context"
	"testing"
)

func TestKeychainPATSourceStoreRejectsInvalidCharacters(t *testing.T) {
	ctx := context.Background()
	src := NewKeychainPATSource("default")

	for _, badToken := range []string{
		"",
		"   ",
		"ghp_abc\ndef",
		"ghp_abc\rdef",
		"ghp_abc\x00def",
		`ghp_abc"def`,
		`ghp_abc\def`,
	} {
		if err := src.Store(ctx, badToken); err == nil {
			t.Fatalf("expected Store to reject token %q", badToken)
		}
	}

	badService := &KeychainPATSource{Service: `com.lingerx\evil`, Account: "default"}
	if err := badService.Store(ctx, "github_pat_safe_value"); err == nil {
		t.Fatal("expected Store to reject backslash in service name")
	}

	badAccount := &KeychainPATSource{Service: KeychainServiceName, Account: `acct"quote`}
	if err := badAccount.Store(ctx, "github_pat_safe_value"); err == nil {
		t.Fatal("expected Store to reject quote in account name")
	}

	var nilSrc *KeychainPATSource
	if err := nilSrc.Store(ctx, "github_pat_safe_value"); err == nil {
		t.Fatal("expected nil KeychainPATSource Store to fail")
	}
	if err := nilSrc.Delete(ctx); err == nil {
		t.Fatal("expected nil KeychainPATSource Delete to fail")
	}
}
