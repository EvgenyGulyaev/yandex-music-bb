import type { StreamInfo, Track, WaveBatch, WaveFeedback } from "./types.ts";
import { clampEqDb, EQ_FREQUENCIES, Equalizer, presetBands, type EqPreset, type EqSnapshot, type EqualizerLike } from "./equalizer.ts";

export interface AudioElementLike {
  src: string;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  readonly paused: boolean;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface PlayerTransport {
  resolveStream(trackId: string): Promise<StreamInfo>;
  nextWave?(sessionId: string, batchId: string | null, queue: string[]): Promise<WaveBatch>;
  waveFeedback?(feedback: WaveFeedback): Promise<boolean>;
}

export type PlaybackContext = "search" | "likes" | "playlist" | "wave" | null;

export interface WavePlaybackState {
  sessionId: string;
  batchId: string | null;
}

export type RepeatMode = "off" | "all" | "one";

export interface PlayerSnapshot {
  queue: Track[];
  index: number;
  current: Track | null;
  context: PlaybackContext;
  wave: WavePlaybackState | null;
  repeat: RepeatMode;
  isPlaying: boolean;
  isLoading: boolean;
  isPreview: boolean;
  error: string | null;
  currentTime: number;
  duration: number;
}

export interface PlayerProgress {
  currentTime: number;
  duration: number;
}

export interface PlayerVolume {
  volume: number;
  muted: boolean;
}

export interface PlayerOptions {
  createAudio?: () => AudioElementLike;
  createEqualizer?: () => EqualizerLike;
  transport?: PlayerTransport;
  now?: () => number;
}

const MAX_QUEUE_TRACKS = 100;
const WAVE_QUEUE_WINDOW = 50;

const initialState: PlayerSnapshot = {
  queue: [],
  index: -1,
  current: null,
  context: null,
  wave: null,
  repeat: "off",
  isPlaying: false,
  isLoading: false,
  isPreview: false,
  error: null,
  currentTime: 0,
  duration: 0,
};

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Не удалось воспроизвести трек.";
}

function playErrorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") {
    return "Браузер не разрешил воспроизведение. Нажмите «Играть» ещё раз.";
  }
  return messageOf(error);
}

function browserAudio(): AudioElementLike {
  if (typeof Audio === "undefined") {
    throw new Error("HTMLAudioElement недоступен в этой среде.");
  }
  return new Audio() as unknown as AudioElementLike;
}

export class Player {
  private state: PlayerSnapshot;
  private progressSnapshot: PlayerProgress = { currentTime: 0, duration: 0 };
  private progressCurrentTime = 0;
  private progressDuration = 0;
  private volumeState: PlayerVolume = { volume: 1, muted: false };
  private readonly listeners = new Set<() => void>();
  private readonly progressListeners = new Set<() => void>();
  private readonly volumeListeners = new Set<() => void>();
  private readonly eqListeners = new Set<() => void>();
  private eqSnapshot: EqSnapshot = { enabled: false, preset: "flat", bands: [0, 0, 0, 0, 0] };
  private pendingStream: { trackId: string; promise: Promise<StreamInfo> } | null = null;
  private readonly createAudio: () => AudioElementLike;
  private readonly createEqualizer: () => EqualizerLike;
  private equalizer: EqualizerLike | null = null;
  private transport?: PlayerTransport;
  private audio: AudioElementLike | null = null;
  private boundAudio: AudioElementLike | null = null;
  private attached = false;
  private loadGeneration = 0;
  private queueGeneration = 0;
  private selectionGeneration = 0;
  private waveRequestId = 0;
  private retryCount = 0;
  private loadingMore = false;
  private sourceTrackId: string | null = null;
  private sourceUrl: string | null = null;
  private sourceRegularUrl: string | null = null;
  private sourceEqUrl: string | null = null;
  private sourceUsingEq = false;
  private audioBoundToEq = false;
  private eqFallbackTrackId: string | null = null;
  private sourceGeneration = 0;
  private playGeneration = 0;
  private playIntent = false;
  private startedFeedbackGeneration = -1;

