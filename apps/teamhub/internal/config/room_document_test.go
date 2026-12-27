package config

import "testing"

func TestLoadRejectsInvalidRoomDocumentRuntimeConfiguration(t *testing.T) {
	for name, environment := range map[string]map[string]string{
		"URL without seed": {
			"TEAMHUB_DOCUMENT_RUNTIME_URL": "https://runtime.example.test",
		},
		"URL with path": {
			"TEAMHUB_DOCUMENT_RUNTIME_URL": "https://runtime.example.test/internal",
			"LINGER_SECRET_SEED":           testSecretSeed,
		},
	} {
		t.Run(name, func(t *testing.T) {
			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			for key, value := range environment {
				t.Setenv(key, value)
			}
			if _, err := Load(); err == nil {
				t.Fatal("Load accepted invalid Document Runtime configuration")
			}
		})
	}
}
