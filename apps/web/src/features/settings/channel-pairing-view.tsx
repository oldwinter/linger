import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Select, SelectItem } from "@/components/ui/select";
import { wikiGardenShareMessages } from "@/features/wiki/wiki-share-url.messages";
import { useTranslation } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  isRejectedPairingLink,
  nonEmptyString,
  pairingPartsFor,
  safePairingLink,
  safePairingOptions,
} from "./channels/channel-payload-guards";
import { channelsMessages as messages } from "./channels.messages";
import { QrCodeGraphic } from "./qr-code-graphic";

type Session = components["schemas"]["IMChannelPairingSession"];
type Part = components["schemas"]["IMChannelPairingComponent"];

interface ViewProps {
  session: Session;
  name: string;
  busy: boolean;
  error: string | undefined;
  onEdit: () => void;
  submit: (value: string) => Promise<boolean>;
}

function PairingQr({ name, value }: { name: string; value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const sanitizedUrl = safePairingLink(value);
  const sanitizedHref = sanitizedUrl?.toString();
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <QrCodeGraphic label={t(messages.qrAlt, { name })} value={value} />
      {sanitizedHref ? (
        <Button
          tone="ghost"
          size="compact"
          type="button"
          onClick={() =>
            void writeClipboardText(sanitizedHref)
              .then(() => setCopied(true))
              .catch(() => undefined)
          }
        >
          {t(copied ? messages.pairingLinkCopied : messages.pairingCopyLink)}
        </Button>
      ) : null}
    </>
  );
}

function textFor(item: Pick<Part, "label" | "translations">, language: string) {
  const translations = isRecord(item.translations)
    ? item.translations
    : undefined;
  const exact = nonEmptyString(translations?.[language]);
  if (exact) return exact;
  const base = nonEmptyString(translations?.[language.split("-")[0]!]);
  if (base) return base;
  const label = nonEmptyString(item.label);
  if (label) return label;
  if (!translations) return undefined;
  for (const entry of Object.values(translations)) {
    const fallback = nonEmptyString(entry);
    if (fallback) return fallback.trim();
  }
  return undefined;
}

