import { LaptopIcon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { computerCopy } from "./computer-copy";

export function computerLabelText(
  id: string,
  displayName: string | undefined,
  computerWord: string,
  shortId = id.slice(-8),
) {
  return displayName
    ? `${displayName} · ${shortId}`
    : `${computerWord} · ${id}`;
}

export function ComputerLabel({
  id,
  displayName,
}: {
  id: string;
  displayName?: string;
}) {
  const { language } = useTranslation();
  const label = computerLabelText(
    id,
    displayName,
    computerCopy(language).computer,
  );
  return (
    <span
      data-message-computer={id}
      className="ml-auto inline-flex min-w-0 max-w-full items-center gap-1 text-[11px] text-app-muted"
      title={id}
    >
      <Icon icon={LaptopIcon} size={12} />
      <span className="break-all">{label}</span>
    </span>
  );
}
