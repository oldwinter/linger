package corebridge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func invokeHostOp(host HostBridge, op string, args map[string]any, out any) (code string, err error) {
	if host == nil {
		return "UNSUPPORTED", errors.ErrUnsupported
	}
	reqBytes, err := json.Marshal(HostCallRequest{
		V:    SchemaVersion,
		Op:   op,
		Args: args,
	})
	if err != nil {
		return "MARSHAL_ERROR", err
	}
	respBytes, callErr := host.CallHost(reqBytes)
	if callErr != nil {
		return "HOST_ERROR", callErr
	}
	if len(respBytes) == 0 {
		return "EMPTY_HOST_RESPONSE", fmt.Errorf("corebridge: empty host response for %s", op)
	}
	var resp HostCallResponse
	if err := json.Unmarshal(respBytes, &resp); err != nil {
		return "BAD_HOST_RESPONSE", fmt.Errorf("corebridge: decode host response for %s: %w", op, err)
	}
	if !resp.OK {
		c := resp.Code
		if c == "" {
			c = "HOST_ERROR"
		}
		if c == "NotFound" {
			return c, config.ErrSecretNotFound
		}
		if c == "Unsupported" || c == "UNSUPPORTED" {
			return c, errors.ErrUnsupported
		}
		msg := resp.Message
		if msg == "" {
			msg = op + " failed (" + c + ")"
		}
		return c, errors.New(msg)
	}
	if out != nil && len(resp.Data) > 0 && string(resp.Data) != "null" {
		if err := json.Unmarshal(resp.Data, out); err != nil {
			return "BAD_HOST_RESPONSE", fmt.Errorf("corebridge: decode host data for %s: %w", op, err)
		}
	}
	return "", nil
}

// hostSecretsBackend bridges config.SecretsBackend to Android Keystore / iOS Keychain.
type hostSecretsBackend struct {
	host HostBridge
}

func (b hostSecretsBackend) Get(key string) ([]byte, error) {
	var data struct {
		ValueBase64 string `json:"value_base64"`
		Value       string `json:"value"`
	}
	code, err := invokeHostOp(b.host, "secrets.get", map[string]any{"key": key}, &data)
	if err != nil {
		if code == "NotFound" || errors.Is(err, config.ErrSecretNotFound) {
			return nil, config.ErrSecretNotFound
		}
		return nil, err
	}
	if data.ValueBase64 != "" {
		return base64.StdEncoding.DecodeString(data.ValueBase64)
	}
	if data.Value != "" {
		return []byte(data.Value), nil
	}
	return nil, config.ErrSecretNotFound
}

func (b hostSecretsBackend) Set(key string, value []byte) error {
	_, err := invokeHostOp(b.host, "secrets.set", map[string]any{
		"key":          key,
		"value_base64": base64.StdEncoding.EncodeToString(value),
	}, nil)
	return err
}

func (b hostSecretsBackend) Delete(key string) error {
	code, err := invokeHostOp(b.host, "secrets.delete", map[string]any{"key": key}, nil)
	if code == "NotFound" || errors.Is(err, config.ErrSecretNotFound) {
		return nil
	}
	return err
}

// hostPrefsBackend optionally bridges config.PreferencesBackend to SharedPreferences / UserDefaults.
type hostPrefsBackend struct {
	host HostBridge
}

func (b hostPrefsBackend) Get(key string, v any) bool {
	var data struct {
		Found bool            `json:"found"`
		Value json.RawMessage `json:"value"`
	}
	if _, err := invokeHostOp(b.host, "prefs.get", map[string]any{"key": key}, &data); err != nil {
		return false
	}
	if !data.Found || len(data.Value) == 0 {
		return false
	}
	return json.Unmarshal(data.Value, v) == nil
}

func (b hostPrefsBackend) Set(key string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = invokeHostOp(b.host, "prefs.set", map[string]any{
		"key":   key,
		"value": json.RawMessage(raw),
	}, nil)
	return err
}

func (b hostPrefsBackend) Delete(key string) error {
	_, err := invokeHostOp(b.host, "prefs.delete", map[string]any{"key": key}, nil)
	return err
}

// hostPushProvider bridges pushbridge.Provider to FCM (Android) / APNs (iOS).
type hostPushProvider struct {
	host HostBridge

	mu          sync.Mutex
	nextID      int
	tokenSubs   map[int]func(string)
	messageSubs map[int]func([]byte)
	openedSubs  map[int]func([]byte)
}