function PairingField({
  part,
  busy,
  submit,
  code,
  name,
  error,
  onEdit,
}: Omit<ViewProps, "session"> & { part: Part; code: boolean }) {
  const { language, t } = useTranslation();
  const [value, setValue] = useState("");
  const id = useId();
  const select = part.type === "select";
  const options = select ? safePairingOptions(part.options) : [];
  if (select && options.length === 0) return null;
  const label =
    textFor(part, language) ||
    (code
      ? t(messages.pairingNeedVerifyCode, { name })
      : t(select ? messages.pairingChoose : messages.pairingInput));
  const style =
    "h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <form
      className="flex w-full max-w-xs flex-col gap-2"
      onChange={onEdit}
      onSubmit={(event) => {
        event.preventDefault();
        if (!value.trim() || busy) return;
        void submit(part.secret ? value : value.trim()).then((acknowledged) => {
          if (code && acknowledged) setValue("");
        });
      }}
    >
      <label
        htmlFor={id}
        className="text-sm text-foreground [overflow-wrap:anywhere]"
      >
        {label}
      </label>
      <div className="flex gap-2">
        {select ? (
          <Select
            aria-label={label}
            className="h-9 min-w-0 flex-1"
            disabled={busy}
            id={id}
            onValueChange={(nextValue) => {
              setValue(nextValue);
              onEdit();
            }}
            placeholder={t(messages.pairingChoose)}
            value={value}
          >
            {options.map((option, index) => (
              <SelectItem
                key={`${option.value}-${String(index)}`}
                value={option.value}
              >
                {textFor(option, language) ?? option.value.trim()}
              </SelectItem>
            ))}
          </Select>
        ) : (
          <input
            id={id}
            className={style}
            autoComplete={code ? "one-time-code" : "off"}
            type={part.secret ? "password" : "text"}
            disabled={busy}
            maxLength={code ? 32 : 512}
            onChange={(e) => setValue(e.target.value)}
            value={value}
            placeholder={
              code ? t(messages.pairingVerifyPlaceholder) : undefined
            }
          />
        )}
        <Button
          className="px-3"
          type="submit"
          tone="primary"
          size="compact"
          disabled={busy || !value.trim()}
        >
          {t(
            code
              ? busy
                ? messages.pairingVerifySubmitting
                : messages.pairingVerifySubmit
              : messages.pairingContinue,
          )}
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function ChannelPairingView({ session, ...actions }: ViewProps) {
  const { name, busy, submit, error } = actions;
  const { language, t } = useTranslation();
  const parts = pairingPartsFor(session);
  const hasNotice = parts.some((p) => p.type === "notice");
  return (
    <>
      {parts.map((part, index) => {
        const key = JSON.stringify([session.pairing_id, index, part]);
        const label = textFor(part, language);
        switch (part.type) {
          case "qr":
            return typeof part.value === "string" && part.value ? (
              <PairingQr key={key} name={name} value={part.value} />
            ) : null;
          case "link": {
            const url = safePairingLink(part.value);
            if (url) {
              return (
                <a
                  key={key}
                  className="max-w-full rounded-full bg-primary px-4 py-2 text-sm text-primary-foreground [overflow-wrap:anywhere]"
                  href={url.toString()}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(messages.openBrowser, { host: url.host })}
                </a>
              );
            }
            return isRejectedPairingLink(part.value, url) ? (
              <FormFeedback key={key} tone="danger">
                {t(wikiGardenShareMessages.unsafeSharePathNotice)}
              </FormFeedback>
            ) : null;
          }
          case "select":
            return safePairingOptions(part.options).length > 0 ? (
              <PairingField
                key={key}
                part={part}
                {...actions}
                code={session.status === "need_verify_code"}
              />
            ) : null;
          case "input":
            return (
              <PairingField
                key={key}
                part={part}
                {...actions}
                code={session.status === "need_verify_code"}
              />
            );
          case "confirm":
          case "notice": {
            const confirmOptions =
              part.type === "confirm" ? safePairingOptions(part.options) : [];
            if (part.type === "confirm" && confirmOptions.length === 0) {
              return null;
            }
            return (
              <div
                key={key}
                className="flex w-full flex-col items-center gap-3 [overflow-wrap:anywhere]"
              >
                {label ? (
                  part.tone === "error" ? (
                    <FormFeedback tone="danger">{label}</FormFeedback>
                  ) : (
                    <p className="text-sm text-muted-foreground">{label}</p>
                  )
                ) : null}
                {typeof part.value === "string" && part.value ? (
                  <bdi className="max-w-full text-xl font-semibold tabular-nums">
                    {part.value}
                  </bdi>
                ) : null}
                {part.type === "confirm" ? (
                  <div className="flex flex-row-reverse flex-wrap justify-center gap-2">
                    {confirmOptions.map((option, i) => (
                      <Button
                        key={`${option.value}-${String(i)}`}
                        type="button"
                        disabled={busy}
                        tone={i === 0 ? "primary" : "ghost"}
                        onClick={() => void submit(option.value)}
                      >
                        {textFor(option, language) ?? option.value.trim()}
                      </Button>
                    ))}
                  </div>
                ) : null}
                {part.type === "confirm" && error ? (
                  <p className="text-xs text-app-danger" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>
            );
          }
        }
      })}
      {!hasNotice &&
      (session.status === "waiting_scan" || session.status === "scanned") ? (
        <p
          className={
            session.status === "scanned"
              ? "text-sm text-foreground"
              : "text-sm text-muted-foreground"
          }
        >
          {t(
            session.status === "scanned"
              ? messages.pairingScanned
              : messages.pairingWaitingScan,
          )}
        </p>
      ) : null}
    </>
  );
}
