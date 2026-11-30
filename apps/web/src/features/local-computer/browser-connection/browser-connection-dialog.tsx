import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useReducer } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { StatusDot } from "../computer-row";
import { computersMessages } from "../computers.messages";
import { localComputersQueryOptions } from "../local-computer-queries";
import {
  browserConnectionQueryKey,
  browserConnectionQueryOptions,
  cancelBrowserPairing,
  configureBrowserConnection,
  disconnectBrowserConnection,
  startBrowserPairing,
} from "./browser-connection-api";
import {
  browserConnectionErrorMessage,
  browserConnectionStateCopy,
  LINGER_EXTENSION_URL,
  PLAYWRIGHT_EXTENSION_URL,
} from "./browser-connection-copy";

type PendingAction =
  | "configure"
  | "disconnect"
  | "start_pairing"
  | "cancel_pairing"
  | null;

interface DialogState {
  confirmingDisconnect: boolean;
  editing: boolean;
  failure: { error: unknown } | null;
  pastedToken: string;
  pending: PendingAction;
  requestedComputerId: string | undefined;
  useLegacyToken: boolean;
}

type DialogAction =
  | { computerId: string; type: "select_computer" }
  | { type: "begin_replace" }
  | { type: "cancel_editing" }
  | { type: "request_disconnect" }
  | { type: "cancel_disconnect" }
  | { type: "clear_token" }
  | { type: "set_legacy"; value: boolean }
  | { type: "set_token"; value: string }
  | { action: Exclude<PendingAction, null>; type: "start_request" }
  | { type: "request_succeeded" }
  | { error: unknown; type: "request_failed" };

function dialogReducer(state: DialogState, action: DialogAction): DialogState {
  switch (action.type) {
    case "select_computer":
      return {
        ...state,
        confirmingDisconnect: false,
        editing: false,
        failure: null,
        pastedToken: "",
        requestedComputerId: action.computerId,
        useLegacyToken: false,
      };
    case "begin_replace":
      return {
        ...state,
        confirmingDisconnect: false,
        editing: true,
        failure: null,
        useLegacyToken: false,
      };
    case "cancel_editing":
      return { ...state, editing: false, failure: null, pastedToken: "" };
    case "request_disconnect":
      return { ...state, confirmingDisconnect: true, failure: null };
    case "cancel_disconnect":
      return { ...state, confirmingDisconnect: false };
    case "clear_token":
      return { ...state, pastedToken: "" };
    case "set_legacy":
      return {
        ...state,
        failure: null,
        pastedToken: "",
        useLegacyToken: action.value,
      };
    case "set_token":
      return { ...state, failure: null, pastedToken: action.value };
    case "start_request":
      return {
        ...state,
        failure: null,
        pending: action.action,
      };
    case "request_succeeded":
      return {
        ...state,
        confirmingDisconnect: false,
        editing: false,
        pastedToken: state.pending === "configure" ? "" : state.pastedToken,
        pending: null,
      };
    case "request_failed":
      return {
        ...state,
        confirmingDisconnect: false,
        failure: { error: action.error },
        pending: null,
      };
  }
}

/**
 * Connects browser tools on one of the user's Local Computers to their own
 * Chrome. The pasted token lives only in this component's input state until
 * it is sent; it never enters a Message, Card, query cache, or storage.
 */
