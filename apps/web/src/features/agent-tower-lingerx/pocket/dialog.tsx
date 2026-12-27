import {
  Component,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import type { Season } from "../environment";
import { m } from "../tower.messages";

interface Props {
  view: "album" | "theatre";
  guest: string;
  figure?: string;
  season: Season;
  reduce: boolean;
  hasDesk: boolean;
  notify: boolean;
  onClose: () => void;
  onPlay: (id: string) => void;
}

class SceneBoundary extends Component<{
  children: ReactNode;
  fallback: ReactNode;
}> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// The same modal stays open when a scene or the desk notification disappears.
// A cabinet tap opens on pointerup. Its trailing click can focus the dialog
// itself. Hand off that placeholder, never a control chosen by the user.
function useSceneFocus() {
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = container.current;
    const dialog = root?.closest("dialog[open]");
    if (!root || !dialog) return;
    const needsFocus = () =>
      document.activeElement === document.body ||
      document.activeElement === dialog;
    if (!needsFocus()) return;
    const target = root.querySelector<HTMLElement>(
      '[data-autofocus], [role="combobox"], [role="slider"]',
    );
    // Enlarging a portrait hides the photo but leaves its slider mounted.
    // The album exit remains usable even if the turntable cannot load.
    if (
      target &&
      !target.closest('[hidden], .hidden, [inert], [aria-hidden="true"]')
    )
      target.focus({ preventScroll: true });
    if (needsFocus())
      (
        root.querySelector<HTMLElement>("button[data-voice-close]") ?? root
      ).focus({ preventScroll: true });
  });
  return container;
}

async function loadScene(view: Props["view"]) {
  if (view === "album") {
    const { default: Album } = await withLocalPreloadRetry(
      () => import("./album/album"),
    );
    return { Album };
  }
  const { default: Theatre } = await withLocalPreloadRetry(
    () => import("./theatre/theatre"),
  );
  return { Theatre };
}

function Scene({
  view,
  guest,
  figure,
  season,
  reduce,
  onClose,
  onPlay,
  fallback,
}: Props & { fallback: ReactNode }) {
  // A state update can reveal a ready scene without Suspense's retry delay.
  // The keyed boundary scopes one request to a view and retry, including
  // Strict Mode's effect replay. Each subscription expires on cleanup.
  const request = useRef<ReturnType<typeof loadScene> | null>(null);
  const container = useSceneFocus();
  const [scene, setScene] = useState<
    Awaited<ReturnType<typeof loadScene>> | "failed"
  >();
  useLayoutEffect(() => {
    let current = true;
    request.current ??= loadScene(view);
    void request.current.then(
      (loaded) => {
        if (current) setScene(loaded);
      },
      () => {
        if (current) setScene("failed");
      },
    );
    return () => {
      current = false;
    };
  }, [view]);

  if (scene === "failed") return fallback;
  if (!scene) return <Notice view={view} onClose={onClose} />;
  return (
    <div
      className="relative size-full min-h-0 outline-none"
      tabIndex={-1}
      ref={container}
    >
      {scene.Album ? (
        <scene.Album
          figure={figure}
          guest={guest}
          onPlay={onPlay}
          onClose={onClose}
        />
      ) : (
        <scene.Theatre
          guest={guest}
          season={season}
          reduce={reduce}
          onClose={onClose}
        />
      )}
    </div>
  );
}

function Notice({
  view,
  onClose,
  retry,
}: Pick<Props, "view" | "onClose"> & { retry?: () => void }) {
  const t = useT();
  const container = useSceneFocus();
  return (
    <div
      ref={container}
      className="flex size-full flex-col items-center gap-4 overflow-auto p-4 text-center text-sm"
      style={{
        backgroundColor: "#0b302f",
        backgroundImage:
          "radial-gradient(ellipse at 50% 42%, #205552, transparent 72%)",
        color: "#fff0cd",
      }}
    >
      <span
        aria-hidden="true"
        className="mt-auto size-12 shrink-0 rounded-full border"
        style={{
          borderColor: "#e0b672",
          backgroundImage:
            "radial-gradient(circle, #103b39 0 2px, #efbf77 2px 8px, transparent 8px), repeating-radial-gradient(circle, #253835 0 1px, #101d1d 1px 3px)",
          boxShadow: "0 3px 6px #061e1c80",
        }}
      />
      <p role="status">
        {t(
          retry
            ? m.unavailable
            : view === "album"
              ? m.openAlbum
              : m.openTheatre,
        )}
      </p>
      <div
        className="flex flex-wrap justify-center gap-3"
        style={{ marginBottom: "auto" }}
      >
        {retry && (
          <button
            className="min-h-11 rounded-full border px-5 py-2 font-medium"
            style={{
              backgroundColor: "#f4d295",
              borderColor: "#f4d295",
              color: "#183836",
              outlineColor: "#ffe6ab",
              outlineOffset: 3,
            }}
            type="button"
            onClick={retry}
          >
            {t(m.retry)}
          </button>
        )}
        <button
          className="min-h-11 rounded-full border px-5 py-2"
          style={{
            borderColor: "#dcb77a",
            outlineColor: "#ffe6ab",
            outlineOffset: 3,
          }}
          type="button"
          data-autofocus=""
          data-voice-close=""
          onClick={onClose}
        >
          {t(m.close)}
        </button>
      </div>
    </div>
  );
}

export default function PocketDialog(props: Props) {
  const { view, notify, hasDesk, onClose } = props;
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const fallback = (
    <Notice
      view={view}
      onClose={onClose}
      retry={() => setAttempt(attempt + 1)}
    />
  );
  return (
    <ModalDialog
      ariaLabel={t(view === "album" ? m.album : m.musicBox)}
      className="fixed inset-0 m-auto h-dvh max-h-none w-screen max-w-none overflow-hidden rounded-none! p-0 motion-reduce:animate-none!"
      onClose={onClose}
      trapFocus
    >
      <div className="flex size-full min-h-0 flex-col">
        {notify && (
          <div
            className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-3 pb-1 text-xs"
            style={{
              background: "#163835",
              color: "#f8e5c0",
              paddingTop: "max(4px, env(safe-area-inset-top))",
            }}
          >
            <span role="status">{t(m.newDecision)}</span>
            <button
              type="button"
              className="min-h-9 rounded-full px-3 font-medium hover:underline"
              style={{ background: "#f4d295", color: "#183836" }}
              onClick={onClose}
            >
              {t(hasDesk ? m.returnDesk : m.returnTower)}
            </button>
          </div>
        )}
        <div className="relative min-h-0 flex-1">
          <SceneBoundary key={view + attempt} fallback={fallback}>
            <Scene {...props} fallback={fallback} />
          </SceneBoundary>
        </div>
      </div>
    </ModalDialog>
  );
}
