import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate, useParams } from "react-router";

import { useOptionalOnboardingLx } from "@/features/onboarding-lx/context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  DeepLinkAirgapConfirmBanner,
  DeepLinkAskBanner,
  formatDeepLinkDraft,
  type DeepLinkAutoFillSkippedReason,
} from "./deep-link-ask-banner";
import {
  dismissPendingDeepLinkAsk,
  setPendingDeepLinkAirgapConfirmation,
  setPendingDeepLinkAsk,
  useDeepLinkStore,
} from "./deep-link-store";
import {
  consumePendingDesktopDeepLinks,
  subscribeDesktopDeepLink,
} from "./desktop-bridge";
import LocalVaultCitationsCard from "./local-vault-citations-card";
import { resolveSettingsSectionPath, type DesktopDeepLinkEvent } from "./types";

export interface DeepLinkShellBridgeProps {
  readonly tenantId: string;
}

/**
 * Lazy shell bridge that consumes cold-start and warm-start `linger://` /
 * `lingerx://` deep links and routes them cleanly without bloating the static
 * Room Chat bundle.
 */
export function DeepLinkShellBridge({ tenantId }: DeepLinkShellBridgeProps) {
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();

  const resolveAgentDirectRoom = useCallback(
    async (agentRef: string): Promise<string | undefined> => {
      const trimmed = agentRef.trim();
      if (!trimmed) return undefined;
      const stripped = trimmed.replace(/^@/, "").toLowerCase();
      try {
        const page = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/agents", {
            params: {
              path: { tenantId },
              query: { status: "active", limit: 100 },
            },
          }),
        );
        const agents = page.items ?? [];
        const matched =
          agents.find((a) => a.actor.id === trimmed) ??
          (stripped
            ? agents.find(
                (a) =>
                  a.actor.handle?.trim().replace(/^@/, "").toLowerCase() ===
                  stripped,
              )
            : undefined) ??
          agents.find(
            (a) => a.actor.display_name.toLowerCase() === trimmed.toLowerCase(),
          );
        if (!matched) return undefined;
        if (matched.direct_room_id) return matched.direct_room_id;
        const opened = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
            params: { path: { tenantId } },
            body: { peer_actor_id: matched.actor.id },
          }),
        );
        return opened.id;
      } catch {
        return undefined;
      }
    },
    [client, tenantId],
  );

  const handleEvent = useCallback(
    async (event: DesktopDeepLinkEvent) => {
      switch (event.kind) {
        case "open":
          return;

        case "vault":
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/knowledge-vaults?vault=${encodeURIComponent(event.vaultId)}`,
          );
          return;

        case "settings":
          void navigate(resolveSettingsSectionPath(tenantId, event.section));
          return;

        case "room": {
          const base = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(event.roomId)}/chat`;
          void navigate(
            event.messageId
              ? `${base}?message=${encodeURIComponent(event.messageId)}`
              : base,
          );
          return;
        }

        case "pair":
          void navigate(`/t/${encodeURIComponent(tenantId)}/settings/phones`);
          return;

        case "airgap":
          if (
            event.requiresConfirmation ||
            event.action === "off" ||
            event.action === "toggle"
          ) {
            // Security invariant: never silently disable Air-Gap mode from an external URI.
            setPendingDeepLinkAirgapConfirmation({
              id: event.id,
              action: event.action === "off" ? "off" : "toggle",
              receivedAt: event.receivedAt,
            });
            return;
          }
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/privacy-router?airgap=${encodeURIComponent(event.action)}`,
          );
          return;

        case "agent": {
          const roomId = await resolveAgentDirectRoom(event.agentRef);
          if (roomId) {
            void navigate(
              `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
            );
          }
          return;
        }

        case "ask": {
          // Security invariant: prefill composer ONLY, NEVER auto-send!
          const roomId = event.agentRef
            ? await resolveAgentDirectRoom(event.agentRef)
            : undefined;
          setPendingDeepLinkAsk({
            id: event.id,
            ...(roomId ? { roomId } : {}),
            ...(event.agentRef ? { agentRef: event.agentRef } : {}),
            prompt: event.prompt ?? "",
            ...(event.vaultId ? { vaultId: event.vaultId } : {}),
            ...(event.vaultName ? { vaultName: event.vaultName } : {}),
            ...(event.relativePath ? { relativePath: event.relativePath } : {}),
            ...(event.isObsidianVault !== undefined
              ? { isObsidianVault: event.isObsidianVault }
              : {}),
            prefillOnly: true,
            ...(event.ignoredAutoSend ? { ignoredAutoSend: true } : {}),
            ...(event.blockedFileReason
              ? { blockedFileReason: event.blockedFileReason }
              : {}),
            ...(event.blockedFileRaw
              ? { blockedFileRaw: event.blockedFileRaw }
              : {}),
            receivedAt: event.receivedAt,
          });
          if (roomId) {
            void navigate(
              `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
            );
          }
          return;
        }
      }
    },
    [navigate, resolveAgentDirectRoom, tenantId],
  );

  useEffect(() => {
    let active = true;
    void consumePendingDesktopDeepLinks().then((events) => {
      if (!active) return;
      for (const evt of events) {
        void handleEvent(evt);
      }
    });
    const unsubscribe = subscribeDesktopDeepLink((evt) => {
      void handleEvent(evt);
    });
    const onCustom = (raw: Event) => {
      const detail = (raw as CustomEvent<DesktopDeepLinkEvent>).detail;
      if (detail && typeof detail === "object" && "kind" in detail) {
        void handleEvent(detail);
      }
    };
    window.addEventListener("linger:deep-link", onCustom);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("linger:deep-link", onCustom);
    };
  }, [handleEvent]);

  return (
    <>
      <DeepLinkComposerPortal />
      <LocalVaultCitationsPortal />
      <DeepLinkAirgapConfirmBanner
        onOpenSettings={() => {
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/privacy-router?section=airgap`,
          );
        }}
      />
    </>
  );
}

