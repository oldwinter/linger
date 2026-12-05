// Package androide2e provides an end-to-end Android verification harness for
// LingerX Mobile. It drives real Android emulators and physical devices over
// adb (install, manifest/permission checks, cold-launch smoke, camera
// permission transitions, TLS 1.3 SPKI-pinned deep-link pairing over adb
// reverse, 5-tab navigation via MyGo's AccessibilityNodeProvider + UIAutomator,
// screenshot pixel validation, and logcat crash analysis), with optional
// support for mygo/plugins/automation on debuggable builds.
package androide2e

import "time"

const (
	// PackageID is the Android applicationId declared in mobile/mygo.json.
	PackageID = "dev.oldwinter.lingerx.mobile"
	// ActivityName is the exported MyGo Android host Activity class.
	ActivityName = "dev.mygo.MyGoActivity"
	// ComponentName is the fully qualified adb component target.
	ComponentName = PackageID + "/" + ActivityName
	// GatewayHostName is the display name shown during local E2E pairing.
	GatewayHostName = "Android E2E Gateway"
	// SeededRoomID is the primary FakeServer room verified by room_chat_e2e.
	SeededRoomID = "room_general"
	// SeededRoomName is the display name of SeededRoomID.
	SeededRoomName = "Product Launch"
	// SecondarySeededRoomName is a non-working seeded room used to assert Running First ordering.
	SecondarySeededRoomName = "Release Ops"
	// SeededRoomHistorySnippet is a known historical message seeded in SeededRoomID.
	SeededRoomHistorySnippet = "Let us verify the build pipeline."
	// RoomChatPingPrefix is the default prefix for the live message sent during room_chat_e2e.
	RoomChatPingPrefix = "android-e2e-ping"
)

// RequiredPermissions lists the Android permissions declared in mobile/mygo.json
// that must be present in the packaged APK manifest.
var RequiredPermissions = []string{
	"android.permission.INTERNET",
	"android.permission.ACCESS_NETWORK_STATE",
	"android.permission.CHANGE_WIFI_MULTICAST_STATE",
	"android.permission.CAMERA",
	"android.permission.RECORD_AUDIO",
	"android.permission.MODIFY_AUDIO_SETTINGS",
	"android.permission.USE_BIOMETRIC",
	"android.permission.REQUEST_INSTALL_PACKAGES",
}

// RequiredURLSchemes lists the custom URL schemes declared in mobile/mygo.json.
var RequiredURLSchemes = []string{
	"lingerx",
	"linger",
}

// Config configures one Android E2E verification run.
type Config struct {
	ADBPath           string
	Serial            string
	APKPath           string
	ArtifactsDir      string
	PackageID         string
	Activity          string
	StepTimeout       time.Duration
	SkipInstall       bool
	SkipCamera        bool
	SkipPairing       bool
	SkipTabs          bool
	SkipRoomChat      bool
	KeepAppData       bool
	DisableAnimations bool
	AutomationSocket  string
	DryRun            bool
}

// WithDefaults fills unset fields with deterministic defaults.
func (c Config) WithDefaults() Config {
	if c.ADBPath == "" {
		c.ADBPath = "adb"
	}
	if c.PackageID == "" {
		c.PackageID = PackageID
	}
	if c.Activity == "" {
		c.Activity = ActivityName
	}
	if c.ArtifactsDir == "" {
		c.ArtifactsDir = ".artifacts/android-e2e"
	}
	if c.StepTimeout <= 0 {
		c.StepTimeout = 30 * time.Second
	}
	return c
}

// Component returns "<package>/<activity>" for adb am commands.
func (c Config) Component() string {
	return c.PackageID + "/" + c.Activity
}

// StepResult captures the outcome of one named E2E verification phase.
type StepResult struct {
	Name       string            `json:"name"`
	Status     string            `json:"status"` // passed, failed, skipped
	DurationMs int64             `json:"duration_ms"`
	Detail     string            `json:"detail,omitempty"`
	Error      string            `json:"error,omitempty"`
	Artifacts  []string          `json:"artifacts,omitempty"`
	Metrics    map[string]string `json:"metrics,omitempty"`
}

// DeviceInfo summarizes the attached Android target.
type DeviceInfo struct {
	Serial     string `json:"serial"`
	Model      string `json:"model,omitempty"`
	ABI        string `json:"abi,omitempty"`
	APILevel   string `json:"api_level,omitempty"`
	ScreenSize string `json:"screen_size,omitempty"`
}

// Report is the machine-readable report written to <artifacts-dir>/report.json.
type Report struct {
	StartedAt     time.Time    `json:"started_at"`
	FinishedAt    time.Time    `json:"finished_at"`
	DurationMs    int64        `json:"duration_ms"`
	Passed        bool         `json:"passed"`
	PackageID     string       `json:"package_id"`
	APKPath       string       `json:"apk_path,omitempty"`
	Device        DeviceInfo   `json:"device"`
	Steps         []StepResult `json:"steps"`
	FatalFindings []string     `json:"fatal_findings,omitempty"`
	Warnings      []string     `json:"warnings,omitempty"`
}
