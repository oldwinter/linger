import { Button } from "@/components/ui/button";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { impactMessages as m } from "./impact.messages";
import type { Passage } from "./model";
import { ReadFailure } from "./read";
import { CitationConflict } from "./storage";

export function Failure({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  const t = useT();
  return (
    <div className="text-xs text-app-danger" role="alert">
      {error instanceof TeamHubError
        ? error.message
        : error instanceof ReadFailure
          ? t(m[error.reason])
          : error instanceof CitationConflict
            ? t(m.conflict)
            : t(m.unavailable)}
      {retry && (
        <Button size="compact" tone="ghost" onClick={retry}>
          {t(commonMessages.retry)}
        </Button>
      )}
    </div>
  );
}

export function lines(p: Passage) {
  return p.start === p.end ? "L" + p.start : "L" + p.start + "–" + p.end;
}
