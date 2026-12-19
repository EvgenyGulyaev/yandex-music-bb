import type { StreamInfo, Track, WaveBatch, WaveFeedback } from "./types.ts";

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

export interface PlayerSnapshot {
  queue: Track[];
  index: number;
  current: Track | null;
  context: PlaybackContext;
  wave: WavePlaybackState | null;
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
  private pendingStream: { trackId: string; promise: Promise<StreamInfo> } | null = null;
  private readonly createAudio: () => AudioElementLike;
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
  private startedFeedbackGeneration = -1;

  constructor(options: PlayerOptions = {}) {
    this.createAudio = options.createAudio ?? browserAudio;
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
    this.startedFeedbackGeneration = -1;
    this.pendingStream = null;
    const hadSource = this.sourceTrackId !== null || this.sourceUrl !== null;
    this.sourceTrackId = null;
    this.sourceUrl = null;
    if (this.audio && hadSource) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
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
    this.emitStartedIfNeeded();
    this.setState({ isPlaying: true, isLoading: false, error: null });
  };

  private onPause = (): void => {
    if (!this.isCurrentSource()) return;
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
    void this.next(false);
  };

  private onError = (): void => {
    if (!this.isCurrentSource()) return;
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
    this.setState({
      queue,
      index: queueIndex,
      current,
      context,
      wave: context === "wave" ? wave : null,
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

  private startIndex(index: number): void {
    const track = this.state.queue[index];
    if (!track) return;
    this.selectionGeneration += 1;
    this.retryCount = 0;
    this.setState({
      index,
      current: track,
      currentTime: 0,
      duration: track.durationMs > 0 ? track.durationMs / 1000 : 0,
      isPreview: false,
      error: null,
      isLoading: true,
      isPlaying: false,
    });
    void this.loadCurrent();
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
      const audio = this.ensureAudio();
      if (!audio) return;
      this.sourceTrackId = track.id;
      this.sourceUrl = stream.url;
      audio.src = stream.url;
      audio.load();
      this.setState({ isPreview: stream.preview });
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise.then(
          () => {
            if (generation !== this.loadGeneration || this.state.current?.id !== track.id || this.sourceTrackId !== track.id || this.sourceUrl !== stream.url) return;
            this.emitStartedIfNeeded();
            this.setState({ isPlaying: !audio.paused, isLoading: false });
          },
          (error) => {
            if (generation !== this.loadGeneration || this.state.current?.id !== track.id || this.sourceTrackId !== track.id || this.sourceUrl !== stream.url) return;
            this.setState({ isPlaying: false, isLoading: false, error: playErrorMessage(error) });
          },
        );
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
    const audio = this.ensureAudio();
    if (!audio) return;
    if (!audio.src || this.sourceTrackId !== current.id || this.sourceUrl === null) {
      void this.loadCurrent();
      return;
    }
    const generation = this.loadGeneration;
    const trackId = current.id;
    const url = this.sourceUrl;
    const promise = audio.play();
    if (promise && typeof promise.then === "function") {
      promise.then(
        () => {
          if (generation !== this.loadGeneration || this.state.current?.id !== trackId || this.sourceTrackId !== trackId || this.sourceUrl !== url) return;
          this.emitStartedIfNeeded();
          this.setState({ isPlaying: !audio.paused, isLoading: false, error: null });
        },
        (error) => {
          if (generation !== this.loadGeneration || this.state.current?.id !== trackId || this.sourceTrackId !== trackId || this.sourceUrl !== url) return;
          this.setState({ isPlaying: false, isLoading: false, error: playErrorMessage(error) });
        },
      );
    }
  }

  pause(): void {
    this.audio?.pause();
    if (this.isCurrentSource()) this.setState({ isPlaying: false });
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
    if (context === "wave" && wave && this.transport?.nextWave) {
      if (this.loadingMore) return;
      const generation = this.queueGeneration;
      const sessionId = wave.sessionId;
      const requestId = ++this.waveRequestId;
      this.loadingMore = true;
      this.stopSource();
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
          this.startIndex(nextIndex);
        } else {
          this.stopSource();
          this.setState({
            isLoading: false,
            isPlaying: false,
            error: batch.terminated ? "Моя волна закончилась." : null,
          });
        }
      } catch (error) {
        if (requestId !== this.waveRequestId || generation !== this.queueGeneration) return;
        this.setState({ isLoading: false, isPlaying: false, error: messageOf(error) });
      } finally {
        if (requestId === this.waveRequestId) this.loadingMore = false;
      }
      return;
    }
    this.stopSource();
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
