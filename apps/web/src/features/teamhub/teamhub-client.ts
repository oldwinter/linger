import type { TeamHubAgentClient } from "./teamhub-agent-client";
import { createTeamHubApi, type TeamHubApi } from "./teamhub-api";
import {
  reportTeamHubAuthenticationRequired,
  type TeamHubAuthenticationReason,
} from "./teamhub-authentication";
import { resolveTeamHubBaseUrl } from "./teamhub-base-url";
import type { TeamHubDocumentTransferClient } from "./teamhub-document-transfer-client";
import type { TeamHubExternalSourceClient } from "./teamhub-external-source-client";
import type { TeamHubPersonalProfileClient } from "./teamhub-personal-profile-client";
import type { TeamHubPersonalWikiClient } from "./teamhub-personal-wiki-client";
import type { TeamHubRoomHistory } from "./teamhub-room-history";
import type { TeamHubRunStatusClient } from "./teamhub-run-status-client";

export { TeamHubError, TeamHubTransportError } from "./teamhub-error";

export interface TeamHubClient
  extends
    TeamHubExternalSourceClient,
    TeamHubPersonalProfileClient,
    TeamHubAgentClient,
    TeamHubDocumentTransferClient,
    TeamHubPersonalWikiClient,
    TeamHubRunStatusClient {
  /** The typed TeamHub API for features that call a contract path directly. */
  api: TeamHubApi;
  roomHistory: TeamHubRoomHistory;
}

export interface HttpTeamHubClientOptions {
  baseUrl?: string;
  fetchRequest?: typeof fetch;
  onAuthenticationRequired?: (reason: TeamHubAuthenticationReason) => void;
  xhrFactory?: () => XMLHttpRequest;
}

export function createHttpTeamHubClient(
  options: HttpTeamHubClientOptions = {},
): TeamHubClient {
  const fetchRequest = options.fetchRequest ?? fetch;
  const onAuthenticationRequired =
    options.onAuthenticationRequired ?? reportTeamHubAuthenticationRequired;
  const baseUrl = resolveTeamHubBaseUrl(options.baseUrl);
  const api = createTeamHubApi({
    baseUrl,
    fetchRequest,
    onAuthenticationRequired,
  });
  const externalSources = createLazyClient(
    externalSourceClientMethods,
    async () => {
      const { createHttpTeamHubExternalSourceClient } =
        await import("./teamhub-external-source-client");
      return createHttpTeamHubExternalSourceClient(api);
    },
  );
  const personalProfile = createLazyClient(
    personalProfileClientMethods,
    async () => {
      const { createHttpTeamHubPersonalProfileClient } =
        await import("./teamhub-personal-profile-client");
      return createHttpTeamHubPersonalProfileClient(api);
    },
  );
  const personalWiki = createLazyClient(personalWikiClientMethods, async () => {
    const { createTeamHubPersonalWikiClient } =
      await import("./teamhub-personal-wiki-client");
    return createTeamHubPersonalWikiClient(api);
  });
  const roomHistory = createLazyClient(roomHistoryMethods, async () => {
    const { createTeamHubRoomHistory } = await import("./teamhub-room-history");
    return createTeamHubRoomHistory(api);
  });
  const agentClient = createLazyClient(agentClientMethods, async () => {
    const { createTeamHubAgentClient } = await import("./teamhub-agent-client");
    return createTeamHubAgentClient(api);
  });
  const documentTransfer = createLazyClient(
    documentTransferClientMethods,
    async () => {
      const { createTeamHubDocumentTransferClient } =
        await import("./teamhub-document-transfer-client");
      return createTeamHubDocumentTransferClient({
        api,
        baseUrl,
        fetchRequest,
        onAuthenticationRequired,
        xhrFactory: options.xhrFactory,
      });
    },
  );
  let runStatusClientPromise: Promise<TeamHubRunStatusClient> | undefined;
  const loadRunStatusClient = () =>
    (runStatusClientPromise ??= import("./teamhub-run-status-client")
      .then(({ createTeamHubRunStatusClient }) =>
        createTeamHubRunStatusClient(api),
      )
      .catch((error: unknown) => {
        runStatusClientPromise = undefined;
        throw error;
      }));
  const runStatuses: TeamHubRunStatusClient = {
    listRoomRunStatuses: (roomId, requestOptions) =>
      loadRunStatusClient().then((resolved) =>
        resolved.listRoomRunStatuses(roomId, requestOptions),
      ),
    listRoomRuntimePresentationRuns: (
      roomId,
      messageIds,
      runId,
      requestOptions,
    ) =>
      loadRunStatusClient().then((resolved) =>
        resolved.listRoomRuntimePresentationRuns(
          roomId,
          messageIds,
          runId,
          requestOptions,
        ),
      ),
    workItems: {
      listActivities: (taskId, page, requestOptions) =>
        loadRunStatusClient().then((resolved) =>
          resolved.workItems.listActivities(taskId, page, requestOptions),
        ),
    },
  };

  return {
    api,
    roomHistory,
    ...externalSources,
    ...personalProfile,
    ...personalWiki,
    ...agentClient,
    ...runStatuses,
    ...documentTransfer,
  };
}

