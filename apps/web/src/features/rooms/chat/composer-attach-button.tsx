import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { composerMessages } from "./composer.messages";

export function ComposerAttachButton({
  attach,
  disabled,
  tools,
}: {
  attach: () => void;
  disabled?: boolean;
  tools: boolean;
}) {
  const mode = useInterfaceMode();
  const t = useT();
  if (mode?.simple && tools && !disabled)
    return <mode.ComposerTools attach={attach} />;
  return (
    <Button
      aria-label={t(composerMessages.attachFile)}
      className="composer-attach-button shrink-0"
      disabled={disabled}
      onClick={attach}
      size="compactIcon"
      title={t(composerMessages.attachFile)}
      tone="ghost"
    >
      <Icon icon={PlusSignIcon} size={16} />
    </Button>
  );
}