  constructor(options: PlayerOptions = {}) {
    this.createAudio = options.createAudio ?? browserAudio;
    this.createEqualizer = options.createEqualizer ?? (() => new Equalizer());
    this.transport = options.transport;
    this.state = { ...initialState };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): PlayerSnapshot => this.state;

  readonly subscribeProgress = (listener: () => void): (() => void) => {
    const wasEmpty = this.progressListeners.size === 0;
    this.progressListeners.add(listener);
    if (wasEmpty) this.syncProgressFromAudio();
    return () => this.progressListeners.delete(listener);
  };

  readonly getProgressSnapshot = (): PlayerProgress => {
    if (this.progressSnapshot.currentTime !== this.progressCurrentTime || this.progressSnapshot.duration !== this.progressDuration) {
      this.progressSnapshot = { currentTime: this.progressCurrentTime, duration: this.progressDuration };
    }
    return this.progressSnapshot;
  };

  readonly subscribeVolume = (listener: () => void): (() => void) => {
    this.volumeListeners.add(listener);
    return () => this.volumeListeners.delete(listener);
  };

  readonly getVolumeSnapshot = (): PlayerVolume => this.volumeState;

  readonly subscribeEq = (listener: () => void): (() => void) => {
    this.eqListeners.add(listener);
    return () => this.eqListeners.delete(listener);
  };

  readonly getEqSnapshot = (): EqSnapshot => this.eqSnapshot;

  cycleRepeat(): void {
    const current = this.state.repeat;
    let next: RepeatMode;
    if (this.state.context === "wave") {
      next = current === "one" ? "off" : "one";
    } else {
      next = current === "off" ? "all" : current === "all" ? "one" : "off";
    }
    this.setState({ repeat: next });
  }

  setEqEnabled(enabled: boolean): void {
    if (enabled === this.eqSnapshot.enabled) return;
    if (!enabled) {
      this.eqSnapshot = { ...this.eqSnapshot, enabled: false };
      this.emitEq();
      this.disableEqSource();
      return;
    }
    const audio = this.audio;
    const track = this.state.current;
    const hasSource = Boolean(audio && track && this.isCurrentSource());
    const eqUrl = this.sourceEqUrl;
    if (hasSource && !eqUrl) {
      this.equalizer?.setPaused(true);
      return;
    }
    const equalizer = this.ensureEqualizer();
    equalizer.setBands(this.eqSnapshot.bands);
    if (!equalizer.ensureGraph()) {
      equalizer.dispose();
      this.equalizer = null;
      return;
    }
    if (hasSource && audio) {
      if (track && this.eqFallbackTrackId === track.id) {
        this.eqFallbackTrackId = null;
        this.retryCount = 0;
      }
      if (!equalizer.attach(audio as unknown as HTMLMediaElement)) {
        equalizer.dispose();
        this.equalizer = null;
        return;
      }
      this.audioBoundToEq = true;
    }
    this.eqSnapshot = { ...this.eqSnapshot, enabled: true };
    this.emitEq();
    if (hasSource && audio && eqUrl) {
      if (this.sourceUsingEq && this.sourceUrl === eqUrl) {
        equalizer.setPaused(audio.paused);
      } else {
        this.switchSourceUrl(audio, eqUrl, true);
      }
    } else {
      equalizer.setPaused(true);
    }
  }

  setEqPreset(preset: EqPreset): void {
    if (preset === this.eqSnapshot.preset) return;
    const bands = preset === "manual" ? this.eqSnapshot.bands : presetBands(preset);
    this.eqSnapshot = { ...this.eqSnapshot, preset, bands };
    this.emitEq();
    this.equalizer?.setBands(bands);
  }

  setEqBand(index: number, db: number): void {
    if (index < 0 || index >= EQ_FREQUENCIES.length) return;
    const value = clampEqDb(db);
    if (this.eqSnapshot.bands[index] === value && this.eqSnapshot.preset === "manual") return;
    const bands = [...this.eqSnapshot.bands];
    bands[index] = value;
    this.eqSnapshot = { ...this.eqSnapshot, preset: "manual", bands };
    this.emitEq();
    this.equalizer?.setBands(bands);
  }

