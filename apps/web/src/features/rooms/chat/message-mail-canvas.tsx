import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowExpand01Icon,
  Mail01Icon,
  Cancel01Icon,
  HelpCircleIcon,
  Loading03Icon,
  PencilEdit01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useId, useState, useRef } from "react";
import { useWikiDocumentLinks } from "@/features/wiki/wiki-document-links";
import { cn } from "@/lib/cn";
import { CardRowDetails } from "../cards/approval-card-parts";
import "../documents/room-document-blocknote.css";
import { UnifiedDocumentBody } from "../documents/unified-document-body";
import { useUnifiedDocumentPageModel } from "../documents/use-unified-document-page-model";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { MailCardHeader } from "../cards/approval-card-parts";
import { cardsMessages } from "../cards/cards.messages";
import {
  CardActions,
  CardButton,
  CardBox,
  CardDone,
  CardError,
} from "../cards/card-shell";
import { useMailCanvasSend } from "../documents/canvas/canvas-mail-send";
import { chatMessages } from "./chat.messages";

/**
 * The subject toggles the inline editor. The side panel remains available
 * for viewing read-only and sent messages, and syncs draft saves to the card.
 */
export function MessageMailCanvas({
  documentId,
  fallback,
  onOpen,
  tenantId,
}: {
  tenantId?: string;
  documentId: string;
  fallback: ReactNode;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const editorId = useId();
  const { client } = useTeamHubRuntime();
  const mail = useMailCanvasSend(client, documentId);
  const t = useT();
  if (!mail.mail) return fallback;
  const { subject, to } = mail.mail;
  const subjectText = subject?.trim() || t(chatMessages.emailNoSubject);
  const recipientText = to
    ? t(chatMessages.emailTo, { recipients: to })
    : t(chatMessages.emailNoRecipients);
  const editableDraft =
    mail.canEdit &&
    !mail.busy &&
    mail.status !== "sent" &&
    mail.status !== "declined" &&
    mail.status !== "unknown";
  return (
    <CardBox
      label={t(chatMessages.email)}
      context={
        <MailCardHeader
          appKey={mail.mail.target ?? "gmail"}
          action={
            editableDraft || tenantId ? (
              <button
                type="button"
                className="card-hero-badge cursor-pointer text-app-ink hover:bg-muted"
                onClick={onOpen}
                aria-label={t(chatMessages.openInSidePanel)}
                title={t(chatMessages.openInSidePanel)}
              >
                {editableDraft ? (
                  <>
                    <Icon icon={PencilEdit01Icon} size={12} />
                    {t(cardsMessages.editDraft)}
                  </>
                ) : (
                  <Icon icon={ArrowExpand01Icon} size={14} />
                )}
              </button>
            ) : null
          }
          readOnly={!mail.canEdit}
          subtitle={
            <p className="truncate" title={recipientText}>
              {recipientText}
            </p>
          }
          title={
            tenantId ? (
              <h3 className="flex min-w-0 flex-1">
                <button
                  aria-controls={editorId}
                  title={subjectText}
                  aria-expanded={open}
                  className="flex min-h-9 min-w-0 flex-1 truncate items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus motion-reduce:transition-none"
                  onClick={() => setOpen((current) => !current)}
                  type="button"
                >
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={Mail01Icon}
                    size={16}
                  />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-app-ink">
                    {(typeof subject === "string" ? subject.trim() : "") ||
                      t(chatMessages.emailNoSubject)}
                  </span>
                  <Icon
                    className={cn(
                      "shrink-0 text-app-muted transition-transform duration-(--chat-resize-duration) ease-(--app-out-quint) motion-reduce:transition-none",
                      open && "rotate-180",
                    )}
                    icon={ArrowDown01Icon}
                    size={14}
                  />
                </button>
              </h3>
            ) : (
              <h3 className="min-w-0">
                <button
                  className="card-title block w-full cursor-pointer truncate rounded-lg text-left hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
                  onClick={onOpen}
                  title={subjectText}
                  type="button"
                >
                  {subjectText}
                </button>
              </h3>
            )
          }
        />
      }
    >
      {tenantId ? (
        <div id={editorId}>
          <CardRowDetails open={open}>
            <MailCanvasEditor documentId={documentId} tenantId={tenantId} />
          </CardRowDetails>
        </div>
      ) : null}
      <MailCardFooter mail={mail} />
    </CardBox>
  );
}

/**
 * The same receipts and buttons as an approval card for an email: one line
 * once it is decided, Send and Don't send while it waits. An unknown result
 * keeps both, so the Human can act after checking Gmail.
 */
function MailCardFooter({
  mail,
}: {
  mail: ReturnType<typeof useMailCanvasSend>;
}) {
  const t = useT();
  const { status } = mail;
  const error = mail.mail?.error;
  if (status === "sent")
    return (
      <CardDone
        icon={Tick02Icon}
        text={t(chatMessages.emailSent)}
        tone="success"
      />
    );
  if (status === "declined")
    return (
      <CardDone
        icon={Cancel01Icon}
        text={t(chatMessages.notSent)}
        tone="muted"
      />
    );
  if (mail.busy)
    return (
      <CardDone
        icon={Loading03Icon}
        text={mail.note ?? t(chatMessages.emailSending)}
        tone="muted"
      />
    );
  const receipt =
    status === "unknown" ? (
      <CardDone
        icon={HelpCircleIcon}
        text={
          error
            ? t(chatMessages.emailResultUnknownWithError, { error })
            : t(chatMessages.emailResultUnknown)
        }
        tone="warning"
      />
    ) : status === "failed" ? (
      <CardDone
        icon={AlertCircleIcon}
        text={
          error
            ? t(chatMessages.emailFailedWithError, { error })
            : t(chatMessages.emailFailed)
        }
        tone="danger"
      />
    ) : null;
  // Only someone who may change the email decides it.
  if (!mail.canEdit) return receipt;
  const senderCapsule =
    mail.accounts.length > 1 && mail.account ? (
      <Select
        className="card-account-pill"
        aria-label={t(chatMessages.emailSendFrom)}
        onValueChange={mail.choose}
        value={mail.account.id}
        variant="pill"
      >
        {mail.accounts.map((account) => {
          const label =
            account.identity_label ||
            t(chatMessages.mailAccount, { app: mail.app });
          return (
            <SelectItem
              key={account.id}
              triggerLabel={
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span aria-hidden="true" className="card-account-dot" />
                  <span className="truncate">{label}</span>
                </span>
              }
              value={account.id}
            >
              {label}
            </SelectItem>
          );
        })}
      </Select>
    ) : undefined;
  const statusNote = mail.note ? (
    mail.refreshFailed ? (
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-app-muted">
        <p className="min-w-0 truncate" role="status" title={mail.note}>
          {mail.note}
        </p>
        <button
          className="shrink-0 cursor-pointer font-medium text-app-ink underline-offset-2 hover:underline"
          onClick={mail.retryRefresh}
          type="button"
        >
          {t(commonMessages.retry)}
        </button>
      </div>
    ) : (
      <p
        className="min-w-0 truncate text-xs text-app-muted"
        role="status"
        title={mail.note}
      >
        {mail.note}
      </p>
    )
  ) : undefined;
  const leadingControl = senderCapsule ?? statusNote;
  return (
    <>
      {receipt}
      <div className="card-actions-row flex flex-wrap items-center justify-end gap-2 pt-3.5">
        {leadingControl ? (
          <div className="card-actions-leading">{leadingControl}</div>
        ) : null}
        <CardActions label={t(chatMessages.approvalActions)}>
          <CardButton
            data-voice-risk="never"
            disabled={mail.declining}
            onClick={mail.decline}
            tone="subtle"
          >
            {t(chatMessages.emailDontSend)}
          </CardButton>
          <CardButton
            data-voice-risk="never"
            disabled={!mail.canSend || mail.declining}
            onClick={mail.send}
            tone="primary"
          >
            {status === "unknown"
              ? t(chatMessages.emailSendAgain)
              : t(chatMessages.emailSend)}
          </CardButton>
        </CardActions>
      </div>
      {senderCapsule && statusNote ? (
        <div className="mt-2">{statusNote}</div>
      ) : null}
      {mail.problem && status !== "failed" ? (
        <CardError>{mail.problem}</CardError>
      ) : null}
    </>
  );
}

/** Opens the collaborative session only while the card is expanded. */
function MailCanvasEditor({
  documentId,
  tenantId,
}: {
  documentId: string;
  tenantId: string;
}) {
  const model = useUnifiedDocumentPageModel({ documentId, tenantId });
  const contentRef = useRef<HTMLDivElement | null>(null);
  const wikiLinks = useWikiDocumentLinks(model.client, undefined, contentRef);
  return (
    <div className="-mx-1">
      <div className="room-document-main flex max-h-[520px] min-h-0 flex-col [&_.room-document-content-lane]:px-1 [&_.room-document-layout]:pb-2">
        <UnifiedDocumentBody
          documentContentRef={contentRef}
          isWikiPage={false}
          knowledgeTitle={undefined}
          model={model}
          wikiLinks={wikiLinks}
        />
      </div>
    </div>
  );
}