export function BrowserConnectionDialog({
  computerId: lockedComputerId,
  onClose,
  tenantId,
}: {
  /** Connects only this Computer, such as the one a chat card names. */
  computerId?: string;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const inventory = useQuery(localComputersQueryOptions(client, tenantId));
  const computers = inventory.data?.items ?? [];
  const [state, dispatch] = useReducer(dialogReducer, {
    confirmingDisconnect: false,
    editing: false,
    failure: null,
    pastedToken: "",
    pending: null,
    requestedComputerId: lockedComputerId,
    useLegacyToken: false,
  });
  const {
    confirmingDisconnect,
    editing,
    failure,
    pastedToken,
    pending,
    requestedComputerId,
    useLegacyToken,
  } = state;
  // A locked Computer never falls back to another one.
  const computer = lockedComputerId
    ? computers.find(({ computer_id }) => computer_id === lockedComputerId)
    : (computers.find(
        ({ computer_id }) => computer_id === requestedComputerId,
      ) ??
      computers.find(({ status }) => status === "online") ??
      computers[0]);
  const online = computer?.status === "online";
  const status = useQuery({
    ...browserConnectionQueryOptions(
      client,
      tenantId,
      computer?.computer_id ?? "",
    ),
    enabled: Boolean(computer && online),
    refetchInterval: (query) => {
      const pairingState = query.state.data?.pairing?.state;
      return pairingState === "pending" || pairingState === "verifying"
        ? 2_000
        : false;
    },
    refetchIntervalInBackground: true,
  });
  function selectComputer(computerId: string) {
    dispatch({ computerId, type: "select_computer" });
  }

  async function run(
    action: Exclude<PendingAction, null>,
    send: () => Promise<TeamHubBrowserConnectionStatus>,
  ) {
    if (!computer) return;
    const computerId = computer.computer_id;
    const queryKey = browserConnectionQueryKey(tenantId, computerId);
    dispatch({ action, type: "start_request" });
    try {
      // Cancel in-flight status polls before mutating so an older response
      // cannot overwrite fresh pending pairing state and stop polling.
      await queryClient.cancelQueries({ queryKey });
      const next = await send();
      queryClient.setQueryData(queryKey, next);
      dispatch({ type: "request_succeeded" });
    } catch (error) {
      dispatch({ error, type: "request_failed" });
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!computer || pending || !pastedToken.trim()) return;
    const token = pastedToken;
    // Clear the token only after the request succeeds so a transient failure
    // does not force the user to copy it again.
    void run("configure", () =>
      configureBrowserConnection(client, tenantId, computer.computer_id, token),
    );
  }

  function requestClose() {
    if (pending) return;
    dispatch({ type: "clear_token" });
    onClose();
  }

  const current = status.data;
  const unsupported = current?.state === "unsupported";
  // A damaged saved connection fails the status read; a new paste replaces it.
  const savedConnectionInvalid =
    status.error instanceof TeamHubError &&
    status.error.code === "BROWSER_CONNECTION_INVALID";
  const linked = online && !unsupported && isLinked(current);
  const activePairing =
    current?.pairing?.state === "pending" ||
    current?.pairing?.state === "verifying";
  const canConnect =
    online &&
    (status.isSuccess || savedConnectionInvalid) &&
    !unsupported &&
    (editing || !linked || activePairing);
  const showPairing =
    canConnect &&
    Boolean(current?.pairing_supported) &&
    !useLegacyToken &&
    !savedConnectionInvalid;
  const showTokenForm = canConnect && !showPairing;
  const failureText = failure
    ? browserConnectionErrorMessage(failure.error, t)
    : null;

  return (
    <ModalDialog
      description={
        computer ? (
          <RichMessage
            message={computersMessages.connectChromeIntro}
            tags={{
              name: (text) => (
                <span className="font-medium text-foreground">{text}</span>
              ),
            }}
            values={{ computer: computer.display_name }}
          />
        ) : undefined
      }
      onClose={requestClose}
      size="sm"
      title={t(computersMessages.connectChrome)}
    >
      <div className="px-5 py-4">
        <div className="space-y-3">
          {inventory.isPending ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t(computersMessages.loadingComputers)}
            </p>
          ) : inventory.isError ? (
            <FormFeedback tone="danger">
              {t(computersMessages.cannotLoadComputers)}
            </FormFeedback>
          ) : !computer ? (
            <FormFeedback tone="info">
              {lockedComputerId ? (
                t(computersMessages.computerNoLongerConnected)
              ) : (
                <RichMessage
                  message={computersMessages.noLocalComputerYet}
                  tags={{
                    link: (text) => (
                      <ComputersSettingsLink
                        onNavigate={requestClose}
                        tenantId={tenantId}
                      >
                        {text}
                      </ComputersSettingsLink>
                    ),
                  }}
                />
              )}
            </FormFeedback>
          ) : (
            <>
              {/* The subtitle already names the only Computer there is. */}
              {!lockedComputerId && computers.length > 1 ? (
                <Select
                  aria-label={t(computersMessages.computer)}
                  className="ui-field-control w-full text-sm"
                  disabled={pending !== null}
                  onValueChange={selectComputer}
                  value={computer.computer_id}
                >
                  {computers.map((item) => (
                    <SelectItem key={item.computer_id} value={item.computer_id}>
                      {item.status === "online"
                        ? item.display_name
                        : t(computersMessages.computerOfflineOption, {
                            computer: item.display_name,
                          })}
                    </SelectItem>
                  ))}
                </Select>
              ) : null}

              <BrowserConnectionNotice
                current={current}
                error={status.error}
                loading={online && status.isPending}
                online={online}
              />

              {linked && current && !editing && !activePairing ? (
                <LinkedBrowser
                  confirmingDisconnect={confirmingDisconnect}
                  disconnecting={pending === "disconnect"}
                  disabled={pending !== null}
                  onCancelDisconnect={() =>
                    dispatch({ type: "cancel_disconnect" })
                  }
                  onConfirmDisconnect={() =>
                    void run("disconnect", () =>
                      disconnectBrowserConnection(
                        client,
                        tenantId,
                        computer.computer_id,
                      ),
                    )
                  }
                  onReplace={() => dispatch({ type: "begin_replace" })}
                  onRequestDisconnect={() =>
                    dispatch({ type: "request_disconnect" })
                  }
                  status={current}
                />
              ) : null}

              {showPairing && current ? (
                <BrowserPairingPanel
                  cancelling={pending === "cancel_pairing"}
                  disabled={pending !== null}
                  editing={editing}
                  failureText={failureText}
                  onCancelEditing={() => dispatch({ type: "cancel_editing" })}
                  onCancelPairing={() =>
                    void run("cancel_pairing", () =>
                      cancelBrowserPairing(
                        client,
                        tenantId,
                        computer.computer_id,
                      ),
                    )
                  }
                  onStartPairing={() =>
                    void run("start_pairing", () =>
                      startBrowserPairing(
                        client,
                        tenantId,
                        computer.computer_id,
                      ),
                    )
                  }
                  onUseLegacyToken={() =>
                    dispatch({ type: "set_legacy", value: true })
                  }
                  starting={pending === "start_pairing"}
                  status={current}
                />
              ) : null}

              {showTokenForm ? (
                <form className="space-y-3" onSubmit={submit}>
                  <div>
                    <div className="ui-field-frame">
                      <input
                        aria-describedby={
                          failureText ? "browser-token-error" : undefined
                        }
                        aria-invalid={failureText ? true : undefined}
                        aria-label={t(computersMessages.extensionToken)}
                        autoCapitalize="off"
                        autoComplete="off"
                        autoCorrect="off"
                        className={fieldControlClassName}
                        data-1p-ignore=""
                        data-lpignore="true"
                        disabled={pending !== null}
                        name="playwright-extension-token"
                        onChange={(event) =>
                          dispatch({
                            type: "set_token",
                            value: event.target.value,
                          })
                        }
                        placeholder={t(
                          computersMessages.pasteTokenFromExtension,
                        )}
                        spellCheck={false}
                        type="password"
                        value={pastedToken}
                      />
                    </div>
                    {failureText ? (
                      <p
                        className="mt-1.5 text-xs text-destructive"
                        id="browser-token-error"
                        role="alert"
                      >
                        {failureText}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex gap-2">
                    {editing ? (
                      <Button
                        className="flex-1"
                        disabled={pending !== null}
                        onClick={() => dispatch({ type: "cancel_editing" })}
                        size="large"
                      >
                        {t(commonMessages.cancel)}
                      </Button>
                    ) : null}
                    <Button
                      className="flex-1"
                      disabled={pending !== null || !pastedToken.trim()}
                      loading={pending === "configure"}
                      size="large"
                      tone="primary"
                      type="submit"
                    >
                      {pending === "configure"
                        ? t(computersMessages.connectingUpToMinute)
                        : t(computersMessages.connect)}
                    </Button>
                  </div>
                  {current?.pairing_supported ? (
                    <div className="pt-1">
                      <Button
                        disabled={pending !== null}
                        onClick={() =>
                          dispatch({ type: "set_legacy", value: false })
                        }
                        size="compact"
                        tone="ghost"
                      >
                        {t(computersMessages.useLingerPairingInstead)}
                      </Button>
                    </div>
                  ) : null}
                </form>
              ) : !showPairing && failureText ? (
                <FormFeedback tone="danger">{failureText}</FormFeedback>
              ) : null}
            </>
          )}
        </div>

        {showTokenForm ? (
          <p className="mt-4 pt-3 text-sm text-muted-foreground">
            <RichMessage
              message={computersMessages.noExtensionYet}
              tags={{
                link: (text) => (
                  <a
                    className="inline-flex items-center gap-1 font-medium text-app-link underline-offset-2 hover:underline"
                    href={PLAYWRIGHT_EXTENSION_URL}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {text}
                    <Icon icon={LinkSquare02Icon} size={14} />
                  </a>
                ),
              }}
            />
          </p>
        ) : showPairing && current?.extension_installed !== true ? (
          <p className="mt-4 pt-3 text-sm text-muted-foreground">
            <RichMessage
              message={computersMessages.noLingerExtensionYet}
              tags={{
                link: (text) => (
                  <a
                    className="inline-flex items-center gap-1 font-medium text-app-link underline-offset-2 hover:underline"
                    href={LINGER_EXTENSION_URL}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {text}
                    <Icon icon={LinkSquare02Icon} size={14} />
                  </a>
                ),
              }}
            />
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function ComputersSettingsLink({
  children,
  onNavigate,
  tenantId,
}: {
  children: ReactNode;
  onNavigate: () => void;
  tenantId: string;
}) {
  const inRouter = useInRouterContext();
  const to = `/t/${encodeURIComponent(tenantId)}/settings/computers`;
  const className =
    "font-medium text-app-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  if (inRouter) {
    return (
      <Link className={className} onClick={onNavigate} to={to}>
        {children}
      </Link>
    );
  }
  return (
    <a className={className} href={to} onClick={onNavigate}>
      {children}
    </a>
  );
}

/** Asynchronous 4-digit pairing flow through the Linger Chrome extension. */
function BrowserPairingPanel({
  cancelling,
  disabled,
  editing,
  failureText,
  onCancelEditing,
  onCancelPairing,
  onStartPairing,
  onUseLegacyToken,
  starting,
  status,
}: {
  cancelling: boolean;
  disabled: boolean;
  editing: boolean;
  failureText: string | null;
  onCancelEditing: () => void;
  onCancelPairing: () => void;
  onStartPairing: () => void;
  onUseLegacyToken: () => void;
  starting: boolean;
  status: TeamHubBrowserConnectionStatus;
}) {
  const t = useT();
  const pairing = status.pairing;
  const active = pairing?.state === "pending" || pairing?.state === "verifying";
  const pairingFailure =
    pairing && (pairing.state === "failed" || pairing.state === "expired")
      ? pairing.error_code
        ? browserConnectionErrorMessage(
            new TeamHubError({
              code: pairing.error_code,
              message: pairing.message ?? "",
              status: 502,
            }),
            t,
          )
        : (pairing.message ?? t(computersMessages.browserConnectFailed))
      : null;

  return (
    <div className="space-y-3">
      {active && pairing ? (
        <>
          {pairing.code ? (
            <div className="rounded-lg bg-muted px-4 py-3 text-center">
              <p className="text-xs font-medium text-muted-foreground">
                {t(computersMessages.pairingCodeLabel)}
              </p>
              <p className="mt-1 font-mono text-2xl font-semibold tracking-[0.28em] text-foreground">
                {pairing.code}
              </p>
            </div>
          ) : null}
          <p className="text-sm text-muted-foreground" role="status">
            {pairing.state === "verifying"
              ? t(computersMessages.pairingVerifying)
              : t(computersMessages.pairingWaitingForChrome)}
          </p>
          {failureText ? (
            <FormFeedback tone="danger">{failureText}</FormFeedback>
          ) : null}
          <div className="flex gap-2">
            <Button
              className="flex-1"
              disabled={disabled}
              onClick={onCancelPairing}
              size="large"
            >
              {cancelling
                ? t(computersMessages.cancellingPairing)
                : t(commonMessages.cancel)}
            </Button>
          </div>
        </>
      ) : (
        <>
          {status.extension_installed === false ? (
            <FormFeedback tone="info">
              {t(computersMessages.lingerExtensionNotDetected)}
            </FormFeedback>
          ) : null}
          {failureText ? (
            <FormFeedback tone="danger">{failureText}</FormFeedback>
          ) : pairingFailure ? (
            <FormFeedback tone="danger">{pairingFailure}</FormFeedback>
          ) : null}
          <div className="flex gap-2">
            {editing ? (
              <Button
                className="flex-1"
                disabled={disabled}
                onClick={onCancelEditing}
                size="large"
              >
                {t(commonMessages.cancel)}
              </Button>
            ) : null}
            <Button
              className="flex-1"
              disabled={disabled}
              onClick={onStartPairing}
              size="large"
              tone="primary"
            >
              {starting
                ? t(computersMessages.startingPairing)
                : pairingFailure
                  ? t(computersMessages.startPairingAgain)
                  : t(computersMessages.connectChrome)}
            </Button>
          </div>
        </>
      )}
      <div className="pt-1">
        <Button
          disabled={disabled}
          onClick={onUseLegacyToken}
          size="compact"
          tone="ghost"
        >
          {t(computersMessages.usePlaywrightTokenInstead)}
        </Button>
      </div>
    </div>
  );
}

/**
 * What stands in the way of a connection. A Computer that can simply be
 * connected shows nothing: the form below is the whole message.
 */
function BrowserConnectionNotice({
  current,
  error,
  loading,
  online,
}: {
  current: TeamHubBrowserConnectionStatus | undefined;
  error: unknown;
  loading: boolean;
  online: boolean;
}) {
  const t = useT();
  if (!online) {
    return (
      <FormFeedback tone="info">
        {t(computersMessages.browserComputerOffline)}
      </FormFeedback>
    );
  }
  if (loading) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {t(computersMessages.checkingBrowserStatus)}
      </p>
    );
  }
  if (!current) {
    return (
      <FormFeedback tone="danger">
        {browserConnectionErrorMessage(error, t)}
      </FormFeedback>
    );
  }
  if (current.state === "unsupported") {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {browserConnectionStateCopy(current.state, t).label}
      </p>
    );
  }
  return null;
}

/** A saved user Chrome connection, healthy or not, with its two actions. */
function LinkedBrowser({
  confirmingDisconnect,
  disabled,
  disconnecting,
  onCancelDisconnect,
  onConfirmDisconnect,
  onReplace,
  onRequestDisconnect,
  status,
}: {
  confirmingDisconnect: boolean;
  disabled: boolean;
  disconnecting: boolean;
  onCancelDisconnect: () => void;
  onConfirmDisconnect: () => void;
  onReplace: () => void;
  onRequestDisconnect: () => void;
  status: TeamHubBrowserConnectionStatus;
}) {
  const t = useT();
  const copy = browserConnectionStateCopy(status.state, t);
  const healthy = copy.tone === "success";
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
        <span
          className="flex items-center gap-2 text-sm text-foreground"
          role="status"
        >
          <StatusDot tone={copy.tone} />
          {copy.short}
        </span>
        {confirmingDisconnect ? null : (
          <span className="flex gap-1">
            <Button
              disabled={disabled}
              onClick={onReplace}
              size="compact"
              tone="ghost"
            >
              {status.extension === "linger"
                ? t(computersMessages.reconnect)
                : t(computersMessages.replaceToken)}
            </Button>
            <Button
              disabled={disabled}
              onClick={onRequestDisconnect}
              size="compact"
              tone="ghost"
            >
              {t(computersMessages.disconnect)}
            </Button>
          </span>
        )}
      </div>
      {confirmingDisconnect ? (
        <div
          aria-label={t(computersMessages.confirmBrowserDisconnection)}
          className="flex flex-wrap items-center gap-2"
          role="group"
        >
          <span className="text-sm text-foreground">
            {t(computersMessages.disconnectChrome)}
          </span>
          <Button
            disabled={disabled}
            loading={disconnecting}
            onClick={onConfirmDisconnect}
            size="compact"
            tone="danger"
          >
            {disconnecting
              ? t(computersMessages.disconnecting)
              : t(computersMessages.disconnect)}
          </Button>
          <Button
            disabled={disabled}
            onClick={onCancelDisconnect}
            size="compact"
            tone="ghost"
          >
            {t(commonMessages.cancel)}
          </Button>
        </div>
      ) : null}
      {/* A healthy connection needs no explanation; a broken one says what to do. */}
      {healthy ? null : (
        <p className="text-sm text-muted-foreground">{copy.label}</p>
      )}
      {healthy &&
      status.extension === "linger" &&
      status.file_access_allowed === false ? (
        <FormFeedback tone="info">
          {t(computersMessages.fileAccessHint)}
        </FormFeedback>
      ) : null}
      {!healthy && status.message ? (
        <p className="text-sm text-muted-foreground">{status.message}</p>
      ) : null}
    </div>
  );
}

// A user Chrome connection exists, even when the Computer reports a problem.
function isLinked(status: TeamHubBrowserConnectionStatus | undefined) {
  return status?.mode === "user_chrome";
}