  private emitEq(): void {
    for (const listener of this.eqListeners) listener();
  }

  private ensureEqualizer(): EqualizerLike {
    if (!this.equalizer) this.equalizer = this.createEqualizer();
    return this.equalizer;
  }

  private disableEqState(): void {
    if (!this.eqSnapshot.enabled) return;
    this.eqSnapshot = { ...this.eqSnapshot, enabled: false };
    this.emitEq();
  }

  private disableEqSource(): void {
    const audio = this.audio;
    const regularUrl = this.sourceRegularUrl ?? this.sourceUrl;
    if (audio && this.isCurrentSource() && this.audioBoundToEq && regularUrl) {
      this.replaceAudioWithRegular(audio, regularUrl);
      return;
    }
    this.equalizer?.dispose();
    this.equalizer = null;
    this.audioBoundToEq = false;
  }

  private swapToCleanAudio(): AudioElementLike | null {
    const oldAudio = this.audio;
    if (oldAudio) {
      this.unbindAudio(oldAudio);
      oldAudio.pause();
      oldAudio.removeAttribute("src");
      oldAudio.load();
    }
    this.equalizer?.dispose();
    this.equalizer = null;
    this.audioBoundToEq = false;
    this.sourceGeneration += 1;
    this.playGeneration += 1;
    if (!this.attached) {
      this.audio = null;
      return null;
    }
    const nextAudio = this.createAudio();
    this.audio = nextAudio;
    this.bindAudio(nextAudio);
    return nextAudio;
  }

  private playSource(audio: AudioElementLike, trackId: string, url: string): void {
    const generation = this.loadGeneration;
    const sourceGeneration = this.sourceGeneration;
    const playGeneration = ++this.playGeneration;
    if (this.sourceUsingEq) this.equalizer?.setPaused(false);
    let promise: Promise<void>;
    try {
      promise = audio.play();
    } catch (error) {
      if (generation !== this.loadGeneration || sourceGeneration !== this.sourceGeneration || playGeneration !== this.playGeneration || this.audio !== audio) return;
      this.setState({ isPlaying: false, isLoading: false, error: playErrorMessage(error) });
      return;
    }
    if (!promise || typeof promise.then !== "function") return;
    promise.then(
      () => {
        if (generation !== this.loadGeneration || sourceGeneration !== this.sourceGeneration || playGeneration !== this.playGeneration || this.state.current?.id !== trackId || this.sourceTrackId !== trackId || this.sourceUrl !== url || this.audio !== audio) return;
        this.emitStartedIfNeeded();
        this.setState({ isPlaying: !audio.paused, isLoading: false, error: null });
      },
      (error) => {
        if (generation !== this.loadGeneration || sourceGeneration !== this.sourceGeneration || playGeneration !== this.playGeneration || this.state.current?.id !== trackId || this.sourceTrackId !== trackId || this.sourceUrl !== url || this.audio !== audio) return;
        if (this.fallbackFromEqError()) return;
        this.setState({ isPlaying: false, isLoading: false, error: playErrorMessage(error) });
      },
    );
  }

  private fallbackFromEqError(): boolean {
    if (this.retryCount >= 1 || !this.sourceUsingEq || !this.sourceRegularUrl) return false;
    this.retryCount += 1;
    const trackId = this.state.current?.id ?? null;
    if (trackId) this.eqFallbackTrackId = trackId;
    this.disableEqState();
    const audio = this.audio;
    const regularUrl = this.sourceRegularUrl;
    const position = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : this.progressCurrentTime;
    if (audio) this.replaceAudioWithRegular(audio, regularUrl, { position, shouldPlay: this.playIntent });
    return true;
  }

