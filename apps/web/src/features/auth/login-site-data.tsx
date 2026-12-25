import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { buttonClassName } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { authMessages } from "./auth.messages";
import { AuthShell } from "./auth-shell";
import { siteDataMessages } from "./site-data.messages";

type Access = "checking" | "blocked" | "ready";

export function LoginSiteData({ children }: { children: ReactNode }) {
  const t = useT();
  const helpId = useId();
  const retryRef = useRef<HTMLButtonElement>(null);
  // Insecure HTTP and embedded documents can report false even with cookies.
  const [access, setAccess] = useState<Access>(() =>
    window.isSecureContext &&
    window.top === window &&
    "hasStorageAccess" in document
      ? "checking"
      : "ready",
  );

  useEffect(() => {
    if (access !== "checking") return;
    // Decide once per visit. A stalled browser check must never replace a
    // form after the user has started typing or submitting credentials.
    let active = true;
    function finish(result: "blocked" | "ready") {
      if (!active) return;
      active = false;
      setAccess(result);
    }
    const timer = window.setTimeout(() => finish("ready"), 1_000);
    async function check() {
      try {
        finish(
          (await document.hasStorageAccess()) === false ? "blocked" : "ready",
        );
      } catch {
        finish("ready");
      }
    }
    void check();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [access]);

  useEffect(() => {
    // Keep focus if the user has already moved to the language switcher.
    if (access === "blocked" && document.activeElement === document.body) {
      retryRef.current?.focus();
    }
  }, [access]);

  if (access === "ready") return children;
  if (access === "checking") {
    return (
      <AuthShell
        subtitle={t(authMessages.loginSubtitle)}
        title={t(authMessages.loginTitle)}
      >
        <p role="status">{t(commonMessages.loading)}</p>
      </AuthShell>
    );
  }
  return (
    <AuthShell
      subtitle={
        <span id={helpId} role="alert">
          {t(siteDataMessages.help)}
        </span>
      }
      title={t(siteDataMessages.blocked)}
    >
      <button
        aria-describedby={helpId}
        className={buttonClassName({
          className: "w-full",
          size: "large",
          tone: "primary",
        })}
        onClick={() => window.location.reload()}
        ref={retryRef}
        type="button"
      >
        {t(commonMessages.tryAgain)}
      </button>
    </AuthShell>
  );
}