func newHostPushProvider(host HostBridge) *hostPushProvider {
	return &hostPushProvider{
		host:        host,
		tokenSubs:   map[int]func(string){},
		messageSubs: map[int]func([]byte){},
		openedSubs:  map[int]func([]byte){},
	}
}

func (p *hostPushProvider) Configure(_ context.Context, cfg pushbridge.FirebaseConfig) error {
	_, err := invokeHostOp(p.host, "push.configure", map[string]any{
		"project_id": cfg.ProjectID,
		"app_id":     cfg.AppID,
		"api_key":    cfg.APIKey,
		"sender_id":  cfg.SenderID,
	}, nil)
	return err
}

func (p *hostPushProvider) Register(_ context.Context) (string, error) {
	var data struct {
		Token string `json:"token"`
	}
	if _, err := invokeHostOp(p.host, "push.register", nil, &data); err != nil {
		return "", err
	}
	return data.Token, nil
}

func (p *hostPushProvider) OnToken(fn func(token string)) func() {
	if fn == nil {
		return func() {}
	}
	p.mu.Lock()
	id := p.nextID
	p.nextID++
	p.tokenSubs[id] = fn
	p.mu.Unlock()
	return func() {
		p.mu.Lock()
		delete(p.tokenSubs, id)
		p.mu.Unlock()
	}
}

func (p *hostPushProvider) OnMessage(fn func(data []byte)) func() {
	if fn == nil {
		return func() {}
	}
	p.mu.Lock()
	id := p.nextID
	p.nextID++
	p.messageSubs[id] = fn
	p.mu.Unlock()
	return func() {
		p.mu.Lock()
		delete(p.messageSubs, id)
		p.mu.Unlock()
	}
}

func (p *hostPushProvider) OnOpened(fn func(data []byte)) func() {
	if fn == nil {
		return func() {}
	}
	p.mu.Lock()
	id := p.nextID
	p.nextID++
	p.openedSubs[id] = fn
	p.mu.Unlock()
	return func() {
		p.mu.Lock()
		delete(p.openedSubs, id)
		p.mu.Unlock()
	}
}

func (p *hostPushProvider) emitToken(token string) {
	p.mu.Lock()
	subs := make([]func(string), 0, len(p.tokenSubs))
	for _, fn := range p.tokenSubs {
		subs = append(subs, fn)
	}
	p.mu.Unlock()
	for _, fn := range subs {
		fn(token)
	}
}

func (p *hostPushProvider) emitMessage(data []byte) {
	p.mu.Lock()
	subs := make([]func([]byte), 0, len(p.messageSubs))
	for _, fn := range p.messageSubs {
		subs = append(subs, fn)
	}
	p.mu.Unlock()
	for _, fn := range subs {
		fn(data)
	}
}

func (p *hostPushProvider) emitOpened(data []byte) {
	p.mu.Lock()
	subs := make([]func([]byte), 0, len(p.openedSubs))
	for _, fn := range p.openedSubs {
		subs = append(subs, fn)
	}
	p.mu.Unlock()
	for _, fn := range subs {
		fn(data)
	}
}

// hostUpdaterPlatform bridges updater.Platform to AndroidUpdaterPlugin / iOS shell open.
type hostUpdaterPlatform struct {
	host        HostBridge
	appVersion  string
	versionCode int64
	cacheDir    string
}

func (u hostUpdaterPlatform) AppInfo(_ context.Context) (updater.AppInfo, error) {
	fallback := updater.AppInfo{
		VersionName: updater.NormalizeVersion(u.appVersion),
		VersionCode: u.versionCode,
		CacheDir:    u.cacheDir,
	}
	if fallback.VersionName == "" {
		fallback.VersionName = updater.EffectiveBuildVersion()
	}
	var resp struct {
		VersionName            string   `json:"version_name"`
		VersionCode            int64    `json:"version_code"`
		PrimaryABI             string   `json:"primary_abi"`
		SupportedABIs          []string `json:"supported_abis"`
		CanInstallPackages     bool     `json:"can_install_packages"`
		CanSelfInstall         bool     `json:"can_self_install"`
		CacheDir               string   `json:"cache_dir"`
		VoiceNativeLibsBundled bool     `json:"voice_native_libs_bundled"`
		BuildProfile           string   `json:"build_profile"`
	}
	_, err := invokeHostOp(u.host, "updater.appInfo", nil, &resp)
	if err != nil {
		if errors.Is(err, errors.ErrUnsupported) {
			return fallback, nil
		}
		return fallback, err
	}
	if v := updater.NormalizeVersion(resp.VersionName); v != "" {
		fallback.VersionName = v
	}
	if resp.VersionCode > 0 {
		fallback.VersionCode = resp.VersionCode
	}
	if resp.PrimaryABI != "" {
		fallback.PrimaryABI = resp.PrimaryABI
	}
	if len(resp.SupportedABIs) > 0 {
		fallback.SupportedABIs = resp.SupportedABIs
	}
	if resp.CacheDir != "" {
		fallback.CacheDir = resp.CacheDir
	}
	fallback.CanInstallPackages = resp.CanInstallPackages
	fallback.CanSelfInstall = resp.CanSelfInstall
	fallback.VoiceNativeLibsBundled = resp.VoiceNativeLibsBundled || updater.NormalizeBuildProfile(resp.BuildProfile) == updater.BuildProfileOfflineFull
	if profile := updater.NormalizeBuildProfile(resp.BuildProfile); profile != "" {
		fallback.BuildProfile = profile
	} else if fallback.VoiceNativeLibsBundled {
		fallback.BuildProfile = updater.BuildProfileOfflineFull
	} else {
		fallback.BuildProfile = updater.BuildProfileSlim
	}
	return fallback, nil
}