  private switchSourceUrl(audio: AudioElementLike, nextUrl: string, usingEq: boolean): void {
    const track = this.state.current;
    if (!track) return;
    const position = Number.isFinite(audio.currentTime) ? audio.currentTime : this.progressCurrentTime;
    const wasPlaying = !audio.paused;
    this.sourceUrl = nextUrl;
    this.sourceUsingEq = usingEq;
    this.sourceGeneration += 1;
    audio.src = nextUrl;
    audio.load();
    if (position > 0) audio.currentTime = position;
    this.setProgress({ currentTime: position });
    if (usingEq) this.equalizer?.setPaused(!wasPlaying);
    if (!wasPlaying) {
      this.setState({ isPlaying: false, isLoading: false, error: null });
      return;
    }
    this.playSource(audio, track.id, nextUrl);
  }

  private replaceAudioWithRegular(audio: AudioElementLike, regularUrl: string, options: { position?: number; shouldPlay?: boolean } = {}): void {
    const track = this.state.current;
    if (!track) return;
    const position = options.position ?? (Number.isFinite(audio.currentTime) ? audio.currentTime : this.progressCurrentTime);
    const shouldPlay = options.shouldPlay ?? !audio.paused;
    const nextAudio = this.swapToCleanAudio();
    if (!nextAudio) return;
    this.sourceUrl = regularUrl;
    this.sourceUsingEq = false;
    nextAudio.src = regularUrl;
    nextAudio.load();
    if (position > 0) nextAudio.currentTime = position;
    this.setProgress({ currentTime: position });
    this.setState({ error: null, isLoading: false, isPlaying: false });
    if (!shouldPlay) return;
    this.playSource(nextAudio, track.id, regularUrl);
  }

  setTransport(transport: PlayerTransport): void {
    this.transport = transport;
  }

  getSelectionGeneration(): number {
    return this.selectionGeneration;
  }

  private setState(patch: Partial<PlayerSnapshot>): void {
    const nextTime = patch.currentTime ?? this.progressCurrentTime;
    const nextDuration = patch.duration ?? this.progressDuration;
    let baseChanged = false;
    for (const key of Object.keys(patch) as Array<keyof PlayerSnapshot>) {
      if (key === "currentTime" || key === "duration") continue;
      if (!Object.is(this.state[key], patch[key])) {
        baseChanged = true;
        break;
      }
    }
    const progressChanged = nextTime !== this.progressCurrentTime || nextDuration !== this.progressDuration;
    if (!baseChanged && !progressChanged) return;
    if (baseChanged) {
      this.state = { ...this.state, ...patch };
    }
    if (progressChanged) {
      this.progressCurrentTime = nextTime;
      this.progressDuration = nextDuration;
      if (this.progressListeners.size > 0) {
        this.progressSnapshot = { currentTime: nextTime, duration: nextDuration };
      }
    }
    if (baseChanged) {
      for (const listener of this.listeners) listener();
    }
    if (progressChanged && this.progressListeners.size > 0) {
      for (const listener of this.progressListeners) listener();
    }
  }

  private setProgress(patch: Partial<PlayerProgress>): void {
    const currentTime = patch.currentTime ?? this.progressCurrentTime;
    const duration = patch.duration ?? this.progressDuration;
    if (currentTime === this.progressCurrentTime && duration === this.progressDuration) return;
    this.progressCurrentTime = currentTime;
    this.progressDuration = duration;
    if (this.progressListeners.size === 0) return;
    this.progressSnapshot = { currentTime, duration };
    for (const listener of this.progressListeners) listener();
  }

  private syncProgressFromAudio(): void {
    if (!this.audio || !this.isCurrentSource()) return;
    const currentTime = Number.isFinite(this.audio.currentTime) ? Math.max(0, Math.floor(this.audio.currentTime)) : 0;
    const duration = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : this.progressDuration;
    this.setProgress({ currentTime, duration });
  }

  private isCurrentSource(): boolean {
    return this.sourceTrackId !== null && this.sourceTrackId === this.state.current?.id;
  }

