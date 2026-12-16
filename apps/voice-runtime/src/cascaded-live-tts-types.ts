import type {
  EmittedSpeechClause,
  SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";

export interface PendingInterClausePause {
  readonly pauseAfterMs: number;
  readonly emittedTrailingQuietSamples: number;
}

export interface TtsTurnPlaybackState {
  readonly autoregressiveTts: boolean;
  readonly speed: number;
  readonly mergeLaterMaxWeight: number;
  ttsContextId: string | undefined;
  incomplete: boolean;
  /** Earlier failures do not tell us whether the final clause was delivered. */
  lastClauseCompleted: boolean;
  coldStart: boolean;
  stopped?: boolean;
  readonly update: boolean;
  lastCaption?: string;
  readonly spokenLedger: SpokenClauseLedgerEntry[];
  readonly basePlaybackOffsetMs: number;
  playedCursorMs: number;
  previousTail: Int16Array;
  pendingPause: PendingInterClausePause | undefined;
  audioStarted: boolean;
  /** Opening estimates use synthesis readiness, retry lead starts at publication. */
  firstPcmAtMs: number | undefined;
  firstAudioAtMs: number | undefined;
  firstClauseSynthStartedAtMs: number | undefined;
}

export interface ConsumeTurnTtsParams {
  readonly turnState: TtsTurnPlaybackState;
  readonly pendingClauses: EmittedSpeechClause[];
  readonly isLlmFinished: () => boolean;
  readonly waitForClause: () => Promise<void>;
  readonly outputHold?: () => Promise<void> | undefined;
  readonly isActive: () => boolean;
  readonly signal: AbortSignal;
  readonly onAudioStarted: () => void;
  readonly onTextDelta: (text: string) => void;
  readonly onAudioDelta: (pcm: Int16Array) => void;
  readonly onProviderError: (detail: string) => void;
}
