// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  CheckmarkCircle02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";

import {
  importBrowserEnvCookies,
  previewBrowserEnvCookieImport,
} from "../open-kitchen-store";
import type {
  BrowserEnvCookieImportPreview,
  BrowserEnvironment,
  OpenKitchenProfileSitesSnapshot,
} from "../open-kitchen-types";
import { BrowserEnvBadge } from "./browser-env-badge";
import {
  resolveBrowserEnvErrorMessage,
  resolveCookieImportFormatLabel,
} from "./browser-env-errors";
import { browserEnvMessages as bm } from "./browser-env-lingerx.messages";

export interface BrowserEnvCookieImportModalProps {
  readonly environment: BrowserEnvironment;
  readonly onClose: () => void;
  readonly onImported: (
    sites: OpenKitchenProfileSitesSnapshot | undefined,
    summary: { readonly domain: string; readonly count: number },
  ) => void;
}

/**
 * Zero-permission manual single-domain cookie paste dialog. Never accesses
 * system browser files, macOS Keychain, or Full Disk Access; strictly previews
 * and enforces target single-domain matching before writing into the selected
 * isolated environment.
 */
export function BrowserEnvCookieImportModal({
  environment,
  onClose,
  onImported,
}: BrowserEnvCookieImportModalProps) {
  const t = useT();
  const envLabel = environment.isDefault
    ? t(bm.defaultEnvName)
    : environment.name;
  const [domain, setDomain] = useState("");
  const [rawText, setRawText] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<BrowserEnvCookieImportPreview | null>(
    null,
  );
  const [previewKey, setPreviewKey] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const currentKey = `${domain.trim().toLowerCase()}\0${rawText}`;
  const previewIsFresh = Boolean(
    preview && preview.canImport && previewKey === currentKey,
  );

  async function handlePreview() {
    if (previewing || importing) return;
    setPreviewing(true);
    setErrorText(null);
    try {
      const res = await previewBrowserEnvCookieImport({
        envId: environment.id,
        domain: domain.trim(),
        rawText,
      });
      setPreview(res);
      setPreviewKey(currentKey);
      if (!res.canImport) {
        setErrorText(
          resolveBrowserEnvErrorMessage(t, res.errorCode, {
            domain: res.domain || domain.trim(),
            rejectedDomains: res.rejectedDomains,
            fallback: "cookie",
          }),
        );
      }
    } finally {
      setPreviewing(false);
    }
  }

  async function handleConfirmImport() {
    if (!previewIsFresh || !preview || importing) return;
    setImporting(true);
    setErrorText(null);
    try {
      const res = await importBrowserEnvCookies({
        envId: environment.id,
        domain: preview.domain,
        rawText,
      });
      if (!res.ok) {
        setErrorText(
          resolveBrowserEnvErrorMessage(t, res.code, {
            domain: preview.domain,
            fallback: "cookie",
          }),
        );
        return;
      }
      onImported(res.profileSites, {
        domain: res.domain || preview.domain,
        count: res.importedCount ?? preview.validCount,
      });
      onClose();
    } finally {
      setImporting(false);
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(bm.pasteCookiesDescription, { name: envLabel })}
      onClose={onClose}
      size="md"
      title={t(bm.pasteCookiesTitle)}
    >
      <div
        className="space-y-3.5 px-5 pb-5"
        data-testid="browser-env-cookie-import-modal"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft/50 px-3 py-2">
          <div className="flex items-center gap-2 text-xs text-app-muted">
            <Icon className="shrink-0" icon={Shield01Icon} size={14} />
            <span>{t(bm.pasteCookiesPrivacyNote)}</span>
          </div>
          <BrowserEnvBadge
            color={environment.color}
            envId={environment.id}
            name={envLabel}
          />
        </div>

        <div>
          <label
            className="mb-1 block text-xs font-medium text-foreground"
            htmlFor="browser-env-cookie-domain"
          >
            {t(bm.pasteCookiesDomainLabel)}
          </label>
          <input
            className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-app-focus focus:ring-2 focus:ring-app-focus/20"
            data-testid="browser-env-cookie-domain-input"
            id="browser-env-cookie-domain"
            onChange={(event) => {
              setDomain(event.target.value);
              setErrorText(null);
            }}
            placeholder={t(bm.pasteCookiesDomainPlaceholder)}
            spellCheck={false}
            type="text"
            value={domain}
          />
        </div>

        <div>
          <label
            className="mb-1 block text-xs font-medium text-foreground"
            htmlFor="browser-env-cookie-text"
          >
            {t(bm.pasteCookiesTextLabel)}
          </label>
          <textarea
            className="min-h-28 w-full resize-y rounded-lg border border-input bg-background p-3 font-mono text-xs text-foreground outline-none transition-colors focus:border-app-focus focus:ring-2 focus:ring-app-focus/20"
            data-testid="browser-env-cookie-text-input"
            id="browser-env-cookie-text"
            onChange={(event) => {
              setRawText(event.target.value);
              setErrorText(null);
            }}
            placeholder={t(bm.pasteCookiesTextPlaceholder)}
            spellCheck={false}
            value={rawText}
          />
        </div>

        {previewIsFresh && preview ? (
          <div
            className="rounded-lg border border-border bg-app-status-success-surface p-3 text-xs"
            data-testid="browser-env-cookie-preview-ok"
            role="status"
          >
            <div className="flex items-center gap-1.5 font-medium text-app-status-success-text">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>
                {t(bm.pasteCookiesPreviewReady, {
                  count: preview.validCount,
                  domain: preview.domain,
                  format: resolveCookieImportFormatLabel(t, preview.format),
                })}
              </span>
            </div>
            {preview.cookieNames && preview.cookieNames.length > 0 ? (
              <div className="mt-2">
                <p className="text-2xs text-app-muted">
                  {t(bm.pasteCookiesPreviewNamesLabel)}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {preview.cookieNames.slice(0, 12).map((cookieName, idx) => (
                    <span
                      className="rounded bg-card px-1.5 py-0.5 font-mono text-2xs text-foreground ring-1 ring-border"
                      key={`${cookieName}-${idx}`}
                    >
                      {cookieName}
                    </span>
                  ))}
                  {preview.cookieNames.length > 12 ? (
                    <span className="px-1 text-2xs text-app-muted">
                      +{preview.cookieNames.length - 12}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {errorText ? (
          <p
            className="rounded-lg border border-border bg-destructive/10 px-3 py-2 text-xs text-app-danger"
            data-testid="browser-env-cookie-import-error"
            role="alert"
          >
            {errorText}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button
            data-voice-close=""
            disabled={previewing || importing}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(bm.cancel)}
          </Button>
          <Button
            data-testid="browser-env-cookie-preview-button"
            disabled={
              previewing || importing || !domain.trim() || !rawText.trim()
            }
            onClick={() => void handlePreview()}
            size="compact"
            tone={previewIsFresh ? "subtle" : "primary"}
            type="button"
          >
            {previewing
              ? t(bm.pasteCookiesPreviewing)
              : t(bm.pasteCookiesPreviewButton)}
          </Button>
          {previewIsFresh && preview ? (
            <Button
              data-testid="browser-env-cookie-confirm-button"
              data-voice-risk="never"
              disabled={importing}
              onClick={() => void handleConfirmImport()}
              size="compact"
              tone="primary"
              type="button"
            >
              {importing
                ? t(bm.pasteCookiesImporting)
                : t(bm.pasteCookiesConfirmButton, {
                    count: preview.validCount,
                    name: envLabel,
                  })}
            </Button>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
