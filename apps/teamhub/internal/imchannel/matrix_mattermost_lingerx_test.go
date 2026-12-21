package imchannel

import (
	"errors"
	"net/http"
	"testing"
)

func TestMatrixMattermostProvidersRegistered(t *testing.T) {
	for _, provider := range []string{"matrix", "mattermost"} {
		desc, ok := LookupProvider(provider)
		if !ok || desc.AuthMode != AuthModeCredentialsPairingCode || !desc.RequiresOwnerPairingCode {
			t.Fatalf("provider %s is not registered with pairing", provider)
		}
	}
}

func TestLingerXSelfHostedClientDisablesRedirects(t *testing.T) {
	client, err := NewLingerXSelfHostedHTTPClient("https://matrix.example.test", false)
	if err != nil {
		t.Fatal(err)
	}
	err = client.CheckRedirect(&http.Request{}, nil)
	if !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("CheckRedirect error = %v, want ErrUseLastResponse", err)
	}
	if _, err := NewLingerXSelfHostedHTTPClient("https://169.254.169.254", true); err == nil {
		t.Fatal("metadata target was accepted")
	}
}

func TestLingerXSelfHostedURLPolicy(t *testing.T) {
	tests := []struct {
		name         string
		url          string
		allowPrivate bool
		wantError    bool
	}{
		{name: "public https", url: "https://matrix.example.test", wantError: false},
		{name: "http disabled", url: "http://matrix.example.test", wantError: true},
		{name: "private disabled", url: "https://127.0.0.1", wantError: true},
		{name: "private enabled", url: "http://127.0.0.1", allowPrivate: true, wantError: false},
		{name: "metadata always blocked", url: "http://169.254.169.254", allowPrivate: true, wantError: true},
		{name: "userinfo blocked", url: "https://user:pass@matrix.example.test", wantError: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := ValidateLingerXSelfHostedURL(tt.url, tt.allowPrivate, false); (got != nil) != tt.wantError {
				t.Fatalf("ValidateLingerXSelfHostedURL(%q, %t) error = %v, wantError %t", tt.url, tt.allowPrivate, got, tt.wantError)
			}
		})
	}
}
