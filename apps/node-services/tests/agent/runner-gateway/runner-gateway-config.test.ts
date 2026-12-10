import { describe, expect, it, vi } from "vitest";

import { createTeamHubAgentCliCredentialIssuer } from "../../../src/agent/runner-gateway/agent-cli-credential-issuer.js";
import {
  isLoopbackOrigin,
  parseLocalContextRuntimeConfiguration,
  parseRunnerGatewayConfiguration,
  resolveConnectionPublicOrigin,
} from "../../../src/agent/runner-gateway/runner-gateway-config.js";
import { serviceCredential } from "@linger/service-kit/node";

const seed = {
  LINGER_SECRET_SEED: "test-seed-0123456789abcdef0123456789",
};

describe("Runner Gateway credential config", () => {
  it("turns the Gateway on with its public URL and derives the shared HTTP origin", () => {
    expect(parseRunnerGatewayConfiguration(seed)).toBeUndefined();
    expect(
      parseRunnerGatewayConfiguration({
        AGENT_RUNNER_PUBLIC_GATEWAY_URL: "  ",
      }),
    ).toBeUndefined();
    expect(
      parseRunnerGatewayConfiguration({
        AGENT_RUNNER_PUBLIC_GATEWAY_URL:
          "ws://10.0.0.5:31046/v1/runner-gateway",
      }),
    ).toEqual({
      publicOrigin: "http://10.0.0.5:31046/",
    });
    expect(
      parseRunnerGatewayConfiguration({
        AGENT_RUNNER_PUBLIC_GATEWAY_URL:
          "wss://agent.example.test/v1/runner-gateway",
      })?.publicOrigin,
    ).toBe("https://agent.example.test/");
    expect(() =>
      parseRunnerGatewayConfiguration({
        AGENT_RUNNER_PUBLIC_GATEWAY_URL:
          "https://agent.example.test/v1/runner-gateway",
      }),
    ).toThrow("AGENT_RUNNER_PUBLIC_GATEWAY_URL must use ws or wss");
  });

  it("accepts plaintext HTTP for the Gateway, Local Context and Agent CLI", async () => {
    const environment = {
      ...seed,
      AGENT_RUNNER_PUBLIC_GATEWAY_URL:
        "ws://owner.example.test/v1/runner-gateway",
    };
    const configuration = parseRunnerGatewayConfiguration(environment)!;

    expect(
      parseLocalContextRuntimeConfiguration(configuration, environment),
    ).toMatchObject({ publicOrigin: "http://owner.example.test/" });

    const issuer = createTeamHubAgentCliCredentialIssuer({
      baseUrl: "https://teamhub.example",
      cliBaseUrl: "http://teamhub.internal",
      serviceToken: "service-secret",
      fetch: vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({}, { status: 500 }),
      ),
    });
    await expect(
      issuer.issue(
        { tenantId: "tenant-a", agentId: "agent-a" },
        { computerId: "computer-a", workspaceGrantId: "grant-a" },
      ),
    ).rejects.toThrow("TeamHub CLI credential preparation failed (500)");
  });

  it("derives a dedicated content signing key for Local Context transport", () => {
    const configuration = parseRunnerGatewayConfiguration({
      AGENT_RUNNER_PUBLIC_GATEWAY_URL:
        "wss://agent.example.test/v1/runner-gateway",
    })!;
    expect(() =>
      parseLocalContextRuntimeConfiguration(configuration, {}),
    ).toThrow("LINGER_SECRET_SEED must be set");
    expect(parseLocalContextRuntimeConfiguration(configuration, seed)).toEqual({
      publicOrigin: "https://agent.example.test/",
      contentSigningKey: serviceCredential("local-context-file-signing", seed),
    });
    expect(serviceCredential("local-context-file-signing", seed)).not.toBe(
      serviceCredential("runner-signing", seed),
    );
  });

  it("resolves per-connection Hub origins for Tailscale IPv4/IPv6, MagicDNS, tailscale serve, and LAN while protecting cloud deployments", () => {
    expect(isLoopbackOrigin("http://127.0.0.1:58802/")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:3000")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:58802/")).toBe(true);
    expect(isLoopbackOrigin("http://100.69.249.28:48220")).toBe(false);
    expect(isLoopbackOrigin("https://mac-mini.tail1234.ts.net")).toBe(false);

    const loopbackConfig = "http://127.0.0.1:58802/";

    // Same-machine local connection keeps the default loopback origin.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "127.0.0.1",
        hostHeader: "127.0.0.1:58802",
      }),
    ).toBeUndefined();

    // Tailscale IPv4 via Mesh Gateway + static-host.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "::ffff:127.0.0.1",
        hostHeader: "127.0.0.1:58802",
        forwardedHostHeader: "100.69.249.28:48220",
        forwardedProtoHeader: "http",
      }),
    ).toBe("http://100.69.249.28:48220");

    // Tailscale IPv6 via Mesh Gateway.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "::1",
        hostHeader: "127.0.0.1:58802",
        forwardedHostHeader: "[fd7a:115c:a1e0::1]:48220",
        forwardedProtoHeader: "http",
      }),
    ).toBe("http://[fd7a:115c:a1e0::1]:48220");

    // Tailscale MagicDNS over HTTPS via `tailscale serve` (including multi-hop X-Forwarded-Proto).
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "127.0.0.1",
        hostHeader: "127.0.0.1:58802",
        forwardedHostHeader: "mac-mini.tail1234.ts.net, 127.0.0.1:48220",
        forwardedProtoHeader: "https, http",
      }),
    ).toBe("https://mac-mini.tail1234.ts.net");

    // LAN IP via Mesh Gateway and Docker Compose private bridge proxy.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "172.18.0.3",
        hostHeader: "node-services:4319",
        forwardedHostHeader: "192.168.1.10:3000",
        forwardedProtoHeader: "http",
      }),
    ).toBe("http://192.168.1.10:3000");

    // Direct Tailscale peer ignores spoofed X-Forwarded-* headers and only uses Host with http.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "100.71.36.125",
        hostHeader: "100.69.249.28:48220",
        forwardedHostHeader: "evil.example.com",
        forwardedProtoHeader: "https",
      }),
    ).toBe("http://100.69.249.28:48220");

    // Cloud / explicit non-loopback deployment never accepts header-driven overrides.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: "https://linger.example.com/",
        remoteAddress: "127.0.0.1",
        hostHeader: "127.0.0.1:4319",
        forwardedHostHeader: "attacker.example.com",
        forwardedProtoHeader: "https",
      }),
    ).toBeUndefined();

    // Malformed host/proto headers are rejected fail-closed.
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "127.0.0.1",
        forwardedHostHeader: "user@100.69.249.28:48220",
        forwardedProtoHeader: "http",
      }),
    ).toBeUndefined();
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "127.0.0.1",
        forwardedHostHeader: "100.69.249.28:48220/evil",
        forwardedProtoHeader: "http",
      }),
    ).toBeUndefined();
    expect(
      resolveConnectionPublicOrigin({
        configuredPublicOrigin: loopbackConfig,
        remoteAddress: "127.0.0.1",
        forwardedHostHeader: "100.69.249.28:48220",
        forwardedProtoHeader: "javascript",
      }),
    ).toBeUndefined();
  });
});
