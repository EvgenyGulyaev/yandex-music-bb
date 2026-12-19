export const EQ_FREQUENCIES = [60, 250, 1000, 4000, 12000] as const;
export const EQ_MAX_DB = 6;
export const EQ_SMOOTHING = 0.03;

export type EqPreset = "flat" | "bass" | "vocal" | "manual";

export const EQ_PRESETS: Record<Exclude<EqPreset, "manual">, readonly number[]> = {
  flat: [0, 0, 0, 0, 0],
  bass: [5, 3, 1, 0, 0],
  vocal: [-1, 0, 3, 2, 0],
};

export interface EqSnapshot {
  enabled: boolean;
  preset: EqPreset;
  bands: number[];
}

export function clampEqDb(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-EQ_MAX_DB, Math.min(EQ_MAX_DB, value));
}

export function presetBands(preset: Exclude<EqPreset, "manual">): number[] {
  return [...EQ_PRESETS[preset]];
}

export interface EqualizerLike {
  ensureGraph(): boolean;
  attach(audio: HTMLMediaElement): boolean;
  isAttachedTo(audio: unknown): boolean;
  setBands(bands: number[]): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}

export interface EqualizerOptions {
  createContext?: () => AudioContext;
}

export class Equalizer implements EqualizerLike {
  private readonly createContext: () => AudioContext;
  private context: AudioContext | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private sourceAudio: unknown = null;
  private filters: BiquadFilterNode[] = [];
  private bands = [0, 0, 0, 0, 0];
  private paused = false;

  constructor(options: EqualizerOptions = {}) {
    this.createContext = options.createContext ?? (() => new AudioContext());
  }

  setBands(bands: number[]): void {
    this.bands = EQ_FREQUENCIES.map((_, index) => clampEqDb(bands[index] ?? 0));
    if (!this.context) return;
    const time = this.context.currentTime;
    this.filters.forEach((filter, index) => {
      filter.gain.setTargetAtTime(this.bands[index] ?? 0, time, EQ_SMOOTHING);
    });
  }

  ensureGraph(): boolean {
    if (this.context) return true;
    let context: AudioContext;
    try {
      context = this.createContext();
    } catch {
      return false;
    }
    let filters: BiquadFilterNode[] = [];
    try {
      filters = EQ_FREQUENCIES.map((frequency, index) => {
        const filter = context.createBiquadFilter();
        filter.type = "peaking";
        filter.frequency.value = frequency;
        filter.Q.value = 1.1;
        filter.gain.value = this.bands[index] ?? 0;
        return filter;
      });
      for (let index = 0; index < filters.length - 1; index += 1) {
        filters[index]!.connect(filters[index + 1]!);
      }
      filters[filters.length - 1]!.connect(context.destination);
      this.context = context;
      this.filters = filters;
      return true;
    } catch {
      for (const filter of filters) filter.disconnect();
      void context.close().catch(() => undefined);
      return false;
    }
  }

  attach(audio: HTMLMediaElement): boolean {
    if (this.sourceAudio === audio && this.sourceNode) return true;
    if (!this.ensureGraph() || !this.context) return false;
    if (this.sourceNode) this.sourceNode.disconnect();
    try {
      const source = this.context.createMediaElementSource(audio);
      source.connect(this.filters[0]!);
      this.sourceNode = source;
      this.sourceAudio = audio;
      if (this.paused) this.suspendContext();
      return true;
    } catch {
      this.sourceNode = null;
      this.sourceAudio = null;
      return false;
    }
  }

  isAttachedTo(audio: unknown): boolean {
    return this.sourceNode !== null && this.sourceAudio === audio;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!this.context) return;
    if (paused) this.suspendContext();
    else this.resumeContext();
  }

  private suspendContext(): void {
    if (!this.context) return;
    void this.context.suspend().catch(() => undefined);
  }

  private resumeContext(): void {
    if (!this.context) return;
    void this.context.resume().catch(() => undefined);
  }

  dispose(): void {
    if (this.sourceNode) this.sourceNode.disconnect();
    this.sourceNode = null;
    this.sourceAudio = null;
    for (const filter of this.filters) filter.disconnect();
    this.filters = [];
    if (this.context) {
      const context = this.context;
      this.context = null;
      void context.close().catch(() => undefined);
    }
  }
}
