package daemon

import (
	"log/slog"
	"net/url"
	"path/filepath"
	"strings"

	av "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/atlasvideos"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/citationfavicons"
)

func resolveDefaultAtlasVideos(d *Daemon, explicit *av.Gateway, extraAllowedOrigins []string) *av.Gateway {
	if explicit != nil {
		return explicit
	}
	if d == nil || strings.TrimSpace(d.stateDirectory) == "" {
		return nil
	}
	allowed := make([]string, 0, len(extraAllowedOrigins)+1)
	if origin := strings.TrimSpace(d.gatewayOrigin); origin != "" {
		if parsed, err := url.Parse(origin); err == nil && parsed.Host != "" {
			allowed = append(allowed, origin)
		}
	}
	allowed = append(allowed, extraAllowedOrigins...)

	faviconProxy := citationfavicons.New(citationfavicons.Options{
		CacheDirectory: filepath.Join(d.stateDirectory, "favicons"),
	})

	gw, err := av.NewGateway(av.GatewayOptions{
		StateDirectory: d.stateDirectory,
		AllowedOrigins: allowed,
		FaviconHandler: faviconProxy,
	})
	if err != nil {
		faviconProxy.Close()
		slog.Warn("atlas_videos.init_failed", "error", err)
		return nil
	}
	return gw
}

// AtlasVideos exposes the Daemon's loopback Evolution Atlas release videos
// gateway, or nil when disabled.
func (d *Daemon) AtlasVideos() *av.Gateway {
	if d == nil {
		return nil
	}
	d.modeMu.Lock()
	gw := d.atlasVideos
	d.modeMu.Unlock()
	return gw
}

// AtlasVideosGatewayURL returns the active loopback base URL of the Atlas
// Videos gateway, or empty if not started.
func (d *Daemon) AtlasVideosGatewayURL() string {
	gw := d.AtlasVideos()
	if gw == nil {
		return ""
	}
	return gw.BaseURL()
}

// SetAtlasVideosAirGapped toggles runtime Air-Gapped enforcement on the Atlas
// Videos gateway. Uncached downloads are refused with zero egress while
// already-cached videos remain playable offline.
func (d *Daemon) SetAtlasVideosAirGapped(enabled bool) {
	if d == nil {
		return
	}
	d.modeMu.Lock()
	d.atlasVideosAirGapped = enabled
	gw := d.atlasVideos
	d.modeMu.Unlock()
	if gw == nil {
		return
	}
	gw.SetAirGapped(enabled)
}