  private stopSource(): void {
    this.loadGeneration += 1;
    this.sourceGeneration += 1;
    this.playGeneration += 1;
    this.startedFeedbackGeneration = -1;
    this.pendingStream = null;
    const hadSource = this.sourceTrackId !== null || this.sourceUrl !== null;
    this.sourceTrackId = null;
    this.sourceUrl = null;
    this.sourceRegularUrl = null;
    this.sourceEqUrl = null;
    this.sourceUsingEq = false;
    if (this.audio && hadSource) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
    this.equalizer?.setPaused(true);
  }

  private invalidateQueueWork(): void {
    this.queueGeneration += 1;
    this.waveRequestId += 1;
    this.loadingMore = false;
  }

  private onTimeUpdate = (): void => {
    if (!this.isCurrentSource()) return;
    const time = this.audio && Number.isFinite(this.audio.currentTime) ? Math.max(0, Math.floor(this.audio.currentTime)) : 0;
    this.setProgress({ currentTime: time });
  };

  private onDurationChange = (): void => {
    if (!this.isCurrentSource()) return;
    const duration = this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : 0;
    if (duration > 0) this.setProgress({ duration });
  };

  private emitStartedIfNeeded(): void {
    const track = this.state.current;
    if (!track || !this.isCurrentSource()) return;
    if (this.startedFeedbackGeneration === this.loadGeneration) return;
    this.startedFeedbackGeneration = this.loadGeneration;
    this.emitFeedback("trackStarted", track, 0);
  }

  private onPlay = (): void => {
    if (!this.isCurrentSource()) return;
    if (this.audio?.paused) return;
    if (this.audio && this.equalizer?.isAttachedTo(this.audio)) this.equalizer.setPaused(false);
    this.emitStartedIfNeeded();
    this.setState({ isPlaying: true, isLoading: false, error: null });
  };

  private onPause = (): void => {
    if (!this.isCurrentSource()) return;
    if (this.audio && this.equalizer?.isAttachedTo(this.audio)) this.equalizer.setPaused(true);
    this.setState({ isPlaying: false });
  };

  private onWaiting = (): void => {
    if (!this.isCurrentSource()) return;
    this.setState({ isLoading: true });
  };

  private onCanPlay = (): void => {
    if (!this.isCurrentSource()) return;
    this.setState({ isLoading: false });
  };

  private onEnded = (): void => {
    if (!this.isCurrentSource()) return;
    const track = this.state.current;
    if (track) {
      const position = this.audio && Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : this.progressCurrentTime;
      this.emitFeedback("trackFinished", track, Math.max(0, position));
    }
    if (this.state.repeat === "one") {
      this.startedFeedbackGeneration = -1;
      this.seek(0);
      this.play();
      return;
    }
    void this.next(false);
  };

  private onError = (): void => {
    if (!this.isCurrentSource()) return;
    if (this.fallbackFromEqError()) return;
    if (this.retryCount < 1) {
      this.retryCount += 1;
      void this.loadCurrent();
      return;
    }
    this.setState({
      isPlaying: false,
      isLoading: false,
      error: "Не удалось воспроизвести трек. Ссылка устарела или трек недоступен.",
    });
  };

  private bindAudio(audio: AudioElementLike): void {
    if (this.boundAudio === audio) return;
    if (this.boundAudio) this.unbindAudio(this.boundAudio);
    this.boundAudio = audio;
    audio.volume = this.volumeState.volume;
    audio.muted = this.volumeState.muted;
    audio.addEventListener("timeupdate", this.onTimeUpdate);
    audio.addEventListener("durationchange", this.onDurationChange);
    audio.addEventListener("loadedmetadata", this.onDurationChange);
    audio.addEventListener("play", this.onPlay);
    audio.addEventListener("pause", this.onPause);
    audio.addEventListener("waiting", this.onWaiting);
    audio.addEventListener("canplay", this.onCanPlay);
    audio.addEventListener("ended", this.onEnded);
    audio.addEventListener("error", this.onError);
  }

