import { ArrowUpRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AppLogo, AppLogoTile } from "@/features/apps/app-logo";
import {
  ProviderKeyLink,
  useProviderKeyForm,
} from "@/features/apps/provider-key-form";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "@/features/local-computer/local-computer-queries";
import { useAutoDownloadSource } from "@/features/local-models/use-auto-download-source";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  describeVoiceMediaError,
  discoverVoiceMicrophones,
  listVoiceMicrophones,
  type VoiceMicrophoneDevice,
} from "@/features/rooms/voice-control/microphone-devices";
import { useVoiceMediaPolicy } from "@/features/rooms/voice-control/use-voice-media-policy";
import { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import {
  deviceStorageKey,
  cloudLiveSelection,
  cloudLiveStorageKey,
  readCloudLiveProvider,
  readDeviceBinding,
  removeStorage,
  writeStorage,
} from "@/features/rooms/voice-control/voice-control-storage";
import { voiceKeyMessages } from "@/features/rooms/voice-control/voice-key.messages";
import { accountSettingsMessages } from "@/features/settings/account-settings.messages";
import { ProviderKeySettingRow } from "@/features/settings/api-keys-settings";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceProvider,
  TeamHubVoiceProviderKeyStatus,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";

import { VoiceLocalModelsSection } from "./voice-local-models-section";
import {
  describeVoiceProviderSaveError,
  VOICE_PROVIDER_DETAILS,
} from "./voice-provider-keys";
import { voiceProviderLogo } from "./voice-provider-logos";
import { VoiceTtsSection } from "./voice-tts-section";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  configureLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  enqueueVoiceSettingsMutation,
  isRemoteAudio,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  localTtsQueryKey,
  putVoiceSettings,
  refreshVoiceMediaPolicy,
  resolveSpeechComputer,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import { configureLocalComputerTts } from "./voice-tts-queries";
import { speechLanguageOptions } from "./voice-speech-copy";
import { type VoiceSource, VoiceSourceSwitch } from "./voice-settings-layout";

const SYSTEM_DEFAULT_DEVICE_VALUE = "__system_default__";

const VoiceVocabularyAndLanguagesSection = lazy(() =>
  import("./vocabulary-languages-lingerx/voice-vocabulary-languages-section").then(
    (module) => ({
      default: module.VoiceVocabularyAndLanguagesSection,
    }),
  ),
);

const ENV_CODE_TAGS = {
  code: (text: string) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
      {text}
    </code>
  ),
};

/**
 * The source voice uses now: the saved choice, or for `auto` the provider
 * TeamHub dispatches to (preferring Local on cold start when an online
 * Computer is ready for local speech). Deployments without local speech only
 * offer cloud.
 */
function resolveVoiceSource(
  localSpeech: boolean,
  settings: TeamHubVoiceSettings,
  policy: TeamHubVoiceMediaPolicy | undefined,
): VoiceSource {
  if (!localSpeech) return "cloud";
  if (settings.speech_provider === "local") return "local";
  if (settings.speech_provider === "cloud") return "cloud";
  if (policy?.active_speech_provider === "local") return "local";
  if (policy?.active_speech_provider === "cloud" || policy?.live_supported) {
    return "cloud";
  }
  return policy?.local_speech_available ? "local" : "cloud";
}

/**
 * Top-level Settings → Voice page (`/t/:tenantId/settings/voice`). One choice,
 * Cloud or Local, decides how every voice feature runs, and the page shows
 * only that source's setup: provider keys for Cloud; speech models, voice and
 * playback for Local. Language and microphone input sit together under the
 * active source.
 */
interface VoiceInventoryEntry {
  readonly available?: boolean;
  readonly computer?: {
    readonly computer_id: string;
    readonly status: string;
  };
  readonly remote?: boolean;
  readonly viewer_is_owner?: boolean;
}

interface InventorySnapshot {
  readonly data: VoiceInventoryEntry;
  readonly dataUpdatedAt: number;
  readonly isInvalidated: boolean;
}

function snapshotInventoryState(
  state:
    | {
        readonly data: unknown;
        readonly dataUpdatedAt: number;
        readonly isInvalidated: boolean;
      }
    | undefined,
): InventorySnapshot | undefined {
  if (typeof state?.data !== "object" || state.data === null) return undefined;
  return {
    data: state.data,
    dataUpdatedAt: state.dataUpdatedAt,
    isInvalidated: state.isInvalidated,
  };
}

