import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { MatrixAdapter } from "./adapter.js";
import { testMatrixConnection } from "./rest.js";

export { MatrixAdapter, type MatrixAdapterOptions } from "./adapter.js";
export {
  assertSafeSelfHostedUrl,
  assertSafeSelfHostedWsUrl,
  SelfHostedUrlError,
} from "../selfhosted-url.js";
export {
  extractMatrixPairingCode,
  isMatrixDirectRoom,
  safeMatrixFormattedBody,
  splitMatrixMarkdown,
  MATRIX_CAPABILITIES,
  MATRIX_MAX_TEXT_CHARS,
  MatrixAmbiguousDeliveryError,
  MatrixApiError,
  type MatrixRoomEvent,
  type MatrixSyncResponse,
} from "./protocol.js";
export {
  matrixRequest,
  matrixSendEvent,
  matrixSync,
  matrixUploadMedia,
  matrixWhoAmI,
  testMatrixConnection,
} from "./rest.js";

export const matrixChannelPlugin: ChannelProviderPlugin = {
  provider: "matrix",
  airgapTargetHost: "matrix",
  createAdapter(binding, deps) {
    const homeserverUrl =
      typeof binding.credentials.homeserver_url === "string"
        ? binding.credentials.homeserver_url.trim()
        : "";
    const accessToken =
      typeof binding.credentials.access_token === "string"
        ? binding.credentials.access_token.trim()
        : "";
    if (!homeserverUrl || !accessToken) {
      deps.logger.log("warn", "channels.matrix_invalid_stored_credentials", {
        binding_id: binding.id,
      });
      return undefined;
    }
    const allowPrivateNetwork = binding.config.allow_private_network === true;
    const remoteUserId =
      typeof binding.config.remote_user_id === "string"
        ? binding.config.remote_user_id.trim()
        : undefined;
    const pending = parsePendingCardState(binding.pending_card);
    return new MatrixAdapter({
      bindingId: binding.id,
      homeserverUrl,
      accessToken,
      allowPrivateNetwork,
      ...(remoteUserId ? { remoteUserId } : {}),
      initialState: binding.adapter_state,
      ...(pending ? { initialPendingCard: pending } : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  testConnection(credentials, config, deps) {
    return testMatrixConnection(credentials, config, deps);
  },
};
