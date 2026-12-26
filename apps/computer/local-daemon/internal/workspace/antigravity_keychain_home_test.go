package workspace

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAntigravityKeychainRetiresUnifiedFileResident(t *testing.T) {
	t.Parallel()
	for _, name := range []string{antigravityUnifiedOAuthTokenFile, antigravityUnifiedOAuthSessionFile} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			env := map[string]string{"HOME": t.TempDir()}
			host := filepath.Join(AntigravityUserAppDataDir(env), name)
			if err := os.MkdirAll(filepath.Dir(host), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(host, []byte("file login"), 0o600); err != nil {
				t.Fatal(err)
			}
			identity := RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "antigravity"}
			retired := 0
			prepare := func(keychain bool, wantResidentFile bool) string {
				t.Helper()
				home, err := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, func(path string) error {
					retired++
					_, err := os.Stat(filepath.Join(AntigravityAppDataDir(path), name))
					if wantResidentFile && err != nil {
						t.Error("retired resident after changing its login")
					}
					return nil
				}, AntigravityRuntimeHomeOptions{UseHostKeychain: keychain})
				if err != nil {
					t.Fatal(err)
				}
				if err := home.Close(); err != nil {
					t.Fatal(err)
				}
				return filepath.Join(AntigravityAppDataDir(home.Path), name)
			}
			path := prepare(false, false)
			if _, err := os.Stat(path); err != nil {
				t.Fatal("file login was not seeded")
			}
			retired = 0
			prepare(true, true)
			if _, err := os.Stat(path); !os.IsNotExist(err) || retired != 1 {
				t.Fatalf("file to Keychain: stat=%v retirements=%d", err, retired)
			}
			// An earlier failed fallback may leave a file even when the marker says absent.
			if err := os.WriteFile(path, []byte("orphan"), 0o600); err != nil {
				t.Fatal(err)
			}
			prepare(true, true)
			if _, err := os.Stat(path); !os.IsNotExist(err) || retired != 2 {
				t.Fatalf("orphan: stat=%v retirements=%d", err, retired)
			}
			prepare(true, false)
			if retired != 2 {
				t.Fatal("stable Keychain launch retired a clean resident")
			}
			prepare(false, false)
			if b, err := os.ReadFile(path); err != nil || string(b) != "file login" || retired != 3 {
				t.Fatal("return to file mode did not reseed and retire")
			}
			if b, err := os.ReadFile(host); err != nil || string(b) != "file login" {
				t.Fatal("host login changed")
			}
		})
	}
}