function recordInventoryState(
  current: InventorySnapshot | undefined,
  state: {
    readonly data: unknown;
    readonly dataUpdatedAt: number;
    readonly isInvalidated: boolean;
  },
  isLiveQuery: boolean,
): InventorySnapshot | undefined {
  const next = snapshotInventoryState(state);
  if (!next) return current;
  if (!isLiveQuery && current && next.dataUpdatedAt < current.dataUpdatedAt) {
    return current;
  }
  return next;
}

export function VoiceSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const providerParam = searchParams.get("provider");
  const requestedProvider =
    providerParam === "xai" ||
    providerParam === "openai" ||
    providerParam === "soniox"
      ? providerParam
      : undefined;
  const [handledDeepLinkProvider, setHandledDeepLinkProvider] = useState<
    TeamHubVoiceProvider | undefined
  >(undefined);
  const deepLinkOpenProvider =
    requestedProvider && requestedProvider !== handledDeepLinkProvider
      ? requestedProvider
      : undefined;
  function dismissDeepLink(provider: TeamHubVoiceProvider) {
    if (requestedProvider === provider) {
      setHandledDeepLinkProvider(provider);
    }
  }

  const desktop = useDesktopComputer();

  const policy = useVoiceMediaPolicy(tenantId, true);
  const localSpeech = policy?.local_speech_enabled === true;
  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings: TeamHubVoiceSettings =
    settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: localSpeech,
  });
  const computers = useMemo(
    () => computersQuery.data?.items ?? [],
    [computersQuery.data?.items],
  );

  const resolvedComputer = useMemo(
    () =>
      resolveSpeechComputer({
        computers,
        configuredComputerId: settings.local_computer_id,
        desktopComputerId: desktop?.status?.computerId,
      }),
    [computers, desktop?.status?.computerId, settings.local_computer_id],
  );

  const computerId = resolvedComputer?.computer_id;
  const computerOnline = resolvedComputer?.status === "online";
  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: localSpeech && Boolean(computerId),
  });

  const savedSource = resolveVoiceSource(localSpeech, settings, policy);
  const settingsLoaded = settingsQuery.data !== undefined;
  const initialLoading = policy === undefined || settingsQuery.isPending;
  // The tabs only change which source's setup is shown; the source in use
  // changes through an explicit action (a local model, or Switch to Cloud).
  // A key deep link opens on Cloud even while Local is in use.
  const [viewedSource, setViewedSource] = useState<VoiceSource | null>(null);
  const visiblePanel: VoiceSource =
    viewedSource ?? (requestedProvider && localSpeech ? "cloud" : savedSource);
  const cloudKeyConfigured =
    (policy?.openai_key?.source ?? "none") !== "none" ||
    (policy?.xai_key?.source ?? "none") !== "none" ||
    (policy?.soniox_key?.source ?? "none") !== "none";

  useAutoDownloadSource({
    computerId: computerId ?? "",
    enabled: Boolean(
      localSpeech &&
      visiblePanel === "local" &&
      computerId &&
      computerOnline &&
      speechQuery.data?.viewer_is_owner &&
      !speechQuery.data.remote,
    ),
    tenantId,
  });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [saveErrorByTenant, setSaveErrorByTenant] = useState<
    Readonly<Record<string, string | null>>
  >({});
  const [pendingTenants, setPendingTenants] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const inFlightTenantsRef = useRef<Set<string>>(new Set());
  const saveError = saveErrorByTenant[tenantId] ?? null;
  const savingCurrentTenant = pendingTenants.has(tenantId);

  const settingsMutation = useMutation({
    mutationFn: async ({
      forwardConfigure,
      forwardTtsConfigure,
      patch,
      requestComputerId,
      requestComputerOnline,
      requestLocalSpeech,
      requestTenantId,
    }: {
      forwardConfigure?: boolean;
      forwardTtsConfigure?: boolean;
      patch: TeamHubUpdateVoiceSettingsRequest;
      requestComputerId?: string;
      requestComputerOnline: boolean;
      requestLocalSpeech: boolean;
      requestTenantId: string;
    }) => {
      const speechKey = requestComputerId
        ? localSpeechQueryKey(requestTenantId, requestComputerId)
        : undefined;
      const ttsKey = requestComputerId
        ? localTtsQueryKey(requestTenantId, requestComputerId)
        : undefined;
      const speechKeyHash = speechKey ? hashKey(speechKey) : undefined;
      const ttsKeyHash = ttsKey ? hashKey(ttsKey) : undefined;
      let latestSpeechState = speechKey
        ? snapshotInventoryState(
            queryClient.getQueryState<TeamHubLocalSpeechView>(speechKey),
          )
        : undefined;
      let latestTtsState = ttsKey
        ? snapshotInventoryState(
            queryClient.getQueryState<TeamHubLocalTtsView>(ttsKey),
          )
        : undefined;
      const queryCache = queryClient.getQueryCache();
      const unsubscribeInventory =
        speechKeyHash || ttsKeyHash
          ? queryCache.subscribe((event) => {
              if (
                event.type !== "added" &&
                event.type !== "updated" &&
                event.type !== "removed"
              ) {
                return;
              }
              if (speechKeyHash && event.query.queryHash === speechKeyHash) {
                latestSpeechState = recordInventoryState(
                  latestSpeechState,
                  event.query.state,
                  queryCache.get(speechKeyHash) === event.query,
                );
              } else if (ttsKeyHash && event.query.queryHash === ttsKeyHash) {
                latestTtsState = recordInventoryState(
                  latestTtsState,
                  event.query.state,
                  queryCache.get(ttsKeyHash) === event.query,
                );
              }
            })
          : undefined;
      try {
        return await enqueueVoiceSettingsMutation(
          queryClient,
          requestTenantId,
          async ({ publishSettings }) => {
            const updated = await putVoiceSettings(
              client,
              requestTenantId,
              patch,
            );
            await publishSettings(updated);
            const getOnlineComputersState = () => {
              if (!requestComputerId || !requestComputerOnline) {
                return undefined;
              }
              const computersState =
                queryClient.getQueryState<TeamHubLocalComputerPage>(
                  localComputersQueryKey(requestTenantId),
                );
              const latestComputers = computersState?.data;
              const listedOnline = Boolean(
                latestComputers &&
                Array.isArray(latestComputers.items) &&
                latestComputers.items.some(
                  (item) =>
                    item.computer_id === requestComputerId &&
                    item.status === "online",
                ),
              );
              return listedOnline ? computersState : undefined;
            };
            const isCapturedComputerListedOnline = () =>
              Boolean(getOnlineComputersState());
            const isCapturedComputerConfirmedOnline = () => {
              const computersState = getOnlineComputersState();
              if (!computersState || !requestComputerId) return false;
              const liveSpeechState = speechKey
                ? snapshotInventoryState(
                    queryClient.getQueryState<TeamHubLocalSpeechView>(
                      speechKey,
                    ),
                  )
                : undefined;
              const liveTtsState = ttsKey
                ? snapshotInventoryState(
                    queryClient.getQueryState<TeamHubLocalTtsView>(ttsKey),
                  )
                : undefined;
              const inventoryStates = [
                liveSpeechState ?? latestSpeechState,
                liveTtsState ?? latestTtsState,
              ];
              let latestOnlineAt = computersState.dataUpdatedAt;
              for (const inv of inventoryStates) {
                const computer = inv?.data.computer;
                if (
                  inv &&
                  !inv.isInvalidated &&
                  computer &&
                  computer.computer_id === requestComputerId &&
                  computer.status === "online" &&
                  inv.dataUpdatedAt > latestOnlineAt
                ) {
                  latestOnlineAt = inv.dataUpdatedAt;
                }
              }
              for (const inv of inventoryStates) {
                const computer = inv?.data.computer;
                const isNotOlderThanLatestOnline =
                  inv !== undefined &&
                  (inv.dataUpdatedAt > latestOnlineAt ||
                    (inv.dataUpdatedAt === latestOnlineAt &&
                      !inv.isInvalidated));
                if (
                  isNotOlderThanLatestOnline &&
                  computer &&
                  computer.computer_id === requestComputerId &&
                  computer.status !== "online"
                ) {
                  return false;
                }
              }
              return true;
            };
            const speechState = speechKey
              ? queryClient.getQueryState<TeamHubLocalSpeechView>(speechKey)
              : undefined;
            const speechView =
              forwardConfigure &&
              requestLocalSpeech &&
              requestComputerId &&
              isCapturedComputerListedOnline()
                ? speechState &&
                  speechState.status === "success" &&
                  !speechState.isInvalidated &&
                  speechState.fetchStatus !== "fetching" &&
                  speechState.data !== undefined
                  ? speechState.data
                  : await queryClient
                      .fetchQuery(
                        localSpeechQueryOptions(
                          client,
                          requestTenantId,
                          requestComputerId,
                        ),
                      )
                      .catch(() => undefined)
                : undefined;
            const latestSpeechView = speechView
              ? ((speechKey
                  ? queryClient.getQueryData<TeamHubLocalSpeechView>(speechKey)
                  : undefined) ??
                latestSpeechState?.data ??
                speechView)
              : undefined;
            const shouldForward = Boolean(
              forwardConfigure &&
              requestLocalSpeech &&
              requestComputerId &&
              isCapturedComputerConfirmedOnline() &&
              latestSpeechView?.available &&
              latestSpeechView.viewer_is_owner &&
              !latestSpeechView.remote,
            );
            if (shouldForward && requestComputerId) {
              await configureLocalComputerSpeech(
                client,
                requestTenantId,
                requestComputerId,
                updated,
              );
            }
            const isTtsRemote = Boolean(
              ttsKey &&
              (isRemoteAudio(queryClient, ttsKey) ||
                (!queryClient.getQueryData(ttsKey) &&
                  latestTtsState?.data.remote === true)),
            );
            const shouldForwardTts = Boolean(
              forwardTtsConfigure &&
              requestLocalSpeech &&
              requestComputerId &&
              isCapturedComputerConfirmedOnline() &&
              !isTtsRemote,
            );
            if (shouldForwardTts && requestComputerId) {
              await configureLocalComputerTts(
                client,
                requestTenantId,
                requestComputerId,
                updated,
              );
            }
            return {
              forwarded: shouldForward,
              forwardedTts: shouldForwardTts,
              requestComputerId,
              requestTenantId,
              updated,
            };
          },
        );
      } finally {
        unsubscribeInventory?.();
      }
    },
    onError: (_error, { requestTenantId }) => {
      if (!mountedRef.current) return;
      setSaveErrorByTenant((current) => ({
        ...current,
        [requestTenantId]: t(m.errorSettingsSave),
      }));
    },
    onMutate: ({ requestTenantId }) => {
      if (!mountedRef.current) return;
      setSaveErrorByTenant((current) =>
        current[requestTenantId]
          ? { ...current, [requestTenantId]: null }
          : current,
      );
      setPendingTenants((current) => {
        if (current.has(requestTenantId)) return current;
        const next = new Set(current);
        next.add(requestTenantId);
        return next;
      });
    },
    onSettled: (_data, _error, { requestTenantId }) => {
      inFlightTenantsRef.current.delete(requestTenantId);
      if (!mountedRef.current) return;
      setPendingTenants((current) => {
        if (!current.has(requestTenantId)) return current;
        const next = new Set(current);
        next.delete(requestTenantId);
        return next;
      });
    },
    onSuccess: ({
      forwarded,
      forwardedTts,
      requestComputerId,
      requestTenantId,
    }) => {
      if (forwarded && requestComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(requestTenantId, requestComputerId),
        });
      }
      if (forwardedTts && requestComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(requestTenantId, requestComputerId),
        });
      }
      void refreshVoiceMediaPolicy(client, requestTenantId);
    },
  });

  function submitVoiceSettings(variables: {
    forwardConfigure?: boolean;
    forwardTtsConfigure?: boolean;
    patch: TeamHubUpdateVoiceSettingsRequest;
  }) {
    if (inFlightTenantsRef.current.has(tenantId)) return;
    inFlightTenantsRef.current.add(tenantId);
    settingsMutation.mutate({
      ...variables,
      requestComputerId: computerId,
      requestComputerOnline: computerOnline,
      requestLocalSpeech: localSpeech,
      requestTenantId: tenantId,
    });
  }

  function switchToCloud() {
    setViewedSource("cloud");
    if (savedSource === "cloud") return;
    submitVoiceSettings({ patch: { speech_provider: "cloud" } });
  }

  const languageAndInputCard = (
    <SettingsCard>
      <SettingRow label={t(m.languageLabel)}>
        <div className="min-w-0 sm:max-w-64">
          <LanguageSelect
            disabled={savingCurrentTenant}
            onChange={(language) =>
              submitVoiceSettings({
                forwardConfigure: true,
                patch: { language },
              })
            }
            value={settings.language}
          />
        </div>
      </SettingRow>
      <MicrophoneInputRow tenantId={tenantId} />
    </SettingsCard>
  );

  return (
    <SettingsPage
      tabs={
        initialLoading ? (
          <div
            aria-hidden
            className="inline-flex h-8 w-fit items-center gap-0.5 rounded-lg bg-muted p-0.5"
          >
            <Skeleton className="h-7 w-16 rounded-md" />
            <Skeleton className="h-7 w-16 rounded-md opacity-50" />
          </div>
        ) : localSpeech ? (
          <VoiceSourceSwitch
            active={savedSource}
            disabled={!settingsLoaded}
            onChange={setViewedSource}
            value={visiblePanel}
          />
        ) : null
      }
      title={t(m.title)}
    >
      {saveError ? (
        <FormFeedback tone="danger">{saveError}</FormFeedback>
      ) : null}

      {initialLoading ? (
        <div
          aria-busy="true"
          className="flex flex-col gap-8"
          data-voice-settings-loading
          role="status"
        >
          <SettingsCard>
            <div className="space-y-2.5 px-4 py-4">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-10 w-full rounded-lg" />
            </div>
          </SettingsCard>
        </div>
      ) : (
        <>
          {visiblePanel === "cloud" ? (
            <div
              className="flex flex-col gap-8"
              data-voice-source-panel="cloud"
            >
              {!cloudKeyConfigured ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-muted/45 px-4 py-3 text-xs text-muted-foreground shadow-outline"
                  data-voice-cloud-offline-note=""
                >
                  <p className="min-w-0 flex-1 leading-relaxed">
                    {t(m.cloudKeysOptionalNote)}
                  </p>
                  {localSpeech ? (
                    <Button
                      onClick={() => setViewedSource("local")}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.actionSwitchToLocalSetup)}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              <CloudLiveSection
                key={tenantId}
                initiallyOpen={deepLinkOpenProvider}
                onDismissDeepLink={dismissDeepLink}
                policy={policy}
                requestedProvider={requestedProvider}
                tenantId={tenantId}
              />
              <SettingsSection title={t(m.meetingRecordingHeading)}>
                <SettingsCard>
                  <VoiceProviderKeyRow
                    initiallyOpen={deepLinkOpenProvider === "soniox"}
                    key={`soniox:${requestedProvider ?? ""}`}
                    keyStatus={policy?.soniox_key}
                    onDismissDeepLink={() => dismissDeepLink("soniox")}
                    provider="soniox"
                    tenantId={tenantId}
                  />
                </SettingsCard>
              </SettingsSection>

              {languageAndInputCard}

              {savedSource === "local" ? (
                <div className="flex justify-end">
                  <Button
                    disabled={!cloudKeyConfigured}
                    loading={savingCurrentTenant}
                    onClick={switchToCloud}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.actionSwitchToCloud)}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div
              className="flex flex-col gap-8"
              data-voice-source-panel="local"
            >
              <SettingsSection title={t(m.listeningHeading)}>
                <VoiceLocalModelsSection
                  computerId={computerId}
                  computerName={resolvedComputer?.display_name}
                  computerOffline={resolvedComputer?.status === "offline"}
                  key={tenantId}
                  localInUse={savedSource === "local"}
                  onSwitchToCloud={switchToCloud}
                  tenantId={tenantId}
                />
                {languageAndInputCard}
              </SettingsSection>

              <VoiceTtsSection
                computerId={computerId}
                computerName={resolvedComputer?.display_name}
                computerOffline={resolvedComputer?.status === "offline"}
                localInUse={savedSource === "local"}
                localSpeech={localSpeech}
                onUpdateSettings={(patch, options) => {
                  // Choosing a local voice model while Cloud is in use is a
                  // switch to Local, as choosing a speech model is.
                  const switchesToLocal =
                    savedSource !== "local" &&
                    patch.tts_engine === "local" &&
                    Boolean(computerId);
                  submitVoiceSettings({
                    forwardConfigure: switchesToLocal,
                    forwardTtsConfigure: options?.forwardTtsConfigure,
                    patch: switchesToLocal
                      ? {
                          ...patch,
                          local_computer_id: computerId,
                          speech_provider: "local",
                        }
                      : patch,
                  });
                }}
                savingSettings={savingCurrentTenant}
                settings={settings}
                tenantId={tenantId}
              />

              <SettingsSection title={t(m.voiceCloningHeading)}>
                <SettingsCard>
                  <SettingRow
                    description={t(m.voiceCloningDescription)}
                    label={t(m.voiceCloningTitle)}
                  >
                    <Link
                      className={buttonClassName({
                        size: "compact",
                        tone: "secondary",
                      })}
                      data-testid="voice-settings-open-voice-studio"
                      to={`/t/${encodeURIComponent(tenantId)}/briefing?tab=studio`}
                    >
                      {t(m.voiceCloningOpenAction)}
                      <Icon icon={ArrowUpRight01Icon} size={14} />
                    </Link>
                  </SettingRow>
                </SettingsCard>
              </SettingsSection>
            </div>
          )}
          <Suspense fallback={null}>
            <VoiceVocabularyAndLanguagesSection
              key={tenantId}
              legacyLanguage={settings.language}
              onRetryLoadSettings={() => {
                void settingsQuery.refetch();
              }}
              settings={settings}
              settingsError={settingsQuery.isError && !settingsLoaded}
              settingsLoaded={settingsLoaded}
              settingsRetrying={settingsQuery.isFetching}
              tenantId={tenantId}
            />
          </Suspense>
        </>
      )}
    </SettingsPage>
  );
}

