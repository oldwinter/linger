import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { MattermostAdapter } from "./adapter.js";
import {
  MATTERMOST_CAPABILITIES,
  MATTERMOST_MAX_TEXT_CHARS,
  MattermostAmbiguousDeliveryError,
  MattermostApiError,
  splitMattermostMarkdown,
  extractMattermostPairingCode,
} from "./protocol.js";
import { testMattermostConnection } from "./rest.js";

export { MattermostAdapter, type MattermostAdapterOptions } from "./adapter.js";
export {
  MattermostWebSocketClient,
  type MattermostWebSocketClientOptions,
  type MattermostWebSocketFactory,
} from "./ws-client.js";
export {
  assertSafeSelfHostedUrl,
  assertSafeSelfHostedWsUrl,
  SelfHostedUrlError,
} from "../selfhosted-url.js";
export {
  MATTERMOST_CAPABILITIES,
  MATTERMOST_MAX_TEXT_CHARS,
  MattermostAmbiguousDeliveryError,
  MattermostApiError,
  extractMattermostPairingCode,
  splitMattermostMarkdown,
} from "./protocol.js";
export {
  mattermostCreatePost,
  mattermostGetDirectChannel,
  mattermostRequest,
  mattermostUploadFile,
  mattermostWhoAmI,
  testMattermostConnection,
} from "./rest.js";

export const mattermostChannelPlugin: ChannelProviderPlugin = {
  provider: "mattermost",
  airgapTargetHost: "mattermost",
  createAdapter(binding, deps) {
    const serverUrl =
      typeof binding.credentials.server_url === "string"
        ? binding.credentials.server_url.trim()
        : "";
    const accessToken =
      typeof binding.credentials.access_token === "string"
        ? binding.credentials.access_token.trim()
        : "";
    if (!serverUrl || !accessToken) {
      deps.logger.log(
        "warn",
        "channels.mattermost_invalid_stored_credentials",
        { binding_id: binding.id },
      );
      return undefined;
    }
    const pending = parsePendingCardState(binding.pending_card);
    const remoteUserId =
      typeof binding.config.remote_user_id === "string"
        ? binding.config.remote_user_id.trim()
        : undefined;
    const botId =
      typeof binding.config.bot_id === "string"
        ? binding.config.bot_id.trim()
        : undefined;
    return new MattermostAdapter({
      bindingId: binding.id,
      serverUrl,
      accessToken,
      allowPrivateNetwork: binding.config.allow_private_network === true,
      ...(remoteUserId ? { remoteUserId } : {}),
      ...(botId ? { botId } : {}),
      initialState: binding.adapter_state,
      ...(pending ? { initialPendingCard: pending } : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  testConnection(credentials, config, deps) {
    return testMattermostConnection(credentials, config, deps);
  },
};

void MATTERMOST_CAPABILITIES;
void MATTERMOST_MAX_TEXT_CHARS;
void MattermostAmbiguousDeliveryError;
void MattermostApiError;
void splitMattermostMarkdown;
void extractMattermostPairingCode;
