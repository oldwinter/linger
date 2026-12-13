package corebridge

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/updater"
)

type installHost struct {
	*fakeHostBridge
	installed string
}

func (h *installHost) CallHost(raw []byte) ([]byte, error) {
	var req HostCallRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	switch req.Op {
	case "updater.canInstall":
		return json.Marshal(HostCallResponse{OK: true, Data: json.RawMessage(`{"can_install_packages":true}`)})
	case "updater.installApk":
		h.installed, _ = req.Args["path"].(string)
		return json.Marshal(HostCallResponse{OK: true})
	default:
		return h.fakeHostBridge.CallHost(raw)
	}
}

func startUpdate(t *testing.T, data []byte, serve http.HandlerFunc) (*Runtime, *installHost, string) {
	t.Helper()
	const name = "LingerX-1.0.0-android-arm64.apk"
	mux := http.NewServeMux()
	mux.HandleFunc("/latest", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"tag_name":"v1.0.0","assets":[{"name":"%s","size":%d,"browser_download_url":"http://%s/app.apk"},{"name":"SHA256SUMS.txt","size":120,"browser_download_url":"http://%s/sums"}]}`, name, len(data), r.Host, r.Host)
	})
	mux.HandleFunc("/sums", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintf(w, "%x  %s\n", sha256.Sum256(data), name) })
	mux.HandleFunc("/app.apk", serve)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	t.Setenv(updater.EnvUpdateURL, srv.URL+"/latest")
	t.Setenv(updater.EnvAllowInsecureHTTP, "true")
	dir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{CacheDir: dir, Platform: "android"})
	host := &installHost{fakeHostBridge: newFakeHostBridge()}
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	if _, err := rt.Dispatch([]byte(`{"type":"updater.check"}`)); err != nil {
		t.Fatal(err)
	}
	if snap := rt.Store().Updater().Snapshot(); snap.Status != updater.StatusAvailable {
		t.Fatalf("update check: %+v", snap)
	}
	return rt, host, dir
}

func TestUpdateTransfer(t *testing.T) {
	for _, action := range []string{"updater.download", "updater.install"} {
		t.Run(action, func(t *testing.T) {
			data := bytes.Repeat([]byte("PK\x03\x04test"), 1024)
			rt, host, _ := startUpdate(t, data, func(w http.ResponseWriter, r *http.Request) {
				for i := 0; i < 45; i++ {
					select {
					case <-r.Context().Done():
						return
					case <-time.After(time.Millisecond):
					}
					if _, err := w.Write(data[i*len(data)/45 : (i+1)*len(data)/45]); err != nil {
						return
					}
					w.(http.Flusher).Flush()
				}
			})
			started := time.Now()
			if _, err := rt.Dispatch([]byte(fmt.Sprintf(`{"type":"%s"}`, action))); err != nil {
				t.Fatal(err)
			}
			snap := rt.Store().Updater().Snapshot()
			t.Logf("elapsed=%s status=%s size=%d sha256=%s", time.Since(started), snap.Status, snap.Progress.DownloadedBytes, snap.VerifiedSHA256)
			if snap.Status != updater.StatusReadyToInstall || host.installed == "" || host.installed != snap.DownloadedAPKPath || snap.Progress.DownloadedBytes != int64(len(data)) || snap.VerifiedSHA256 != fmt.Sprintf("%x", sha256.Sum256(data)) {
				t.Fatalf("failed transfer: %+v", snap)
			}
			if dispatchTimeout(action) <= 45*time.Second || dispatchTimeout("updater.check") != defaultDispatchTimeout {
				t.Fatal("only transfers need a longer deadline")
			}
		})
	}
}

func TestUpdateCancellation(t *testing.T) {
	for _, mode := range []string{"cancel", "stop"} {
		t.Run(mode, func(t *testing.T) {
			rt, host, dir := startUpdate(t, []byte("test"), func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte("t"))
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			})
			done := make(chan error, 1)
			go func() { _, err := rt.Dispatch([]byte(`{"type":"updater.download"}`)); done <- err }()
			deadline := time.Now().Add(3 * time.Second)
			for rt.Store().Updater().Snapshot().Progress.DownloadedBytes == 0 {
				if time.Now().After(deadline) {
					t.Fatal("did not receive first chunk")
				}
				time.Sleep(time.Millisecond)
			}
			if mode == "stop" {
				if err := rt.Stop(); err != nil {
					t.Fatal(err)
				}
			} else if _, err := rt.Dispatch([]byte(`{"type":"updater.cancel"}`)); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("download still active")
			}
			if host.installed != "" || rt.Store().Updater().Snapshot().Status != updater.StatusAvailable {
				t.Fatal("unexpected install or state after cancellation")
			}
			files, err := filepath.Glob(filepath.Join(updater.UpdatesDir(dir), "*.apk*"))
			if err != nil || len(files) != 0 {
				t.Fatalf("leftovers: %v %v", files, err)
			}
		})
	}
}

type offlineFullHost struct {
	*fakeHostBridge
	bundled   bool
	installed string
}

func (h *offlineFullHost) CallHost(raw []byte) ([]byte, error) {
	var req HostCallRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	switch req.Op {
	case "updater.appInfo":
		profile := "slim"
		if h.bundled {
			profile = "offline-full"
		}
		payload, _ := json.Marshal(map[string]any{
			"version_name":              "0.6.0",
			"version_code":              1000600,
			"primary_abi":               "arm64-v8a",
			"supported_abis":            []string{"arm64-v8a"},
			"can_install_packages":      true,
			"can_self_install":          true,
			"voice_native_libs_bundled": h.bundled,
			"build_profile":             profile,
		})
		return json.Marshal(HostCallResponse{OK: true, Data: payload})
	case "updater.canInstall":
		return json.Marshal(HostCallResponse{OK: true, Data: json.RawMessage(`{"can_install_packages":true}`)})
	case "updater.installApk":
		h.installed, _ = req.Args["path"].(string)
		return json.Marshal(HostCallResponse{OK: true})
	default:
		return h.fakeHostBridge.CallHost(raw)
	}
}

func TestUpdaterHostBridgePropagatesOfflineFullBuildVariant(t *testing.T) {
	slimData := bytes.Repeat([]byte("SLIM-"), 1024)
	fullData := bytes.Repeat([]byte("OFFLINE-FULL-"), 1024)

	mux := http.NewServeMux()
	mux.HandleFunc("/latest", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(
			w,
			`{"tag_name":"v0.6.1","assets":[{"name":"LingerX-0.6.1-android-arm64-offline-full.apk","size":%d,"browser_download_url":"http://%s/full.apk"},{"name":"LingerX-0.6.1-android-arm64.apk","size":%d,"browser_download_url":"http://%s/slim.apk"},{"name":"LingerX-0.6.1-android-arm64-voice-pack.apk","size":1024,"browser_download_url":"http://%s/vp.apk"},{"name":"SHA256SUMS.txt","size":256,"browser_download_url":"http://%s/sums"}]}`,
			len(fullData), r.Host, len(slimData), r.Host, r.Host, r.Host,
		)
	})
	mux.HandleFunc("/sums", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, "%x  LingerX-0.6.1-android-arm64-offline-full.apk\n%x  LingerX-0.6.1-android-arm64.apk\n", sha256.Sum256(fullData), sha256.Sum256(slimData))
	})
	mux.HandleFunc("/full.apk", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(fullData) })
	mux.HandleFunc("/slim.apk", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(slimData) })
	srv := httptest.NewServer(mux)
	defer srv.Close()

	t.Setenv(updater.EnvUpdateURL, srv.URL+"/latest")
	t.Setenv(updater.EnvAllowInsecureHTTP, "true")

	cfg, _ := json.Marshal(StartConfig{CacheDir: t.TempDir(), Platform: "android", AppVersion: "0.6.0"})
	host := &offlineFullHost{fakeHostBridge: newFakeHostBridge(), bundled: true}
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rt.Stop() }()

	if _, err := rt.Dispatch([]byte(`{"type":"updater.check"}`)); err != nil {
		t.Fatal(err)
	}
	snap := rt.Store().Updater().Snapshot()
	if snap.BuildProfile != updater.BuildProfileOfflineFull {
		t.Fatalf("expected BuildProfile=offline-full, got %+v", snap)
	}
	if snap.Release == nil || snap.Release.APKAsset == nil || snap.Release.APKAsset.Name != "LingerX-0.6.1-android-arm64-offline-full.apk" {
		t.Fatalf("expected offline-full APK selected, got %+v", snap.Release)
	}
	if snap.Release.VariantFallbackToSlim {
		t.Fatalf("unexpected VariantFallbackToSlim=true when offline-full APK exists: %+v", snap.Release)
	}

	if _, err := rt.Dispatch([]byte(`{"type":"updater.download"}`)); err != nil {
		t.Fatal(err)
	}
	after := rt.Store().Updater().Snapshot()
	if after.Status != updater.StatusReadyToInstall || after.VerifiedSHA256 != fmt.Sprintf("%x", sha256.Sum256(fullData)) {
		t.Fatalf("expected verified offline-full APK ready to install, got %+v", after)
	}
}