function CloudLiveSection({
  initiallyOpen,
  onDismissDeepLink,
  policy,
  requestedProvider,
  tenantId,
}: {
  initiallyOpen?: TeamHubVoiceProvider;
  onDismissDeepLink: (provider: TeamHubVoiceProvider) => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  requestedProvider?: TeamHubVoiceProvider;
  tenantId: string;
}) {
  const t = useT();
  const [preferred, setPreferred] = useState<"xai" | "openai">(() =>
    readCloudLiveProvider(tenantId),
  );
  const { selected } = cloudLiveSelection(policy, preferred);
  return (
    <SettingsSection title={t(m.liveVoiceHeading)}>
      <SettingsCard role="radiogroup" aria-label={t(m.liveProvider)}>
        {(["xai", "openai"] as const).map((provider) => {
          const keyStatus = policy?.[`${provider}_key`];
          if (provider === "openai" && !keyStatus) return null;
          return (
            <VoiceProviderKeyRow
              key={`${provider}:${requestedProvider ?? ""}`}
              initiallyOpen={initiallyOpen === provider}
              keyStatus={keyStatus}
              onDismissDeepLink={() => onDismissDeepLink(provider)}
              provider={provider}
              tenantId={tenantId}
              checked={selected === provider}
              onSelect={() => {
                writeStorage(cloudLiveStorageKey(tenantId), provider);
                setPreferred(readCloudLiveProvider(tenantId));
              }}
            />
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

function VoiceProviderKeyRow({
  checked,
  initiallyOpen,
  keyStatus,
  onDismissDeepLink,
  onSelect,
  provider,
  tenantId,
}: {
  checked?: boolean;
  initiallyOpen: boolean;
  keyStatus: TeamHubVoiceProviderKeyStatus | undefined;
  onDismissDeepLink: () => void;
  onSelect?: () => void;
  provider: TeamHubVoiceProvider;
  tenantId: string;
}) {
  const t = useT();
  const details = VOICE_PROVIDER_DETAILS[provider];
  const logoUrl = voiceProviderLogo(provider);
  const fromServer = keyStatus?.source === "environment";
  const canSave = !fromServer && keyStatus?.can_save !== false;
  const serverManagedUnset = !fromServer && keyStatus?.can_save === false;
  const [dialogOpen, setDialogOpen] = useState(initiallyOpen && canSave);
  const [keySaved, setKeySaved] = useState(false);

  const model =
    provider === "xai"
      ? "Grok"
      : provider === "openai"
        ? t(m.openaiHeading)
        : undefined;
  const detail = t(
    !fromServer && keyStatus?.can_save === false
      ? accountSettingsMessages.composioDetailCannotSave
      : provider !== "soniox"
        ? voiceKeyMessages.livePurpose
        : fromServer
          ? m.sonioxDetailFromEnvironment
          : details.purpose,
  );

  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  const labelNode = model ? (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>{details.name}</span>
      <span className="text-xs font-normal text-muted-foreground">{model}</span>
      {fromServer && (
        <span className="text-xs font-normal text-muted-foreground">
          {t(m.keyStatusServer)}
        </span>
      )}
    </span>
  ) : undefined;

  const selectorNode = model ? (
    // Cover the row with the radio label, keeping the key button above it.
    <label className="flex shrink-0 after:absolute after:inset-0 after:z-[1] has-enabled:cursor-pointer">
      <input
        aria-label={`${details.name} ${model}`}
        checked={checked}
        className="relative z-10 size-4 cursor-pointer appearance-none rounded-full border-[1.5px] border-border transition-colors duration-150 checked:border-[5px] checked:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default motion-reduce:transition-none"
        disabled={!keyStatus || keyStatus.source === "none"}
        name="cloud-live-provider"
        onChange={onSelect}
        type="radio"
        value={provider}
      />
    </label>
  ) : undefined;

  const showEnvGuidance =
    serverManagedUnset && (provider === "xai" || provider === "soniox");

  return (
    <>
      {showEnvGuidance ? (
        <SettingRow
          className={selectorNode ? "relative" : undefined}
          data-voice-provider-key={provider}
          description={
            <RichMessage
              message={
                provider === "xai"
                  ? m.xaiDetailCannotSave
                  : m.sonioxDetailCannotSave
              }
              tags={ENV_CODE_TAGS}
            />
          }
          label={labelNode ?? details.name}
          leading={
            <AppLogo appKey={provider} name={details.name} url={logoUrl} />
          }
          selector={selectorNode}
        >
          <a
            className={buttonClassName({
              className: selectorNode ? "relative z-10" : undefined,
              size: "compact",
              tone: "subtle",
            })}
            href={details.href}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{t(m.actionGetApiKey)}</span>
            <Icon icon={ArrowUpRight01Icon} size={14} />
          </a>
        </SettingRow>
      ) : (
        <ProviderKeySettingRow
          appKey={provider}
          canSave={canSave}
          dataProvider={provider}
          detail={detail}
          logoUrl={logoUrl}
          name={details.name}
          label={labelNode}
          selector={selectorNode}
          onOpen={open}
          source={keyStatus?.source}
          footer={
            keySaved ? (
              <p
                className="mt-2 flex items-center gap-2 text-sm text-app-success"
                role="status"
              >
                <Icon icon={Tick02Icon} size={16} />
                {t(accountSettingsMessages.providerKeySaved, {
                  provider: details.name,
                })}
              </p>
            ) : undefined
          }
        />
      )}

      {dialogOpen ? (
        <VoiceProviderKeyDialog
          logoUrl={logoUrl}
          onClose={() => {
            onDismissDeepLink();
            setDialogOpen(false);
          }}
          onSaved={() => {
            onDismissDeepLink();
            setKeySaved(true);
            setDialogOpen(false);
          }}
          provider={provider}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}

function VoiceProviderKeyDialog({
  logoUrl,
  onClose,
  onSaved,
  provider,
  tenantId,
}: {
  logoUrl: string;
  onClose: () => void;
  onSaved: () => void;
  provider: TeamHubVoiceProvider;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const details = VOICE_PROVIDER_DETAILS[provider];
  const form = useProviderKeyForm({
    describeError: (error) =>
      describeVoiceProviderSaveError(error, provider, t),
    label: t(voiceKeyMessages.apiKey, { provider: details.name }),
    labelAction: <ProviderKeyLink href={details.href} />,
    onCancel: onClose,
    onSaved,
    pendingLabel: t(voiceKeyMessages.turningOn),
    save: async (apiKey) => {
      await teamHubData(
        client.api.PUT("/v0/voice-provider-keys/{provider}", {
          body: { api_key: apiKey },
          params: { path: { provider } },
        }),
      );
      await refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  return (
    <ModalDialog
      closeOnBackdrop
      footer={form.actions}
      onClose={onClose}
      size="sm"
      title={
        <span className="flex items-center gap-2.5">
          <AppLogoTile
            appKey={provider}
            name={details.name}
            small
            url={logoUrl}
          />
          {t(accountSettingsMessages.providerKey, { provider: details.name })}
        </span>
      }
    >
      <div className="px-5 py-4 text-sm text-app-body">
        {form.fields}
        {provider === "openai" && (
          <p className="mt-2 text-xs text-muted-foreground">
            {t(voiceKeyMessages.openaiCheck)}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}

function LanguageSelect({
  disabled,
  onChange,
  value,
}: {
  disabled: boolean;
  onChange: (language: string) => void;
  value: string;
}) {
  const t = useT();
  const options = useMemo(() => speechLanguageOptions(t), [t]);
  return (
    <Select
      align="right"
      aria-label={t(m.languageLabel)}
      disabled={disabled}
      onValueChange={onChange}
      value={value}
      variant="pill"
    >
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </Select>
  );
}

function MicrophoneInputRow({ tenantId }: { tenantId: string }) {
  const t = useT();
  const voiceControl = useOptionalVoiceControl();

  const [localDevices, setLocalDevices] = useState<VoiceMicrophoneDevice[]>([]);
  const [storedDeviceId, setStoredDeviceId] = useState<string>(
    () => readDeviceBinding(tenantId)?.deviceId ?? "",
  );
  const [permissionNeeded, setPermissionNeeded] = useState(false);
  const [grantingAccess, setGrantingAccess] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  const devices = voiceControl?.devices.length
    ? voiceControl.devices
    : localDevices;
  const selectedDeviceId =
    voiceControl?.boundDevice?.deviceId ??
    voiceControl?.selectedDeviceId ??
    storedDeviceId;

  const refreshDeviceList = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setLocalDevices([]);
      return;
    }
    try {
      const raw = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = raw.filter((device) => device.kind === "audioinput");
      const hasLabeled = audioInputs.some(
        (device) =>
          Boolean(device.deviceId) &&
          device.deviceId !== "default" &&
          device.deviceId !== "communications" &&
          device.label.trim() !== "",
      );
      if (!hasLabeled) {
        setPermissionNeeded(true);
        setLocalDevices([]);
        return;
      }
      setPermissionNeeded(false);
      const listed = await listVoiceMicrophones(navigator.mediaDevices);
      setLocalDevices(listed);
    } catch {
      setLocalDevices([]);
    }
  }, []);

  useEffect(() => {
    void refreshDeviceList();
    if (!navigator.mediaDevices?.addEventListener) return;
    const onChange = () => {
      void refreshDeviceList();
    };
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () =>
      navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshDeviceList]);

  async function handleGrantAccess() {
    setDeviceError(null);
    setGrantingAccess(true);
    try {
      if (voiceControl?.discoverDevices) {
        const discovered = await voiceControl.discoverDevices();
        setLocalDevices(discovered);
      } else {
        const result = await discoverVoiceMicrophones({
          preferredDeviceId: selectedDeviceId || undefined,
        });
        setLocalDevices(result.devices);
      }
      setPermissionNeeded(false);
    } catch (cause) {
      setDeviceError(describeVoiceMediaError(cause));
    } finally {
      setGrantingAccess(false);
    }
  }

  async function handleSelectDevice(nextValue: string) {
    setDeviceError(null);
    if (nextValue === SYSTEM_DEFAULT_DEVICE_VALUE) {
      setStoredDeviceId("");
      removeStorage(deviceStorageKey(tenantId));
      await voiceControl?.clearDeviceBinding?.().catch(() => undefined);
      return;
    }
    const chosen = devices.find((item) => item.deviceId === nextValue);
    if (!chosen) return;
    setStoredDeviceId(chosen.deviceId);
    if (voiceControl?.selectDevice) {
      try {
        await voiceControl.selectDevice(chosen.deviceId, { manual: true });
      } catch (cause) {
        setDeviceError(describeVoiceMediaError(cause));
      }
    } else {
      writeStorage(
        deviceStorageKey(tenantId),
        JSON.stringify({ ...chosen, manual: true }),
      );
    }
  }

  const selectValue =
    selectedDeviceId &&
    devices.some((device) => device.deviceId === selectedDeviceId)
      ? selectedDeviceId
      : SYSTEM_DEFAULT_DEVICE_VALUE;

  return (
    <SettingRow
      footer={
        deviceError ? (
          <div className="mt-2.5">
            <FormFeedback tone="danger">{deviceError}</FormFeedback>
          </div>
        ) : null
      }
      label={t(m.inputLabel)}
    >
      {permissionNeeded && devices.length === 0 ? (
        <Button
          data-voice-risk="confirm"
          loading={grantingAccess}
          onClick={() => void handleGrantAccess()}
          size="compact"
          tone="subtle"
        >
          {t(m.inputGrantAccess)}
        </Button>
      ) : (
        <div className="min-w-0 sm:max-w-64">
          <Select
            align="right"
            aria-label={t(m.inputLabel)}
            variant="pill"
            onValueChange={(value) => void handleSelectDevice(value)}
            value={selectValue}
          >
            <SelectItem value={SYSTEM_DEFAULT_DEVICE_VALUE}>
              {t(m.inputSystemDefault)}
            </SelectItem>
            {devices.map((device) => (
              <SelectItem key={device.deviceId} value={device.deviceId}>
                {device.label}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
    </SettingRow>
  );
}
