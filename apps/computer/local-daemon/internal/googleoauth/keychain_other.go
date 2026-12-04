//go:build !darwin

package googleoauth

func defaultKeyProvider(dir string) KeyProvider {
	return NewPrivateFSKeyProvider(dir)
}

func defaultKeyBackendName() string {
	return keyBackendFS
}
