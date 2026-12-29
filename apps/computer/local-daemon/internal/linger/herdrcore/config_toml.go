package herdrcore

import (
	"errors"
	"io"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

const maxConfigTOMLBytes = 64 << 10

// ErrConfigTOMLTooLarge indicates herdr-core config.toml exceeds the 64 KiB cap.
var ErrConfigTOMLTooLarge = errors.New("herdr-core config.toml exceeds 64 KiB limit")

// ConfigTOML holds the subset of herdr-core config.toml fields relevant to
// read-only socket and session discovery.
type ConfigTOML struct {
	Session    string
	Socket     string
	StateDir   string
	RuntimeDir string
}

type rawConfigTOML struct {
	Session    string `toml:"session"`
	Socket     string `toml:"socket"`
	SocketPath string `toml:"socket_path"`
	StateDir   string `toml:"state_dir"`
	RuntimeDir string `toml:"runtime_dir"`
	Server     struct {
		Session    string `toml:"session"`
		Socket     string `toml:"socket"`
		SocketPath string `toml:"socket_path"`
		StateDir   string `toml:"state_dir"`
		RuntimeDir string `toml:"runtime_dir"`
	} `toml:"server"`
	Client struct {
		Session    string `toml:"session"`
		Socket     string `toml:"socket"`
		SocketPath string `toml:"socket_path"`
		StateDir   string `toml:"state_dir"`
		RuntimeDir string `toml:"runtime_dir"`
	} `toml:"client"`
}

// ConfigPath returns the read-only herdr-core config.toml path for environment
// without writing or creating any file.
func ConfigPath(goos string, environment map[string]string) string {
	if override := strings.TrimSpace(lookupEnv(goos, environment, "HC_CONFIG")); isSafeStateAbsForOS(goos, override) {
		return override
	}
	if xdg := strings.TrimSpace(lookupEnv(goos, environment, "XDG_CONFIG_HOME")); isSafeStateAbsForOS(goos, xdg) {
		return joinStatePathForOS(goos, xdg, "herdr-core", "config.toml")
	}
	if goos == "windows" {
		if appData := strings.TrimSpace(lookupEnv(goos, environment, "APPDATA")); isSafeStateAbsForOS(goos, appData) {
			return joinStatePathForOS(goos, appData, "herdr-core", "config.toml")
		}
		if home := strings.TrimSpace(lookupEnv(goos, environment, "USERPROFILE")); isSafeStateAbsForOS(goos, home) {
			return joinStatePathForOS(goos, home, ".config", "herdr-core", "config.toml")
		}
		if home := strings.TrimSpace(lookupEnv(goos, environment, "HOME")); isSafeStateAbsForOS(goos, home) {
			return joinStatePathForOS(goos, home, ".config", "herdr-core", "config.toml")
		}
		return ""
	}
	if home := strings.TrimSpace(lookupEnv(goos, environment, "HOME")); isSafeStateAbsForOS(goos, home) {
		return joinStatePathForOS(goos, home, ".config", "herdr-core", "config.toml")
	}
	return ""
}

// ParseConfigTOML parses herdr-core config.toml bytes into normalized discovery
// fields. Oversized (>64 KiB) or malformed TOML is rejected so Go and Desktop
// always select identical fallback sessions.
func ParseConfigTOML(data []byte) (ConfigTOML, error) {
	if len(data) > maxConfigTOMLBytes {
		return ConfigTOML{}, ErrConfigTOMLTooLarge
	}
	var raw rawConfigTOML
	if err := toml.Unmarshal(data, &raw); err != nil {
		return ConfigTOML{}, err
	}
	return ConfigTOML{
		Session:    firstTrimmedNonEmpty(raw.Client.Session, raw.Server.Session, raw.Session),
		Socket:     firstTrimmedNonEmpty(raw.Client.Socket, raw.Client.SocketPath, raw.Server.Socket, raw.Server.SocketPath, raw.Socket, raw.SocketPath),
		StateDir:   firstTrimmedNonEmpty(raw.Client.StateDir, raw.Server.StateDir, raw.StateDir),
		RuntimeDir: firstTrimmedNonEmpty(raw.Client.RuntimeDir, raw.Server.RuntimeDir, raw.RuntimeDir),
	}, nil
}

// ReadConfigTOML reads and parses the user's herdr-core config.toml if present.
// It opens the file descriptor first and fstats the open FD to avoid TOCTOU
// symlink/FIFO races, and rejects files larger than 64 KiB.
func ReadConfigTOML(goos string, environment map[string]string) ConfigTOML {
	path := ConfigPath(goos, environment)
	if path == "" {
		return ConfigTOML{}
	}
	f, err := openConfigFileNonBlocking(path)
	if err != nil {
		return ConfigTOML{}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxConfigTOMLBytes {
		return ConfigTOML{}
	}
	data, err := io.ReadAll(io.LimitReader(f, maxConfigTOMLBytes+1))
	if err != nil || len(data) > maxConfigTOMLBytes {
		return ConfigTOML{}
	}
	parsed, err := ParseConfigTOML(data)
	if err != nil {
		return ConfigTOML{}
	}
	home := strings.TrimSpace(lookupEnv(goos, environment, "HOME"))
	if home == "" && goos == "windows" {
		home = strings.TrimSpace(lookupEnv(goos, environment, "USERPROFILE"))
	}
	parsed.Socket = expandLeadingHome(goos, parsed.Socket, home)
	parsed.StateDir = expandLeadingHome(goos, parsed.StateDir, home)
	parsed.RuntimeDir = expandLeadingHome(goos, parsed.RuntimeDir, home)
	return parsed
}

func expandLeadingHome(goos, candidate, home string) string {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" || home == "" {
		return candidate
	}
	if candidate == "~" {
		return home
	}
	if strings.HasPrefix(candidate, "~/") || (goos == "windows" && strings.HasPrefix(candidate, `~\`)) {
		return joinStatePathForOS(goos, home, candidate[2:])
	}
	return candidate
}

func firstTrimmedNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