  private unbindAudio(audio: AudioElementLike): void {
    audio.removeEventListener("timeupdate", this.onTimeUpdate);
    audio.removeEventListener("durationchange", this.onDurationChange);
    audio.removeEventListener("loadedmetadata", this.onDurationChange);
    audio.removeEventListener("play", this.onPlay);
    audio.removeEventListener("pause", this.onPause);
    audio.removeEventListener("waiting", this.onWaiting);
    audio.removeEventListener("canplay", this.onCanPlay);
    audio.removeEventListener("ended", this.onEnded);
    audio.removeEventListener("error", this.onError);
    if (this.boundAudio === audio) this.boundAudio = null;
  }

  private ensureAudio(): AudioElementLike | null {
    if (!this.attached) return null;
    if (!this.audio) this.audio = this.createAudio();
    this.bindAudio(this.audio);
    return this.audio;
  }

  attachAudio(): AudioElementLike | null {
    this.attached = true;
    if (this.audio) this.bindAudio(this.audio);
    return this.audio;
  }

  detachAudio(): void {
    if (!this.attached) return;
    this.invalidateQueueWork();
    this.stopSource();
    this.equalizer?.dispose();
    this.equalizer = null;
    this.playIntent = false;
    if (this.audio) this.unbindAudio(this.audio);
    this.attached = false;
    this.setState({ isPlaying: false, isLoading: false });
  }

  private emitFeedback(type: WaveFeedback["type"], track: Track, positionSeconds: number): void {
    const { context, wave } = this.state;
    const transport = this.transport;
    if (context !== "wave" || !wave || !transport?.waveFeedback) return;
    const feedback: WaveFeedback = {
      sessionId: wave.sessionId,
      type,
      trackId: track.id,
      batchId: wave.batchId,
    };
    if (type === "trackFinished" || type === "skip") {
      feedback.totalPlayedSeconds = Math.max(0, positionSeconds);
    }
    void transport.waveFeedback(feedback).catch(() => false);
  }

  playNow(tracks: Track[], index = 0, context: PlaybackContext = null, wave: WavePlaybackState | null = null): void {
    const all = tracks.filter(Boolean);
    if (all.length === 0) return;
    const safeIndex = Math.max(0, Math.min(index, all.length - 1));
    const start = Math.max(0, Math.min(safeIndex, all.length - MAX_QUEUE_TRACKS));
    const queue = all.length > MAX_QUEUE_TRACKS ? all.slice(start, start + MAX_QUEUE_TRACKS) : all;
    const queueIndex = safeIndex - start;
    const current = queue[queueIndex]!;
    this.selectionGeneration += 1;
    this.invalidateQueueWork();
    this.retryCount = 0;
    this.playIntent = true;
    this.eqFallbackTrackId = null;
    this.setState({
      queue,
      index: queueIndex,
      current,
      context,
      wave: context === "wave" ? wave : null,
      repeat: context === "wave" && this.state.repeat === "all" ? "off" : this.state.repeat,
      currentTime: 0,
      duration: current.durationMs > 0 ? current.durationMs / 1000 : 0,
      isPreview: false,
      error: null,
      isLoading: true,
      isPlaying: false,
    });
    void this.loadCurrent();
  }

  enqueue(track: Track): void {
    if (!this.state.current) {
      this.playNow([track], 0, "search");
      return;
    }
    if (this.state.queue.some((item) => item.id === track.id)) return;
    const queue = [...this.state.queue, track].slice(-MAX_QUEUE_TRACKS);
    const dropped = this.state.queue.length + 1 - queue.length;
    this.setState({ queue, index: Math.max(0, this.state.index - dropped) });
  }

  clearQueue(): void {
    this.selectionGeneration += 1;
    this.invalidateQueueWork();
    this.stopSource();
    this.retryCount = 0;
    this.playIntent = false;
    this.eqFallbackTrackId = null;
    this.setState({
      queue: [],
      index: -1,
      current: null,
      context: null,
      wave: null,
      isPlaying: false,
      isLoading: false,
      isPreview: false,
      error: null,
      currentTime: 0,
      duration: 0,
    });
  }

