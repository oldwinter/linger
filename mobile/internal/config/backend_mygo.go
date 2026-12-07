//go:build !corebridge

package config

import (
	"errors"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/preferences"
)

// MyGoPreferencesBackend delegates to github.com/egoist/mygo/plugins/preferences.
type MyGoPreferencesBackend struct{}

func (MyGoPreferencesBackend) Get(key string, v any) bool  { return preferences.Get(key, v) }
func (MyGoPreferencesBackend) Set(key string, v any) error { return preferences.Set(key, v) }
func (MyGoPreferencesBackend) Delete(key string) error     { return preferences.Delete(key) }

// MyGoSecretsBackend delegates to OS-backed mygo.Secrets.
type MyGoSecretsBackend struct {
	Service string
}

func (b MyGoSecretsBackend) mod() mygo.SecretsModule {
	svc := b.Service
	if svc == "" {
		svc = secretService
	}
	return mygo.Secrets.Service(svc)
}

func (b MyGoSecretsBackend) Get(key string) ([]byte, error) {
	v, err := b.mod().Get(key)
	if errors.Is(err, mygo.ErrSecretNotFound) {
		return nil, ErrSecretNotFound
	}
	return v, err
}

func (b MyGoSecretsBackend) Set(key string, value []byte) error {
	return b.mod().Set(key, value)
}

func (b MyGoSecretsBackend) Delete(key string) error {
	return b.mod().Delete(key)
}

func defaultPreferencesBackend() PreferencesBackend {
	return MyGoPreferencesBackend{}
}

func defaultSecretsBackend() SecretsBackend {
	return MyGoSecretsBackend{Service: secretService}
}