func (u hostUpdaterPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	var resp struct {
		CanInstallPackages bool `json:"can_install_packages"`
	}
	if _, err := invokeHostOp(u.host, "updater.canInstall", nil, &resp); err != nil {
		return false, err
	}
	return resp.CanInstallPackages, nil
}

func (u hostUpdaterPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	var resp struct {
		CanInstallPackages bool `json:"can_install_packages"`
	}
	if _, err := invokeHostOp(u.host, "updater.openUnknownSources", nil, &resp); err != nil {
		return false, err
	}
	return resp.CanInstallPackages, nil
}

func (u hostUpdaterPlatform) InstallAPK(_ context.Context, apkPath string) error {
	code, err := invokeHostOp(u.host, "updater.installApk", map[string]any{"path": apkPath}, nil)
	if err == nil {
		return nil
	}
	return &updater.UpdateError{Code: installErrorCode(code), Message: err.Error(), Cause: err}
}

// installErrorCode maps native installer failure codes (Android ApkInstaller)
// onto updater error codes so the UI can tell a missing permission or a
// signature conflict apart from a generic failure.
func installErrorCode(hostCode string) updater.ErrorCode {
	switch hostCode {
	case "PermissionRequired":
		return updater.ErrCodePermissionRequired
	case "SignatureConflict":
		return updater.ErrCodeSignatureConflict
	case "Unsupported", "UNSUPPORTED":
		return updater.ErrCodeUnsupported
	default:
		return updater.ErrCodeInstallFailed
	}
}

func (u hostUpdaterPlatform) OpenURL(rawURL string) error {
	if err := updater.ValidateURL(rawURL, false); err != nil {
		return err
	}
	_, err := invokeHostOp(u.host, "shell.openUrl", map[string]any{"url": rawURL}, nil)
	return err
}

type hostAndroidProgressNotifier struct {
	host HostBridge
}

func (n hostAndroidProgressNotifier) ShowOrUpdate(notification pushbridge.AndroidProgressNotification) error {
	args := map[string]any{
		"action":        "upsert",
		"notification":  notification,
		"privacy_epoch": notification.PrivacyEpoch,
	}
	if notification.SessionEpoch > 0 {
		args["session_epoch"] = notification.SessionEpoch
	}
	if notification.WorkspaceScope != "" {
		args["workspace_scope"] = notification.WorkspaceScope
	}
	if notification.HostProfileID != "" {
		args["host_profile_id"] = notification.HostProfileID
	}
	_, err := invokeHostOp(n.host, "notify.androidProgress", args, nil)
	return err
}

func (n hostAndroidProgressNotifier) Cancel(hostID string) error {
	return n.CancelStamped(pushbridge.AndroidProgressCancelRequest{HostID: hostID})
}

func (n hostAndroidProgressNotifier) CancelStamped(req pushbridge.AndroidProgressCancelRequest) error {
	args := map[string]any{
		"action":        "cancel",
		"host_id":       req.HostID,
		"privacy_epoch": req.PrivacyEpoch,
	}
	if req.SessionEpoch > 0 {
		args["session_epoch"] = req.SessionEpoch
	}
	if req.WorkspaceScope != "" {
		args["workspace_scope"] = req.WorkspaceScope
	}
	if req.HostProfileID != "" {
		args["host_profile_id"] = req.HostProfileID
	}
	_, err := invokeHostOp(n.host, "notify.androidProgress", args, nil)
	return err
}