const externalSourceClientMethods = [
  "completeExternalConnectionAuthorization",
  "createExternalConnection",
  "createExternalConnectionReauthorization",
  "createExternalConnectionStatusCheck",
  "disconnectExternalConnection",
  "getExternalConnection",
  "listExternalConnections",
  "listExternalConnectionAgentAccess",
  "listExternalApps",
  "saveExternalProviderKey",
  "listDiscordChannels",
  "listGoogleCalendars",
  "listGitHubRepositories",
  "listNotionResources",
  "listSlackConversations",
  "setExternalConnectionAgentAccess",
  "setExternalConnectionAutoReminders",
  "setExternalConnectionDefaultWritePolicy",
] as const satisfies ReadonlyArray<keyof TeamHubExternalSourceClient>;

const personalProfileClientMethods = [
  "getPersonalProfile",
  "replacePersonalProfile",
  "listPersonalProfileGenerations",
  "createPersonalProfileGeneration",
] as const satisfies ReadonlyArray<keyof TeamHubPersonalProfileClient>;

const personalWikiClientMethods = [
  "getPersonalKnowledgeGraphVisualization",
] as const satisfies ReadonlyArray<
  keyof Pick<TeamHubClient, "getPersonalKnowledgeGraphVisualization">
>;

const roomHistoryMethods = [
  "list",
  "create",
  "link",
  "revoke",
  "read",
  "image",
] as const satisfies ReadonlyArray<keyof TeamHubRoomHistory>;

const agentClientMethods = [
  "listTenantLocalComputers",
  "listSystemModelRoutes",
  "putSystemModelRoute",
  "applySystemModelRoutePreset",
] as const satisfies ReadonlyArray<keyof TeamHubAgentClient>;

const documentTransferClientMethods = [
  "uploadPersonalWikiDocument",
  "uploadDocumentVersion",
  "downloadLatestDocument",
  "downloadDocumentVersion",
  "downloadDocumentVersionRange",
  "getDocumentVersionContentLocation",
  "uploadRoomDocumentAssetContent",
  "uploadMessageAttachment",
] as const satisfies ReadonlyArray<keyof TeamHubDocumentTransferClient>;

function createLazyClient<Client extends object>(
  methods: ReadonlyArray<keyof Client>,
  create: () => Promise<Client>,
): Client {
  let client: Promise<Client> | undefined;
  const load = () =>
    (client ??= create().catch((error: unknown) => {
      client = undefined;
      throw error;
    }));

  return Object.fromEntries(
    methods.map((method) => [
      method,
      (...args: never[]) =>
        load().then((resolved) =>
          (resolved[method] as (...values: never[]) => unknown)(...args),
        ),
    ]),
  ) as Client;
}

export function createTeamHubIdempotencyKey() {
  const random =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}:${Math.random().toString(36).slice(2)}`;

  return `web:${random}`;
}