const citationHostKeys = new WeakMap<HTMLElement, number>();
let nextCitationHostKey = 1;

function getCitationHostKey(el: HTMLElement): number {
  const existing = citationHostKeys.get(el);
  if (existing !== undefined) return existing;
  const assigned = nextCitationHostKey++;
  citationHostKeys.set(el, assigned);
  return assigned;
}

function LocalVaultCitationsPortal() {
  const [targets, setTargets] = useState<
    readonly {
      readonly el: HTMLElement;
      readonly key: number;
      readonly markdown: string;
    }[]
  >([]);

  useEffect(() => {
    let frame = 0;
    const sync = () => {
      frame = 0;
      const nodes = document.querySelectorAll<HTMLElement>("[data-lv-cites]");
      const next: {
        readonly el: HTMLElement;
        readonly key: number;
        readonly markdown: string;
      }[] = [];
      for (const el of nodes) {
        const markdown = el.getAttribute("data-lv-cites") ?? "";
        if (markdown) {
          next.push({ el, key: getCitationHostKey(el), markdown });
        }
      }
      setTargets((prev) => {
        if (
          prev.length === next.length &&
          prev.every(
            (item, idx) =>
              item.el === next[idx]?.el &&
              item.markdown === next[idx]?.markdown,
          )
        ) {
          return prev;
        }
        return next;
      });
    };
    const schedule = () => {
      if (frame === 0) frame = window.requestAnimationFrame(sync);
    };
    sync();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      attributeFilter: ["data-lv-cites"],
      attributes: true,
      childList: true,
      subtree: true,
    });
    return () => {
      observer.disconnect();
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, []);

  if (targets.length === 0) return null;
  return (
    <>
      {targets.map(({ el, key, markdown }) =>
        el.isConnected
          ? createPortal(
              <LocalVaultCitationsCard key={key} markdown={markdown} />,
              el,
            )
          : null,
      )}
    </>
  );
}

