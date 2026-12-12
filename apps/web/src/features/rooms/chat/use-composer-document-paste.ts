import type { ClipboardEvent } from "react";

import { readDocumentClipboardLink } from "@/features/rooms/files/document-clipboard-link";
import { findTeamHubMessageTokenMatches } from "@/features/teamhub/teamhub-message-content";
import { translate } from "@/i18n/language";
import { composerMessages } from "./composer.messages";
import type { MessageComposerProps } from "./message-composer";
import {
  formatDocumentToken,
  editDocumentReferences,
  type MessageDocumentOption,
  parseInternalDocumentLink,
} from "./message-composer-references";
import {
  type ComposerAttachments,
  filesFromClipboard,
} from "./use-composer-attachments";
import type { ComposerDraft } from "./use-composer-draft";
import type { ComposerPicker } from "./use-composer-picker";

export interface ComposerDocumentPasteInput {
  attachments: ComposerAttachments;
  disabled: boolean;
  documentOptionsReady?: boolean;
  draft: ComposerDraft;
  picker: ComposerPicker;
  resolveDocumentLink?: MessageComposerProps["resolveDocumentLink"];
}

/**
 * Pastes clipboard files as attachments and internal Document links as
 * structured Document tokens, resolving links the catalog cannot authorize.
 */
export function useComposerDocumentPaste({
  attachments: { addFiles },
  disabled,
  documentOptionsReady,
  draft: {
    body,
    bodyRef,
    documentContexts,
    documentOptions,
    pendingCaretRef,
    resolvingDocumentLinksRef,
    selectedDocumentsRef,
    setMessageError,
    setResolvedDocumentOptions,
    setResolvingDocumentLinks,
    submitting,
    updateBody,
  },
  picker: { closePicker },
  resolveDocumentLink,
}: ComposerDocumentPasteInput) {
  function pasteUnresolvedDocumentLink(
    event: ClipboardEvent<HTMLTextAreaElement>,
    link: NonNullable<ReturnType<typeof parseInternalDocumentLink>>,
    pasted: string,
    resolve: NonNullable<MessageComposerProps["resolveDocumentLink"]>,
  ) {
    event.preventDefault();
    const start = event.currentTarget.selectionStart ?? body.length;
    const end = event.currentTarget.selectionEnd ?? start;
    const bodyBeforePaste = body;
    const clipboardLink = readDocumentClipboardLink(
      event.clipboardData,
      window.location.origin,
    );
    const provisional: MessageDocumentOption = {
      documentId: link.documentId,
      name:
        clipboardLink?.title ??
        translate(composerMessages.documentFallbackName),
      tenantId: link.tenantId,
      updatedAt: "",
    };
    const provisionalOptions = [...documentOptions, provisional];
    const before = bodyBeforePaste.slice(0, start);
    const after = bodyBeforePaste.slice(end);
    const provisionalToken = formatDocumentToken(
      provisional,
      provisionalOptions,
    );
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = !after || !/^\s/.test(after) ? " " : "";
    const tokenStart = before.length + prefix.length;
    const provisionalBody = `${before}${prefix}${provisionalToken}${suffix}${after}`;
    pendingCaretRef.current =
      tokenStart + provisionalToken.length + suffix.length;
    setResolvedDocumentOptions((current) => [
      ...current.filter(
        (option) => option.documentId !== provisional.documentId,
      ),
      provisional,
    ]);
    selectedDocumentsRef.current = editDocumentReferences(
      bodyBeforePaste,
      provisionalBody,
      pendingCaretRef.current,
      selectedDocumentsRef.current,
      {
        start: tokenStart,
        token: provisionalToken,
        documentId: provisional.documentId,
      },
    );
    updateBody(provisionalBody, documentContexts, provisionalOptions);
    closePicker();
    resolvingDocumentLinksRef.current += 1;
    setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
    function replacePending(
      replacement: string,
      resolved?: MessageDocumentOption,
    ) {
      const current = bodyRef.current;
      const matches = findTeamHubMessageTokenMatches(current, [
        provisionalToken,
      ]);
      const starts = selectedDocumentsRef.current.flatMap((ref) => {
        if (
          ref.documentId !== provisional.documentId ||
          ref.token !== provisionalToken
        )
          return [];
        return matches[ref.occurrence ?? 0]?.index ?? [];
      });
      const start = starts.includes(tokenStart)
        ? tokenStart
        : starts.length === 1
          ? starts[0]
          : undefined;
      if (start === undefined) return;
      const next =
        current.slice(0, start) +
        replacement +
        current.slice(start + provisionalToken.length);
      selectedDocumentsRef.current = editDocumentReferences(
        current,
        next,
        start + replacement.length,
        selectedDocumentsRef.current,
        resolved
          ? { start, token: replacement, documentId: resolved.documentId }
          : undefined,
      );
      updateBody(
        next,
        documentContexts,
        resolved ? [...documentOptions, resolved] : documentOptions,
      );
    }

    void resolve(link)
      .then((resolved) => {
        if (
          resolved.documentId !== link.documentId ||
          (resolved.tenantId !== undefined &&
            resolved.tenantId !== link.tenantId)
        ) {
          throw new Error(translate(composerMessages.documentCannotBeShared));
        }
        const options = [...documentOptions, resolved];
        const token = formatDocumentToken(resolved, options);
        setResolvedDocumentOptions((current) => [
          ...current.filter(
            (option) => option.documentId !== resolved.documentId,
          ),
          resolved,
        ]);
        replacePending(token, resolved);
      })
      .catch((error) => {
        setResolvedDocumentOptions((current) =>
          current.filter(
            (option) => option.documentId !== provisional.documentId,
          ),
        );
        replacePending(pasted);
        setMessageError(
          error instanceof Error
            ? error.message
            : translate(composerMessages.documentCannotBeShared),
        );
      })
      .finally(() => {
        resolvingDocumentLinksRef.current = Math.max(
          0,
          resolvingDocumentLinksRef.current - 1,
        );
        setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
      });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (disabled || submitting) return;
    const clipboardFiles = filesFromClipboard(event.clipboardData);
    if (clipboardFiles.length > 0) {
      if (addFiles(clipboardFiles)) event.preventDefault();
      return;
    }
    if (!documentOptionsReady) return;
    const pasted = event.clipboardData.getData("text/plain");
    const link = parseInternalDocumentLink(pasted, window.location.origin);
    if (!link) return;
    const document = documentOptions.find(
      (option) =>
        option.documentId === link.documentId &&
        (!option.tenantId || option.tenantId === link.tenantId),
    );
    if (!document || document.requiresRoomBinding) {
      if (!resolveDocumentLink) return;
      pasteUnresolvedDocumentLink(event, link, pasted, resolveDocumentLink);
      return;
    }

    event.preventDefault();
    const start = event.currentTarget.selectionStart ?? body.length;
    const end = event.currentTarget.selectionEnd ?? start;
    const token = formatDocumentToken(document, documentOptions);
    const before = body.slice(0, start);
    const after = body.slice(end);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = !after || !/^\s/.test(after) ? " " : "";
    const nextBody = `${before}${prefix}${token}${suffix}${after}`;
    pendingCaretRef.current =
      before.length + prefix.length + token.length + suffix.length;
    selectedDocumentsRef.current = editDocumentReferences(
      body,
      nextBody,
      pendingCaretRef.current,
      selectedDocumentsRef.current,
      {
        start: before.length + prefix.length,
        token,
        documentId: document.documentId,
      },
    );
    updateBody(nextBody);
    closePicker();
  }

  return { handlePaste };
}
