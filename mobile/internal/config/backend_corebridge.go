//go:build corebridge

package config

func defaultPreferencesBackend() PreferencesBackend {
	return NewMemoryPreferencesBackend()
}

func defaultSecretsBackend() SecretsBackend {
	return NewMemorySecretsBackend()
}
