import { LaptopIcon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { computerCopy } from "./computer-copy";

export function ComputerLabel({ id }: { id: string }) {
  const { language } = useTranslation();
  return (
    <span
      data-message-computer={id}
      className="ml-auto inline-flex min-w-0 max-w-full items-center gap-1 text-[11px] text-app-muted"
      title={id}
    >
      <Icon icon={LaptopIcon} size={12} />
      <span className="break-all">
        {computerCopy(language).computer} · {id}
      </span>
    </span>
  );
}
