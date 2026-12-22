/**
 * Lightweight zero-dependency audio focus bus shared between lazy background
 * audio modules (Bot FM / World Radio) and statically bundled Room Chat
 * playback (single-reply Read Aloud).
 *
 * Keeps Room Chat's static closure free of Bot FM's full store while allowing
 * synchronous bidirectional handoff even when the browser is offline.
 */

type ExclusiveAudioListener = () => void;

let botFmPauser: (() => boolean) | null = null;
const botFmClaimedListeners = new Set<ExclusiveAudioListener>();

export function registerBotFmExclusiveAudioPauser(
  pauser: (() => boolean) | null,
): void {
  botFmPauser = pauser;
}

/**
 * Synchronously pauses Bot FM / World Radio if its store has been loaded into
 * memory, without issuing any network chunk fetch while offline.
 */
export function pauseLoadedBotFmForExclusiveAudio(): boolean {
  return botFmPauser ? botFmPauser() : false;
}

export function notifyBotFmClaimedExclusiveAudio(): void {
  for (const listener of [...botFmClaimedListeners]) {
    try {
      listener();
    } catch {
      // Keep audio focus handoff resilient if a subscriber throws.
    }
  }
}

export function subscribeBotFmClaimedExclusiveAudio(
  listener: ExclusiveAudioListener,
): () => void {
  botFmClaimedListeners.add(listener);
  return () => {
    botFmClaimedListeners.delete(listener);
  };
}
