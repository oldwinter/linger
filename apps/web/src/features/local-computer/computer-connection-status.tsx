import { useEffect, useLayoutEffect, useRef, useState } from "react";

type ConnectionStatus = "online" | "offline";
export type ComputerDisplayStatus = ConnectionStatus | "reconnecting";
const stabilityWindowMs = 15_000;

export function useComputerConnectionStatus(
  computerId: string,
  status: ConnectionStatus,
): ComputerDisplayStatus {
  const observation = useRef({ computerId, status, since: Date.now() });
  const [display, setDisplay] = useState<ComputerDisplayStatus>(status);

  useLayoutEffect(() => {
    if (observation.current.computerId !== computerId) {
      observation.current = { computerId, status, since: Date.now() };
      setDisplay(status);
    } else if (observation.current.status !== status) {
      observation.current = { computerId, status, since: Date.now() };
      setDisplay("reconnecting");
    }
  }, [computerId, status]);

  useEffect(() => {
    let timer: number | undefined;

    const checkStability = () => {
      if (Date.now() - observation.current.since >= stabilityWindowMs) {
        setDisplay(observation.current.status);
      }
    };

    const start = () => {
      if (timer !== undefined) return;
      timer = window.setInterval(checkStability, 1_000);
    };

    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        checkStability();
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [computerId]);

  return display;
}
