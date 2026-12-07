/** Speaker roles forwarded by the offline Voice Companion worker. */
export type CompanionLocalTtsSpeakerRole =
  | "another_me"
  | "podcast_host"
  | "co_host";

/** One loopback synthesis request forwarded from Voice Companion to a Local Computer. */
export interface CompanionLocalTtsRequest {
  readonly input: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speakerRole?: CompanionLocalTtsSpeakerRole;
  readonly speed?: number;
  readonly language?: string;
  readonly signal?: AbortSignal;
}

/** Synthesized WAV payload returned by the connected Computer's local TTS runtime. */
export interface CompanionLocalTtsResult {
  readonly audioWavBase64: string;
  readonly contentType: string;
  readonly sampleRate: number;
  readonly durationSeconds: number;
  readonly model: string;
  readonly voice: string;
}

/** Seam connecting the Agent role's RunnerGateway to the Voice role's Companion TTS relay. */
export type CompanionLocalTtsSynthesizer = (
  request: CompanionLocalTtsRequest,
) => Promise<CompanionLocalTtsResult>;

/** Raised when no online Computer has a ready local TTS model or synthesis cannot run. */
export class CompanionLocalTtsUnavailableError extends Error {
  constructor(
    message: string,
    readonly code: string = "local_tts_not_ready",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CompanionLocalTtsUnavailableError";
  }
}
