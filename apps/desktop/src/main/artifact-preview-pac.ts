export interface ArtifactPreviewProxyPorts {
  readonly http: number;
  readonly https: number;
  readonly ws: number;
  readonly wss: number;
}

export interface ArtifactPreviewElectronProxyConfig {
  readonly mode: "pac_script";
  readonly pacScript: string;
}

function normalizePreviewOriginForPac(
  previewOrigin: string | undefined,
): string {
  if (!previewOrigin) return "";
  try {
    const parsed = new URL(previewOrigin);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return "";
    }
    return parsed.origin.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Generates an inline PAC script for an isolated Electron preview session that
 * dispatches every outbound request to its scheme-specific loopback listener:
 * `http://` -> `ports.http`, `https://` -> `ports.https`, `ws://` -> `ports.ws`,
 * `wss://` -> `ports.wss`.
 */
export function buildArtifactPreviewPacScript(
  ports: ArtifactPreviewProxyPorts,
  previewOrigin?: string,
): string {
  const normalizedPreview = normalizePreviewOriginForPac(previewOrigin);
  return [
    "function FindProxyForURL(url, host) {",
    "  try {",
    '    var lower = String(url || "").toLowerCase();',
    ...(normalizedPreview
      ? [
          `    var preview = ${JSON.stringify(normalizedPreview)};`,
          '    if (lower === preview || lower.indexOf(preview + "/") === 0 || lower.indexOf(preview + "?") === 0 || lower.indexOf(preview + "#") === 0) {',
          '      return "DIRECT";',
          "    }",
        ]
      : []),
    `    if (lower.indexOf("wss://") === 0) return "PROXY 127.0.0.1:${ports.wss}";`,
    `    if (lower.indexOf("ws://") === 0) return "PROXY 127.0.0.1:${ports.ws}";`,
    `    if (lower.indexOf("https://") === 0) return "PROXY 127.0.0.1:${ports.https}";`,
    `    if (lower.indexOf("http://") === 0) return "PROXY 127.0.0.1:${ports.http}";`,
    `    return "PROXY 127.0.0.1:${ports.https}";`,
    "  } catch (e) {",
    `    return "PROXY 127.0.0.1:${ports.https}";`,
    "  }",
    "}",
  ].join("\n");
}

/**
 * Builds the Electron `session.setProxy()` configuration carrying the inline
 * scheme-routing PAC script as a self-contained `data:` URL.
 */
export function buildArtifactPreviewElectronProxyConfig(
  ports: ArtifactPreviewProxyPorts,
  previewOrigin?: string,
): ArtifactPreviewElectronProxyConfig {
  const script = buildArtifactPreviewPacScript(ports, previewOrigin);
  return {
    mode: "pac_script",
    pacScript: `data:application/x-ns-proxy-autoconfig;charset=utf-8,${encodeURIComponent(script)}`,
  };
}