  private startIndex(index: number, autoplay = true): void {
    const track = this.state.queue[index];
    if (!track) return;
    this.selectionGeneration += 1;
    this.retryCount = 0;
    this.playIntent = autoplay;
    this.eqFallbackTrackId = null;
    this.setState({
      index,
      current: track,
      currentTime: 0,
      duration: track.durationMs > 0 ? track.durationMs / 1000 : 0,
      isPreview: false,
      error: null,
      isLoading: autoplay,
      isPlaying: false,
    });
    if (autoplay) void this.loadCurrent();
  }

  private async loadCurrent(): Promise<void> {
    const track = this.state.current;
    if (!track) return;
    if (this.pendingStream?.trackId === track.id) return;
    this.stopSource();
    const generation = this.loadGeneration;
    const transport = this.transport;
    if (!transport) {
      this.setState({ isLoading: false, error: "Плеер ещё не готов. Попробуйте ещё раз." });
      return;
    }
    this.setState({ isLoading: true, error: null });
    let promise: Promise<StreamInfo> | null = null;
    try {
      promise = transport.resolveStream(track.id);
      this.pendingStream = { trackId: track.id, promise };
      const stream = await promise;
      if (this.pendingStream?.promise === promise) this.pendingStream = null;
      if (generation !== this.loadGeneration || this.state.current?.id !== track.id || !this.attached) return;
      let audio = this.ensureAudio();
      if (!audio) return;
      const eqUrl = typeof stream.eqUrl === "string" && stream.eqUrl ? stream.eqUrl : null;
      const fallbackTrack = this.eqFallbackTrackId === track.id;
      this.sourceRegularUrl = stream.url;
      this.sourceEqUrl = eqUrl;
      if (this.eqSnapshot.enabled && (!eqUrl || fallbackTrack)) this.disableEqState();
      let chosenUrl = stream.url;
      let usingEq = false;
      if (this.eqSnapshot.enabled && eqUrl && !fallbackTrack) {
        if (this.audioBoundToEq && (!this.equalizer || !this.equalizer.isAttachedTo(audio))) {
          const clean = this.swapToCleanAudio();
          if (!clean) return;
          audio = clean;
        }
        const equalizer = this.ensureEqualizer();
        equalizer.setBands(this.eqSnapshot.bands);
        if (equalizer.attach(audio as unknown as HTMLMediaElement)) {
          this.audioBoundToEq = true;
          chosenUrl = eqUrl;
          usingEq = true;
        } else {
          equalizer.dispose();
          this.equalizer = null;
          this.audioBoundToEq = false;
          this.disableEqState();
        }
      } else if (this.audioBoundToEq) {
        const clean = this.swapToCleanAudio();
        if (!clean) return;
        audio = clean;
      }
      this.sourceTrackId = track.id;
      this.sourceUrl = chosenUrl;
      this.sourceUsingEq = usingEq;
      this.sourceGeneration += 1;
      audio.src = chosenUrl;
      audio.load();
      this.setState({ isPreview: stream.preview });
      if (usingEq) this.equalizer?.setPaused(!this.playIntent);
      if (this.playIntent) {
        this.playSource(audio, track.id, chosenUrl);
      } else {
        this.setState({ isLoading: false, isPlaying: false });
      }
    } catch (error) {
      if (promise && this.pendingStream?.promise === promise) this.pendingStream = null;
      if (generation !== this.loadGeneration || this.state.current?.id !== track.id) return;
      this.setState({ isPlaying: false, isLoading: false, error: messageOf(error) });
    }
  }

  play(): void {
    const current = this.state.current;
    if (!current) return;
    this.playIntent = true;
    if (this.loadingMore) return;
    const audio = this.ensureAudio();
    if (!audio) return;
    if (!audio.src || this.sourceTrackId !== current.id || this.sourceUrl === null) {
      void this.loadCurrent();
      return;
    }
    this.playSource(audio, current.id, this.sourceUrl);
  }

