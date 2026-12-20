package native

// codexExternalSandboxPolicy is the only sandbox policy accepted for a
// managed execution turn. Codex 0.179.0 defines sandboxPolicy on turn/start
// and treats thread/start and thread/resume as separate lifecycle methods.
// Keeping this value structured avoids relying on prose or an ignored field.
func codexExternalSandboxPolicy() map[string]any {
	return map[string]any{
		"type":          "externalSandbox",
		"networkAccess": "restricted",
	}
}
