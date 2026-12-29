import type { JsonLogger } from "@linger/service-kit/node";

import type {
  ChannelAdapter,
  ChannelPairingProvider,
  ChannelProvider,
} from "../adapter.js";
import type { InternalIMChannelBinding } from "../teamhub-client.js";

export interface ChannelProviderDeps {
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface ChannelConnectivityTestResult {
  readonly ok: boolean;
  readonly botId?: string;
  readonly botUsername?: string;
  readonly displayLabel?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

/**
 * Pluggable IM channel provider contract for Node Services.
 * Wave 1A registers WeChat and Telegram; Wave 1B (Discord, Feishu) and
 * Wave 2 (Slack, DingTalk, Matrix, Mattermost) register additional plugins here.
 */
export interface ChannelProviderPlugin {
  readonly provider: ChannelProvider;
  readonly airgapTargetHost: string;
  readonly createAdapter: (
    binding: InternalIMChannelBinding,
    deps: ChannelProviderDeps,
  ) => ChannelAdapter | undefined;
  readonly createPairingProvider?: (
    deps: ChannelProviderDeps,
  ) => ChannelPairingProvider;
  readonly testConnection?: (
    credentials: Record<string, unknown>,
    config: Record<string, unknown> | undefined,
    deps: ChannelProviderDeps,
  ) => Promise<ChannelConnectivityTestResult>;
}
