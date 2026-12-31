import { useMutation } from "@tanstack/react-query";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { accountSettingsMessages } from "./account-settings.messages";

export function ChangePasswordDialog({
  changePassword,
  onChanged,
  onClose,
}: {
  changePassword: (input: {
    currentPassword: string;
    newPassword: string;
  }) => Promise<void>;
  onChanged: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const formId = useId();
  const mismatchId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const submitInFlightRef = useRef(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const mutation = useMutation({
    mutationFn: () => changePassword({ currentPassword, newPassword }),
    retry: false,
    onSuccess: () => {
      onChanged();
      onClose();
    },
    onSettled: () => {
      submitInFlightRef.current = false;
    },
  });
  const mismatch = confirmation.length > 0 && confirmation !== newPassword;
  const canSubmit =
    currentPassword.length > 0 &&
    newPassword.length > 0 &&
    confirmation.length > 0 &&
    !mismatch &&
    !mutation.isPending;

  useEffect(() => {
    formRef.current?.querySelector("input")?.focus();
  }, []);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    mutation.mutate();
  }

  function requestClose() {
    if (!mutation.isPending && !submitInFlightRef.current) onClose();
  }

  function resetFailure() {
    if (mutation.error) {
      mutation.reset();
    }
  }

  function guardImeEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.key === "Enter" &&
      (event.nativeEvent.isComposing || event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  }

  return (
    <ModalDialog
      onClose={requestClose}
      size="md"
      title={t(accountSettingsMessages.changePassword)}
      footer={
        <>
          <Button disabled={mutation.isPending} onClick={requestClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!canSubmit}
            form={formId}
            loading={mutation.isPending}
            tone="primary"
            type="submit"
          >
            {t(accountSettingsMessages.changePassword)}
          </Button>
        </>
      }
    >
      <form
        className="px-5 py-4"
        id={formId}
        onSubmit={handleSubmit}
        ref={formRef}
      >
        <fieldset className="space-y-4" disabled={mutation.isPending}>
          <Field
            autoComplete="current-password"
            label={t(accountSettingsMessages.currentPassword)}
            onChange={(event) => {
              resetFailure();
              setCurrentPassword(event.target.value);
            }}
            onKeyDown={guardImeEnter}
            type="password"
            value={currentPassword}
          />
          <Field
            autoComplete="new-password"
            label={t(accountSettingsMessages.newPassword)}
            onChange={(event) => {
              resetFailure();
              setNewPassword(event.target.value);
            }}
            onKeyDown={guardImeEnter}
            type="password"
            value={newPassword}
          />
          <Field
            {...(mismatch
              ? {
                  "aria-describedby": mismatchId,
                  "aria-invalid": true,
                }
              : {})}
            autoComplete="new-password"
            label={t(accountSettingsMessages.confirmNewPassword)}
            onChange={(event) => {
              resetFailure();
              setConfirmation(event.target.value);
            }}
            onKeyDown={guardImeEnter}
            type="password"
            value={confirmation}
          />
        </fieldset>

        {mismatch ? (
          <p
            className="mt-4 text-sm text-(--app-status-danger-text)"
            id={mismatchId}
            role="alert"
          >
            {t(accountSettingsMessages.passwordsDoNotMatch)}
          </p>
        ) : null}
        {mutation.error ? (
          <p
            className="mt-4 text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
            role="alert"
          >
            {formatSafeUiError(
              mutation.error,
              t(teamHubErrorMessages.internal),
            )}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