  pause(): void {
    if (!this.playIntent && !this.state.isPlaying) return;
    this.playIntent = false;
    this.playGeneration += 1;
    this.audio?.pause();
    if (this.isCurrentSource()) {
      this.equalizer?.setPaused(true);
      this.setState({ isPlaying: false });
    }
  }

  toggle(): void {
    if (this.state.isPlaying) this.pause();
    else this.play();
  }

  async next(manual = true): Promise<void> {
    const { index, queue, current, context, wave } = this.state;
    this.selectionGeneration += 1;
    if (manual && current) {
      const position = this.audio && Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : this.progressCurrentTime;
      this.emitFeedback("skip", current, Math.max(0, position));
    }
    if (index + 1 < queue.length) {
      this.startIndex(index + 1);
      return;
    }
    if (this.state.repeat === "all" && context !== "wave" && queue.length > 0) {
      this.startIndex(0);
      return;
    }
    if (context === "wave" && wave && this.transport?.nextWave) {
      if (this.loadingMore) return;
      const generation = this.queueGeneration;
      const sessionId = wave.sessionId;
      const requestId = ++this.waveRequestId;
      this.loadingMore = true;
      this.stopSource();
      this.playIntent = true;
      this.setState({ isLoading: true, isPlaying: false, error: null });
      try {
        const queueIds = queue.slice(-WAVE_QUEUE_WINDOW).map((track) => track.id);
        const batch = await this.transport.nextWave(sessionId, wave.batchId, queueIds);
        if (requestId !== this.waveRequestId || generation !== this.queueGeneration || this.state.wave?.sessionId !== sessionId) return;
        if (batch.tracks.length > 0) {
          const combined = [...this.state.queue, ...batch.tracks];
          const dropped = Math.max(0, combined.length - MAX_QUEUE_TRACKS);
          const nextQueue = combined.slice(dropped);
          const nextIndex = this.state.queue.length - dropped;
          this.setState({
            queue: nextQueue,
            wave: { sessionId: batch.sessionId, batchId: batch.batchId },
            isLoading: false,
          });
          this.startIndex(nextIndex, this.playIntent);
        } else {
          this.stopSource();
          this.playIntent = false;
          this.setState({
            isLoading: false,
            isPlaying: false,
            error: batch.terminated ? "Моя волна закончилась." : null,
          });
        }
      } catch (error) {
        if (requestId !== this.waveRequestId || generation !== this.queueGeneration) return;
        this.playIntent = false;
        this.setState({ isLoading: false, isPlaying: false, error: messageOf(error) });
      } finally {
        if (requestId === this.waveRequestId) this.loadingMore = false;
      }
      return;
    }
    this.stopSource();
    this.playIntent = false;
    this.setState({ isPlaying: false, isLoading: false });
  }

  prev(): void {
    this.selectionGeneration += 1;
    this.waveRequestId += 1;
    this.loadingMore = false;
    const { index } = this.state;
    const position = this.audio && this.isCurrentSource() && Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : this.progressCurrentTime;
    if (position > 3 || index <= 0) {
      if (this.state.isLoading) this.setState({ isLoading: false });
      this.seek(0);
      return;
    }
    this.startIndex(index - 1);
  }

  seek(seconds: number): void {
    const duration = this.progressDuration;
    const target = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds);
    if (this.audio && this.isCurrentSource()) this.audio.currentTime = target;
    this.setProgress({ currentTime: target });
  }

  setVolume(volume: number): void {
    const value = Math.max(0, Math.min(1, volume));
    if (value === this.volumeState.volume) return;
    if (this.audio) this.audio.volume = value;
    this.volumeState = { ...this.volumeState, volume: value };
    for (const listener of this.volumeListeners) listener();
  }

  toggleMute(): void {
    const muted = !this.volumeState.muted;
    if (this.audio) this.audio.muted = muted;
    this.volumeState = { ...this.volumeState, muted };
    for (const listener of this.volumeListeners) listener();
  }
}

let sharedPlayer: Player | null = null;

export function getSharedPlayer(): Player {
  if (!sharedPlayer) sharedPlayer = new Player();
  return sharedPlayer;
}
