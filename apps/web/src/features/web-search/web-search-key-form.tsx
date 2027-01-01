import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchKeyBackend } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  sanitizeWebSearchKeyUrl,
  webSearchKeySite,
  webSearchQueryKey,
} from "./web-search-backends";
import { webSearchMessages as m } from "./web-search.messages";

export interface WebSearchKeyTarget {
  id: TeamHubWebSearchKeyBackend;
  key_url?: string;
  name: string;
}

/**
 * One backend's key field with its Save button on the same line. TeamHub
 * checks the key before keeping it and never returns it, so the field
 * clears once it is saved. Executes directly outside TanStack Query's
 * MutationCache so plaintext API keys are never persisted in query devtools
 * or cache state.
 */
export function WebSearchKeyForm({
  backend,
  submitLabel,
  submitClassName,
}: {
  backend: WebSearchKeyTarget;
  submitLabel?: string;
  submitClassName?: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [apiKey, setApiKey] = useState("");
  const [isPending, setIsPending] = useState(false);
  const [submitError, setSubmitError] = useState<Error | null>(null);
  const inputId = useId();
  const saveInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleSaveKey(trimmedKey: string) {
    if (!trimmedKey || isPending || saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    setIsPending(true);
    setSubmitError(null);
    try {
      await teamHubData(
        client.api.PUT("/v0/web-search/backends/{backend}/key", {
          params: { path: { backend: backend.id } },
          body: { api_key: trimmedKey },
        }),
      );
      if (mountedRef.current) {
        setApiKey("");
      }
      await queryClient.invalidateQueries({ queryKey: webSearchQueryKey });
    } catch (cause) {
      if (mountedRef.current) {
        setSubmitError(
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    } finally {
      saveInFlightRef.current = false;
      if (mountedRef.current) {
        setIsPending(false);
      }
    }
  }

  const backendName = typeof backend.name === "string" ? backend.name : "";
  const safeKeyUrl = sanitizeWebSearchKeyUrl(backend.key_url);
  const keySite = safeKeyUrl ? webSearchKeySite(safeKeyUrl) : "";
  const label = t(m.apiKey, { backend: backendName });
  const error = submitError
    ? describeKeyError(submitError, { keySite, name: backendName }, t)
    : null;
  const hasHint = Boolean(safeKeyUrl && keySite);
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const describedBy =
    [hasHint && hintId, error && errorId].filter(Boolean).join(" ") ||
    undefined;

  return (
    <form
      className="flex min-w-0 flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSaveKey(apiKey.trim());
      }}
    >
      <label className="text-xs font-medium text-app-body" htmlFor={inputId}>
        {label}
      </label>
      <div className="flex min-w-0 gap-2">
        <input
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          className={cn(fieldControlClassName, "min-w-0 flex-1")}
          disabled={isPending}
          id={inputId}
          onChange={(event) => {
            setApiKey(event.target.value);
            if (submitError) setSubmitError(null);
          }}
          spellCheck={false}
          type="password"
          value={apiKey}
        />
        <Button
          disabled={!apiKey.trim()}
          loading={isPending}
          size="large"
          className={submitClassName}
          tone="primary"
          type="submit"
        >
          {isPending ? t(m.checkingKey) : (submitLabel ?? t(m.saveKey))}
        </Button>
      </div>
      {error ? (
        <p
          className="[overflow-wrap:anywhere] text-xs text-app-danger"
          id={errorId}
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {safeKeyUrl && keySite ? (
        <p className="text-xs text-app-muted" id={hintId}>
          <RichMessage
            message={m.getKeyAt}
            tags={{
              link: (site) => (
                <a
                  className="text-app-link hover:underline"
                  href={safeKeyUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {site} <span aria-hidden="true">↗</span>
                </a>
              ),
            }}
            values={{ site: keySite }}
          />
        </p>
      ) : null}
    </form>
  );
}

function describeKeyError(
  error: Error,
  backend: { keySite: string; name: string },
  t: Translate,
): string {
  if (error instanceof TeamHubError) {
    if (error.code === "WEB_SEARCH_KEY_REJECTED")
      return backend.keySite
        ? t(m.keyRejectedAt, {
            backend: backend.name,
            site: backend.keySite,
          })
        : t(m.keyRejected, { backend: backend.name });
    return teamHubErrorText(error, t);
  }
  return formatSafeUiError(error, t(teamHubErrorMessages.unavailable));
}