function DeepLinkComposerPortal() {
  const { pendingAsk } = useDeepLinkStore();
  const { pathname } = useLocation();
  const routeRoomId = useParams().roomId ?? "";
  const onboarding = useOptionalOnboardingLx();
  const fillComposer = onboarding?.fillComposerAndClose;
  const [hostEl, setHostEl] = useState<HTMLElement | null>(null);
  const [skippedReason, setSkippedReason] = useState<
    DeepLinkAutoFillSkippedReason | undefined
  >(undefined);
  const handledIdRef = useRef<string | null>(null);

  useEffect(() => {
    const onSent = () => dismissPendingDeepLinkAsk();
    window.addEventListener("linger:dl-sent", onSent);
    return () => window.removeEventListener("linger:dl-sent", onSent);
  }, []);

  useEffect(() => {
    if (!pendingAsk) {
      handledIdRef.current = null;
      setSkippedReason(undefined);
      return;
    }
    if (pendingAsk.roomId && routeRoomId && pendingAsk.roomId !== routeRoomId) {
      return;
    }
    let cancelled = false;
    let createdHost: HTMLElement | null = null;
    const attach = () => {
      if (cancelled) return true;
      const composer = document.querySelector<HTMLTextAreaElement>(
        "[data-chat-composer]",
      );
      if (!composer) return false;
      // Mount the safety banner OUTSIDE `.message-composer-box` (never inside
      // `.message-composer-editor`), so the textarea and its absolute highlight
      // overlay remain pixel-aligned.
      const composerBox =
        composer.closest<HTMLElement>(".message-composer-box") ??
        composer.parentElement;
      const container = composerBox?.parentElement;
      if (!composerBox || !container) return false;
      if (!createdHost || !createdHost.isConnected) {
        const div = document.createElement("div");
        div.dataset.dlBannerHost = "1";
        container.insertBefore(div, composerBox);
        createdHost = div;
        setHostEl(div);
      }
      if (handledIdRef.current !== pendingAsk.id) {
        handledIdRef.current = pendingAsk.id;
        const text = formatDeepLinkDraft(pendingAsk);
        if (!pendingAsk.roomId) {
          // Never auto-inject into an arbitrary room when target agent/room is unresolved.
          setSkippedReason("unresolved_room");
        } else if (pendingAsk.roomId === routeRoomId) {
          const existingDraft = composer.value ?? "";
          const activelyFocused = document.activeElement === composer;
          if (existingDraft.trim().length > 0 || activelyFocused) {
            // Preserve the user's active draft and prevent Enter-key send races.
            setSkippedReason("existing_draft");
          } else {
            setSkippedReason(undefined);
            if (text.trim().length > 0) {
              fillComposer?.(text);
            }
          }
        }
      }
      return true;
    };
    const frame = window.requestAnimationFrame(() => {
      if (attach()) return;
      observer.observe(document.body, { childList: true, subtree: true });
    });
    const observer = new MutationObserver(() => {
      if (attach()) observer.disconnect();
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      createdHost?.remove();
      setHostEl(null);
    };
  }, [fillComposer, pathname, pendingAsk, routeRoomId]);

  if (!pendingAsk || !hostEl || !hostEl.isConnected) return null;
  if (pendingAsk.roomId && routeRoomId && pendingAsk.roomId !== routeRoomId) {
    return null;
  }
  return createPortal(
    <DeepLinkAskBanner
      autoFillSkippedReason={skippedReason}
      onAppendToDraft={(prefill) => {
        const text = formatDeepLinkDraft(prefill);
        if (text.trim().length === 0) return;
        const composer = document.querySelector<HTMLTextAreaElement>(
          "[data-chat-composer]",
        );
        const existing = composer?.value ?? "";
        const merged =
          existing.trim().length > 0
            ? `${existing.trimEnd()}\n\n${text}`
            : text;
        setSkippedReason(undefined);
        fillComposer?.(merged);
      }}
      onApplyToDraft={(prefill) => {
        const text = formatDeepLinkDraft(prefill);
        if (text.trim().length > 0) {
          setSkippedReason(undefined);
          fillComposer?.(text);
        }
      }}
      roomId={routeRoomId}
    />,
    hostEl,
  );
}
