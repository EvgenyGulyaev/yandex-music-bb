import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server.ts";
import type { AccountInfo, PlaylistSummary, Track } from "./types.ts";
import { getSharedPlayer, type Player, type RepeatMode } from "./player.ts";
import { bindMediaSession } from "./media-session.ts";
import { EQ_FREQUENCIES, type EqPreset } from "./equalizer.ts";
import { accountIdentity, LatestGeneration } from "./latest.ts";
import { Icon, YandexMusicLogo } from "@/components/ui/icon";
import "./app.css";

const DEVICE_URL = "https://ya.ru/device";

interface AuthStartResult {
  attemptId: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
}

interface AuthPollResult {
  status: "pending" | "success" | "expired" | "denied" | "cancelled";
  intervalMs: number;
}

type AuthFlow =
  | { kind: "closed" }
  | { kind: "starting" }
  | { kind: "waiting"; attempt: AuthStartResult }
  | { kind: "error"; message: string; retry: "auth" | "logout" }
  | { kind: "logout" }
  | { kind: "loggingOut" };

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Что-то пошло не так. Попробуйте ещё раз.";
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${rest.toString().padStart(2, "0")}`;
}

function usePlayerTransport(): void {
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    getSharedPlayer().setTransport({
      resolveStream: (trackId) => rpc.call("stream", { trackId }),
      nextWave: (sessionId, batchId, queue) => rpc.call("wave_next", { sessionId, batchId, queue }),
      waveFeedback: (feedback) => rpc.call("wave_feedback", feedback).then((result) => result.ok),
    });
  }, [rpc]);
}

let likedIdsCache: { accountKey: string; ids: Set<string> } | null = null;
let likedIdsCacheEpoch = 0;

function readLikedIdsCache(accountKey: string): Set<string> | null {
  return likedIdsCache?.accountKey === accountKey ? likedIdsCache.ids : null;
}

function writeLikedIdsCache(accountKey: string, ids: Set<string>, epoch = likedIdsCacheEpoch): void {
  if (epoch !== likedIdsCacheEpoch) return;
  likedIdsCache = { accountKey, ids };
}

function clearLikedIdsCache(): void {
  likedIdsCache = null;
  likedIdsCacheEpoch += 1;
}

function updateLikedIdSet(previous: Set<string>, id: string, liked: boolean): Set<string> {
  if (!liked) {
    if (!previous.has(id)) return previous;
    const updated = new Set(previous);
    updated.delete(id);
    return updated;
  }
  const updated = new Set<string>([id]);
  for (const existing of previous) {
    if (existing !== id) updated.add(existing);
  }
  return updated;
}

function firstLikedIds(ids: Set<string>, limit = 100): string[] {
  const result: string[] = [];
  for (const id of ids) {
    if (result.length >= limit) break;
    result.push(id);
  }
  return result;
}

function PlayerOverlay() {
  usePlayerTransport();
  useRealtime("settings-changed", () => {
    clearLikedIdsCache();
    getSharedPlayer().clearQueue();
  });
  useEffect(() => {
    const player = getSharedPlayer();
    player.attachAudio();
    const releaseMediaSession = bindMediaSession(player);
    return () => {
      releaseMediaSession();
      player.detachAudio();
    };
  }, []);
  return null;
}

function Cover({ url, size = "sm" }: { url: string | null; size?: "sm" | "md" }) {
  return (
    <span className={`ym-cover ym-cover-${size}`} aria-hidden="true">
      {url ? (
        <img src={url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} />
      ) : (
        <Icon name="Music" className="ym-cover-fallback" />
      )}
    </span>
  );
}

function LikeButton({
  active,
  canLike,
  onToggle,
  title,
}: {
  active: boolean;
  canLike: boolean;
  onToggle: () => void;
  title: string;
}) {
  return (
    <button
      type="button"
      className="ym-icon-button ym-like"
      data-active={active}
      aria-label={active ? `Убрать из любимых: ${title}` : `В любимые: ${title}`}
      aria-pressed={active}
      title={canLike ? (active ? "Убрать из любимых" : "В любимые") : "Войдите, чтобы добавлять треки в любимые"}
      disabled={!canLike}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <Icon name={active ? "HeartFilled" : "Heart"} className="ym-icon-sm" />
    </button>
  );
}

const TrackRow = memo(function TrackRow({
  track,
  index,
  active,
  liked,
  canLike,
  onPlay,
  onToggleLike,
}: {
  track: Track;
  index: number;
  active: boolean;
  liked: boolean;
  canLike: boolean;
  onPlay: (index: number) => void;
  onToggleLike: (track: Track) => void;
}) {
  return (
    <li className="ym-track-row" data-active={active}>
      <button type="button" className="ym-track-main" onClick={() => onPlay(index)} title={`${track.title} — ${track.artists}`}>
        <Cover url={track.coverUrl} />
        <span className="ym-track-text">
          <span className="ym-track-title">{track.title}</span>
          <span className="ym-track-artist">{track.artists}</span>
        </span>
        {active ? <Icon name="Volume2" className="ym-icon-sm ym-playing-mark" /> : null}
      </button>
      <LikeButton active={liked} canLike={canLike} onToggle={() => onToggleLike(track)} title={`${track.title} — ${track.artists}`} />
    </li>
  );
});

const TrackList = memo(function TrackList({
  player,
  tracks,
  context,
  activeId,
  likedIds,
  likedAll = false,
  canLike,
  onToggleLike,
}: {
  player: Player;
  tracks: Track[];
  context: "search" | "likes" | "playlist";
  activeId: string | null;
  likedIds: Set<string>;
  likedAll?: boolean;
  canLike: boolean;
  onToggleLike: (track: Track) => void;
}) {
  const handlePlay = useCallback((index: number) => player.playNow(tracks, index, context), [context, player, tracks]);
  return (
    <ul className="ym-list">
      {tracks.map((track, index) => (
        <TrackRow
          key={track.id}
          track={track}
          index={index}
          active={activeId === track.id}
          liked={likedAll || likedIds.has(track.id)}
          canLike={canLike}
          onPlay={handlePlay}
          onToggleLike={onToggleLike}
        />
      ))}
    </ul>
  );
});

function RepeatButton({ player, repeat }: { player: Player; repeat: RepeatMode }) {
  const title = repeat === "one" ? "Повтор текущего трека" : repeat === "all" ? "Повтор всех треков" : "Повтор выключен";
  return (
    <button
      type="button"
      className="ym-icon-button ym-repeat-button"
      data-active={repeat !== "off"}
      aria-label={title}
      aria-pressed={repeat !== "off"}
      title={title}
      onClick={() => player.cycleRepeat()}
    >
      <Icon name={repeat === "one" ? "repeat_one_xs" : "repeat_xs"} className="ym-icon-sm" />
    </button>
  );
}

function EqButton({ player, open, onToggle }: { player: Player; open: boolean; onToggle: () => void }) {
  const eq = useSyncExternalStore(player.subscribeEq, player.getEqSnapshot, player.getEqSnapshot);
  const title = eq.enabled ? "Эквалайзер включён" : "Эквалайзер";
  return (
    <button
      type="button"
      className="ym-icon-button ym-eq-button"
      data-active={eq.enabled}
      aria-label={title}
      aria-expanded={open}
      aria-controls="ym-eq-panel"
      title={title}
      onClick={onToggle}
    >
      <Icon name="SlidersVertical" className="ym-icon-sm" />
    </button>
  );
}

const EQ_PRESETS_UI: Array<{ id: Exclude<EqPreset, "manual">; label: string }> = [
  { id: "flat", label: "Ровно" },
  { id: "bass", label: "Бас" },
  { id: "vocal", label: "Вокал" },
];

function formatEqDb(value: number): string {
  const normalized = Math.abs(value) < 0.05 ? 0 : value;
  return `${normalized > 0 ? "+" : ""}${Number.isInteger(normalized) ? normalized : normalized.toFixed(1)}`;
}

function EqPanel({ player }: { player: Player }) {
  const eq = useSyncExternalStore(player.subscribeEq, player.getEqSnapshot, player.getEqSnapshot);
  return (
    <div className="ym-eq" id="ym-eq-panel" role="region" aria-label="Эквалайзер">
      <div className="ym-eq-head">
        <span className="ym-eq-title">Эквалайзер</span>
        <button
          type="button"
          className="ym-eq-switch"
          role="switch"
          aria-checked={eq.enabled}
          aria-label="Включить эквалайзер"
          data-active={eq.enabled}
          onClick={() => player.setEqEnabled(!eq.enabled)}
        >
          {eq.enabled ? "Вкл" : "Выкл"}
        </button>
      </div>
      <div className="ym-eq-presets" role="group" aria-label="Пресеты эквалайзера">
        {EQ_PRESETS_UI.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="ym-eq-preset"
            data-active={eq.preset === preset.id}
            aria-pressed={eq.preset === preset.id}
            onClick={() => player.setEqPreset(preset.id)}
          >
            {preset.label}
          </button>
        ))}
        <span className="ym-eq-preset ym-eq-manual" data-active={eq.preset === "manual"}>Ручной</span>
      </div>
      <div className="ym-eq-bands">
        {EQ_FREQUENCIES.map((frequency, index) => {
          const value = eq.bands[index] ?? 0;
          return (
            <label key={frequency} className="ym-eq-band">
              <span className="ym-eq-freq">{frequency >= 1000 ? `${frequency / 1000}k` : frequency}</span>
              <input
                className="ym-range ym-eq-range"
                type="range"
                min={-6}
                max={6}
                step={0.5}
                value={value}
                aria-label={`Полоса ${frequency} Гц`}
                onChange={(event) => player.setEqBand(index, Number(event.target.value))}
              />
              <span className="ym-eq-value">{formatEqDb(value)}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function NowPlaying({ player, liked, canLike, onToggleLike }: {
  player: Player;
  liked: boolean;
  canLike: boolean;
  onToggleLike: (track: Track) => void;
}) {
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot, player.getSnapshot);
  const [eqOpen, setEqOpen] = useState(false);
  const track = state.current;
  if (!track) {
    return (
      <div className="ym-now ym-now-empty">
        <span className="ym-now-placeholder">
          <Icon name="Music" className="ym-icon-md" />
        </span>
        <div className="ym-now-empty-text">
          <strong>Тишина</strong>
          <span>Выберите трек ниже</span>
        </div>
      </div>
    );
  }
  return (
    <div className="ym-now">
      <div className="ym-now-top">
        <Cover url={track.coverUrl} size="md" />
        <div className="ym-now-meta">
          <div className="ym-now-title-line">
            <strong className="ym-now-title" title={track.title}>{track.title}</strong>
            <LikeButton active={liked} canLike={canLike} onToggle={() => onToggleLike(track)} title={`${track.title} — ${track.artists}`} />
          </div>
          <div className="ym-now-subline">
            <span className="ym-now-artist" title={track.artists}>{track.artists}</span>
          </div>
        </div>
      </div>
      <PlaybackProgress key={track.id} player={player} fallbackDuration={track.durationMs / 1000} />
      {state.error ? <p className="ym-error" role="alert">{state.error}</p> : null}
      <div className="ym-controls">
        <button type="button" className="ym-icon-button" aria-label="Предыдущий трек" title="Предыдущий" onClick={() => player.prev()}>
          <Icon name="SkipBack" className="ym-icon-md" />
        </button>
        <button
          type="button"
          className="ym-play-button"
          aria-label={state.isLoading ? "Загрузка…" : state.isPlaying ? "Пауза" : "Играть"}
          title={state.isLoading ? "Загрузка…" : state.isPlaying ? "Пауза" : "Играть"}
          onClick={() => player.toggle()}
        >
          <Icon name={state.isLoading ? "LoaderCircle" : state.isPlaying ? "Pause" : "Play"} className="ym-icon-md" />
        </button>
        <button type="button" className="ym-icon-button" aria-label="Следующий трек" title="Следующий" onClick={() => void player.next()}>
          <Icon name="SkipForward" className="ym-icon-md" />
        </button>
        <RepeatButton player={player} repeat={state.repeat} />
        <EqButton player={player} open={eqOpen} onToggle={() => setEqOpen((value) => !value)} />
        <span className="ym-controls-spacer" />
        <VolumeControls player={player} />
      </div>
      {eqOpen ? <EqPanel player={player} /> : null}
    </div>
  );
}

function VolumeControls({ player }: { player: Player }) {
  const volume = useSyncExternalStore(player.subscribeVolume, player.getVolumeSnapshot, player.getVolumeSnapshot);
  return (
    <>
      <button type="button" className="ym-icon-button" aria-label={volume.muted ? "Включить звук" : "Выключить звук"} title={volume.muted ? "Включить звук" : "Выключить звук"} onClick={() => player.toggleMute()}>
        <Icon name={volume.muted ? "VolumeX" : "Volume2"} className="ym-icon-sm" />
      </button>
      <input
        className="ym-range ym-volume"
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={volume.muted ? 0 : volume.volume}
        aria-label="Громкость"
        onChange={(event) => {
          if (volume.muted) player.toggleMute();
          player.setVolume(Number(event.target.value));
        }}
      />
    </>
  );
}

function PlaybackProgress({ player, fallbackDuration }: { player: Player; fallbackDuration: number }) {
  const progress = useSyncExternalStore(player.subscribeProgress, player.getProgressSnapshot, player.getProgressSnapshot);
  const [pendingSeek, setPendingSeek] = useState<number | null>(null);
  const pendingRef = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const duration = progress.duration > 0 ? progress.duration : fallbackDuration;
  const max = duration > 0 ? duration : 1;
  const value = Math.max(0, Math.min(pendingSeek ?? progress.currentTime, max));
  const finishSeek = useCallback(() => {
    draggingRef.current = false;
    const next = pendingRef.current;
    if (next === null) return;
    pendingRef.current = null;
    setPendingSeek(null);
    player.seek(next);
  }, [player]);
  const cancelSeek = useCallback(() => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    pendingRef.current = null;
    setPendingSeek(null);
  }, []);
  return (
    <div className="ym-progress">
      <input
        className="ym-range"
        type="range"
        min={0}
        max={max}
        step={0.1}
        value={value}
        aria-label="Позиция воспроизведения"
        onPointerDown={() => {
          draggingRef.current = true;
        }}
        onPointerUp={finishSeek}
        onPointerCancel={cancelSeek}
        onLostPointerCapture={cancelSeek}
        onChange={(event) => {
          const next = Number(event.target.value);
          if (draggingRef.current) {
            pendingRef.current = next;
            setPendingSeek(next);
            return;
          }
          player.seek(next);
        }}
      />
      <div className="ym-times">
        <span>{formatTime(value)}</span>
        <span>{formatTime(duration)}</span>
      </div>
    </div>
  );
}

const Queue = memo(function Queue({ player, open, onToggle }: { player: Player; open: boolean; onToggle: () => void }) {
  const queue = useSyncExternalStore(player.subscribe, () => player.getSnapshot().queue);
  const index = useSyncExternalStore(player.subscribe, () => player.getSnapshot().index);
  const context = useSyncExternalStore(player.subscribe, () => player.getSnapshot().context);
  const wave = useSyncExternalStore(player.subscribe, () => player.getSnapshot().wave);
  if (queue.length === 0) return null;
  return (
    <div className="ym-queue">
      <div className="ym-queue-head">
        <button type="button" className="ym-queue-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name="PlayQueue" className="ym-icon-xs" />
          <span>Очередь</span>
          <span className="ym-muted">{index + 1} / {queue.length}</span>
          <Icon name="ChevronDown" className="ym-icon-xs ym-chevron" />
        </button>
        {open ? <button type="button" className="ym-link-button" onClick={() => player.clearQueue()}>Очистить</button> : null}
      </div>
      {open ? (
        <div className="ym-queue-list">
          {queue.map((track, rowIndex) => (
            <button
              type="button"
              key={`${track.id}-${rowIndex}`}
              className="ym-queue-row"
              data-active={rowIndex === index}
              title={`${track.title} — ${track.artists}`}
              onClick={() => player.playNow(queue, rowIndex, context, wave)}
            >
              <span className="ym-queue-index">{rowIndex === index ? <Icon name="Volume2" className="ym-icon-xs" /> : rowIndex + 1}</span>
              <span className="ym-queue-title">{track.title}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
});

const PlaylistRow = memo(function PlaylistRow({ playlist, loading, onOpen }: { playlist: PlaylistSummary; loading: boolean; onOpen: (playlist: PlaylistSummary) => void }) {
  return (
    <li>
      <button type="button" className="ym-playlist-row" onClick={() => onOpen(playlist)} disabled={loading}>
        <Cover url={playlist.coverUrl} />
        <span className="ym-track-text">
          <span className="ym-track-title">{playlist.title}</span>
          <span className="ym-track-artist">{loading ? "Загрузка…" : `${playlist.trackCount} треков`}</span>
        </span>
        <Icon name="ChevronRight" className="ym-icon-sm ym-muted" />
      </button>
    </li>
  );
});

const PlaylistList = memo(function PlaylistList({ playlists, playlistLoading, onOpen }: { playlists: PlaylistSummary[]; playlistLoading: string | null; onOpen: (playlist: PlaylistSummary) => void }) {
  return (
    <ul className="ym-list">
      {playlists.map((playlist) => (
        <PlaylistRow key={playlist.id} playlist={playlist} loading={playlistLoading === playlist.id} onOpen={onOpen} />
      ))}
    </ul>
  );
});

type Tab = "search" | "likes" | "playlists" | "wave";

function MusicPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const player = useMemo(() => getSharedPlayer(), []);
  const currentTrack = useSyncExternalStore(player.subscribe, () => player.getSnapshot().current);
  const playbackContext = useSyncExternalStore(player.subscribe, () => player.getSnapshot().context);
  const activeId = currentTrack?.id ?? null;

  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("search");
  const [queueOpen, setQueueOpen] = useState(false);

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [likedTracks, setLikedTracks] = useState<Track[] | null>(null);
  const [likedIds, setLikedIds] = useState<Set<string>>(() => new Set());
  const [likedIdsLoaded, setLikedIdsLoaded] = useState(false);
  const [likesError, setLikesError] = useState<string | null>(null);

  const [playlists, setPlaylists] = useState<PlaylistSummary[] | null>(null);
  const [playlistsError, setPlaylistsError] = useState<string | null>(null);
  const [playlistLoading, setPlaylistLoading] = useState<string | null>(null);
  const [selectedPlaylist, setSelectedPlaylist] = useState<{ summary: PlaylistSummary; tracks: Track[] } | null>(null);

  const [waveLoading, setWaveLoading] = useState(false);
  const [waveError, setWaveError] = useState<string | null>(null);

  const [authFlow, setAuthFlow] = useState<AuthFlow>({ kind: "closed" });
  const [authRemainingMs, setAuthRemainingMs] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const authAttemptRef = useRef<string | null>(null);
  const authGenerationRef = useRef(0);
  const authCodeRef = useRef<HTMLElement | null>(null);
  const searchCompletedQueryRef = useRef<string | null>(null);

  const accountRequests = useRef(new LatestGeneration()).current;
  const likesRequests = useRef(new LatestGeneration()).current;
  const playlistsRequests = useRef(new LatestGeneration()).current;
  const playlistTracksRequests = useRef(new LatestGeneration()).current;
  const waveStartRequests = useRef(new LatestGeneration()).current;
  const likedIdsRef = useRef<Set<string>>(new Set());
  const likedIdsKnownRef = useRef(false);
  const aliveRef = useRef(true);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const refreshAccountRef = useRef<() => Promise<void>>(async () => {});
  const accountKey = accountIdentity(account);
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      accountRequests.invalidate();
      likesRequests.invalidate();
      playlistsRequests.invalidate();
      playlistTracksRequests.invalidate();
      waveStartRequests.invalidate();
      const attemptId = authAttemptRef.current;
      authAttemptRef.current = null;
      authGenerationRef.current += 1;
      if (attemptId) void rpcRef.current.call("auth_cancel", { attemptId }).catch(() => null);
    };
  }, [accountRequests, likesRequests, playlistsRequests, playlistTracksRequests, waveStartRequests]);

  const dismissAuth = useCallback(() => {
    authAttemptRef.current = null;
    authGenerationRef.current += 1;
    setAuthFlow({ kind: "closed" });
    setAuthRemainingMs(0);
    setCopyState("idle");
  }, []);

  const cancelAuth = useCallback(async () => {
    const attemptId = authAttemptRef.current;
    dismissAuth();
    if (!attemptId) return;
    try {
      const result = await rpcRef.current.call("auth_cancel", { attemptId });
      if (!aliveRef.current) return;
      if (!result.ok) {
        await refreshAccountRef.current();
        if (aliveRef.current) setNotice("Вход уже завершён. Аккаунт обновлён.");
      }
    } catch {
      if (aliveRef.current) setNotice("Не удалось отменить вход.");
    }
  }, [dismissAuth]);

  const clearSearch = useCallback(() => {
    searchCompletedQueryRef.current = null;
    setQuery("");
    setSearchResults([]);
    setSearchError(null);
    setSearching(false);
  }, []);

  const clearPrivateData = useCallback(() => {
    likesRequests.invalidate();
    playlistsRequests.invalidate();
    playlistTracksRequests.invalidate();
    waveStartRequests.invalidate();
    setLikedTracks(null);
    likedIdsRef.current = new Set();
    likedIdsKnownRef.current = false;
    setLikedIds(new Set());
    setLikedIdsLoaded(false);
    setLikesError(null);
    setPlaylists(null);
    setPlaylistsError(null);
    setPlaylistLoading(null);
    setSelectedPlaylist(null);
    setWaveLoading(false);
    setWaveError(null);
    setNotice(null);
  }, [likesRequests, playlistsRequests, playlistTracksRequests, waveStartRequests]);

  const refreshAccount = useCallback(async () => {
    const request = accountRequests.begin();
    try {
      const next = await rpc.call("account");
      if (!aliveRef.current || !accountRequests.isCurrent(request)) return;
      const previousKey = accountKeyRef.current;
      const nextKey = accountIdentity(next);
      if (previousKey !== "loading" && previousKey !== nextKey) {
        clearLikedIdsCache();
        clearPrivateData();
        clearSearch();
        player.clearQueue();
      }
      setAccount(next);
      setAccountError(null);
    } catch (error) {
      if (!aliveRef.current || !accountRequests.isCurrent(request)) return;
      setAccountError(messageOf(error));
    }
  }, [accountRequests, clearPrivateData, clearSearch, player, rpc]);
  refreshAccountRef.current = refreshAccount;

  const startAuth = useCallback(async () => {
    if (!aliveRef.current) return;
    const generation = ++authGenerationRef.current;
    authAttemptRef.current = null;
    setAuthFlow({ kind: "starting" });
    setAuthRemainingMs(0);
    setCopyState("idle");
    try {
      const result = await rpcRef.current.call("auth_start", null);
      if (!aliveRef.current || generation !== authGenerationRef.current) {
        void rpcRef.current.call("auth_cancel", { attemptId: result.attemptId }).catch(() => null);
        return;
      }
      authAttemptRef.current = result.attemptId;
      setAuthFlow({ kind: "waiting", attempt: result });
      setAuthRemainingMs(Math.max(0, result.expiresAt - Date.now()));
    } catch (error) {
      if (!aliveRef.current || generation !== authGenerationRef.current) return;
      setAuthFlow({ kind: "error", message: messageOf(error), retry: "auth" });
    }
  }, []);

  const confirmLogout = useCallback(async () => {
    if (!aliveRef.current) return;
    const generation = ++authGenerationRef.current;
    authAttemptRef.current = null;
    setAuthFlow({ kind: "loggingOut" });
    setCopyState("idle");
    try {
      await rpcRef.current.call("auth_logout", null);
      if (!aliveRef.current || generation !== authGenerationRef.current) return;
      setAuthFlow({ kind: "closed" });
      setAccount(null);
      await refreshAccountRef.current();
    } catch (error) {
      if (!aliveRef.current || generation !== authGenerationRef.current) return;
      setAuthFlow({ kind: "error", message: messageOf(error), retry: "logout" });
    }
  }, []);

  const copyAuthCode = useCallback(async () => {
    if (authFlow.kind !== "waiting") return;
    try {
      await navigator.clipboard.writeText(authFlow.attempt.userCode);
      setCopyState("copied");
    } catch {
      const node = authCodeRef.current;
      if (node) {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(node);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setCopyState("manual");
    }
  }, [authFlow]);

  const waitingAttemptId = authFlow.kind === "waiting" ? authFlow.attempt.attemptId : null;

  useEffect(() => {
    if (!waitingAttemptId || authFlow.kind !== "waiting") return;
    const { attemptId, intervalMs, expiresAt } = authFlow.attempt;
    let cancelled = false;
    let timer: number | undefined;
    const fail = (message: string) => {
      if (cancelled) return;
      const failedAttemptId = authAttemptRef.current;
      authAttemptRef.current = null;
      if (failedAttemptId) void rpcRef.current.call("auth_cancel", { attemptId: failedAttemptId }).catch(() => null);
      setAuthFlow({ kind: "error", message, retry: "auth" });
      setAuthRemainingMs(0);
      setCopyState("idle");
    };
    const schedule = (delay: number) => {
      if (cancelled) return;
      timer = window.setTimeout(() => void poll(), Math.max(1000, delay));
    };
    const poll = async () => {
      if (cancelled || authAttemptRef.current !== attemptId) return;
      setAuthRemainingMs(Math.max(0, expiresAt - Date.now()));
      if (Date.now() >= expiresAt) {
        fail("Срок действия кода истёк. Запустите вход снова.");
        return;
      }
      try {
        const result = await rpcRef.current.call("auth_poll", { attemptId });
        if (cancelled || authAttemptRef.current !== attemptId) return;
        if (result.status === "success") {
          authAttemptRef.current = null;
          setAuthFlow({ kind: "closed" });
          setAuthRemainingMs(0);
          setCopyState("idle");
          await refreshAccountRef.current();
          return;
        }
        if (result.status === "pending") {
          setAuthRemainingMs(Math.max(0, expiresAt - Date.now()));
          schedule(result.intervalMs ?? intervalMs);
          return;
        }
        if (result.status === "expired") fail("Срок действия кода истёк. Запустите вход снова.");
        else if (result.status === "denied") fail("Доступ отклонён в Яндексе.");
        else fail("Вход отменён.");
      } catch (error) {
        if (cancelled || authAttemptRef.current !== attemptId) return;
        fail(messageOf(error));
      }
    };
    schedule(intervalMs);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [waitingAttemptId]);

  const loadLikedIds = useCallback(async () => {
    const key = accountKeyRef.current;
    if (!key.startsWith("auth:")) return;
    const epoch = likedIdsCacheEpoch;
    const request = likesRequests.begin();
    setLikesError(null);
    try {
      const result = await rpc.call("liked_ids");
      if (!aliveRef.current || !likesRequests.isCurrent(request) || accountKeyRef.current !== key || epoch !== likedIdsCacheEpoch) return;
      const ids = new Set(result.ids);
      likedIdsRef.current = ids;
      likedIdsKnownRef.current = true;
      writeLikedIdsCache(key, ids, epoch);
      setLikedIds(ids);
      setLikedIdsLoaded(true);
    } catch (error) {
      if (!aliveRef.current || !likesRequests.isCurrent(request) || accountKeyRef.current !== key || epoch !== likedIdsCacheEpoch) return;
      clearLikedIdsCache();
      setLikesError(messageOf(error));
    }
  }, [likesRequests, rpc]);

  const loadLikes = useCallback(async () => {
    const key = accountKeyRef.current;
    if (!key.startsWith("auth:")) return;
    const epoch = likedIdsCacheEpoch;
    const metadataIds = likedIdsKnownRef.current ? firstLikedIds(likedIdsRef.current, 100) : null;
    const request = likesRequests.begin();
    setLikesError(null);
    try {
      const result = await rpc.call("liked_tracks", { ids: metadataIds });
      if (!aliveRef.current || !likesRequests.isCurrent(request) || accountKeyRef.current !== key || epoch !== likedIdsCacheEpoch) return;
      setLikedTracks(result.tracks.slice(0, 100));
      if (metadataIds === null) {
        const ids = new Set(result.ids);
        likedIdsRef.current = ids;
        likedIdsKnownRef.current = true;
        writeLikedIdsCache(key, ids, epoch);
        setLikedIds(ids);
        setLikedIdsLoaded(true);
      }
    } catch (error) {
      if (!aliveRef.current || !likesRequests.isCurrent(request) || accountKeyRef.current !== key || epoch !== likedIdsCacheEpoch) return;
      setLikesError(messageOf(error));
    }
  }, [likesRequests, rpc]);

  const loadPlaylists = useCallback(async () => {
    const key = accountKeyRef.current;
    if (!key.startsWith("auth:")) return;
    const request = playlistsRequests.begin();
    setPlaylistsError(null);
    try {
      const result = await rpc.call("playlists");
      if (!playlistsRequests.isCurrent(request) || accountKeyRef.current !== key) return;
      setPlaylists(result.playlists);
    } catch (error) {
      if (!playlistsRequests.isCurrent(request) || accountKeyRef.current !== key) return;
      setPlaylistsError(messageOf(error));
    }
  }, [playlistsRequests, rpc]);

  useEffect(() => {
    void refreshAccount();
  }, [refreshAccount]);

  useRealtime("settings-changed", () => {
    dismissAuth();
    accountRequests.invalidate();
    accountKeyRef.current = "loading";
    clearLikedIdsCache();
    clearPrivateData();
    clearSearch();
    setAccount(null);
    setAccountError(null);
    void refreshAccount();
  });

  useEffect(() => {
    clearPrivateData();
    if (accountKey === "loading") return;
    if (!account?.authenticated || !accountKey.startsWith("auth:")) {
      clearLikedIdsCache();
      return;
    }
    const cached = readLikedIdsCache(accountKey);
    if (cached) {
      likedIdsRef.current = cached;
      likedIdsKnownRef.current = true;
      setLikedIds(cached);
      setLikedIdsLoaded(true);
      return;
    }
    void loadLikedIds();
  }, [accountKey, account?.authenticated, clearPrivateData, loadLikedIds]);

  useEffect(() => {
    if (tab === "likes" && account?.authenticated && likedIdsLoaded && likedTracks === null && likesError === null) void loadLikes();
  }, [tab, accountKey, account?.authenticated, likedIdsLoaded, likedTracks, likesError, loadLikes]);

  useEffect(() => {
    if (tab === "playlists" && account?.authenticated && playlists === null && playlistsError === null) void loadPlaylists();
  }, [tab, accountKey, account?.authenticated, playlists, playlistsError, loadPlaylists]);

  useEffect(() => {
    setWaveLoading(false);
  }, [activeId]);

  useEffect(() => {
    const text = query.trim();
    if (!text) {
      searchCompletedQueryRef.current = null;
      setSearchResults([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    if (tab !== "search") {
      setSearching(false);
      return;
    }
    if (searchCompletedQueryRef.current === text) {
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = setTimeout(() => {
      rpc.call("search", { query: text }).then(
        (result) => {
          if (cancelled) return;
          searchCompletedQueryRef.current = text;
          setSearchResults(result.tracks);
          setSearching(false);
        },
        (error) => {
          if (cancelled) return;
          setSearchError(messageOf(error));
          setSearching(false);
        },
      );
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, tab, rpc]);

  const toggleLike = useCallback(async (track: Track) => {
    const key = accountKeyRef.current;
    if (!account?.authenticated || !key.startsWith("auth:")) {
      setNotice("Войдите через Яндекс, чтобы ставить лайки.");
      return;
    }
    const next = !likedIdsRef.current.has(track.id);
    setNotice(null);
    setLikedIds((previous) => {
      const updated = updateLikedIdSet(previous, track.id, next);
      likedIdsRef.current = updated;
      if (likedIdsKnownRef.current) writeLikedIdsCache(key, updated);
      return updated;
    });
    setLikedTracks((previous) => {
      if (!previous) return previous;
      if (next) return previous.some((item) => item.id === track.id) ? previous : [track, ...previous].slice(0, 100);
      return previous.filter((item) => item.id !== track.id);
    });
    try {
      await rpc.call("like_toggle", { trackId: track.id, liked: next });
    } catch (error) {
      if (!aliveRef.current || accountKeyRef.current !== key) return;
      setLikedIds((previous) => {
        const updated = updateLikedIdSet(previous, track.id, !next);
        likedIdsRef.current = updated;
        if (likedIdsKnownRef.current) writeLikedIdsCache(key, updated);
        return updated;
      });
      setLikedTracks((previous) => {
        if (!previous) return previous;
        if (next) return previous.filter((item) => item.id !== track.id);
        return [track, ...previous.filter((item) => item.id !== track.id)].slice(0, 100);
      });
      setNotice(messageOf(error));
    }
  }, [account?.authenticated, rpc]);

  const openPlaylist = useCallback(async (playlist: PlaylistSummary) => {
    const key = accountKeyRef.current;
    const request = playlistTracksRequests.begin();
    setPlaylistLoading(playlist.id);
    setNotice(null);
    try {
      const result = await rpc.call("playlist_tracks", { kind: playlist.kind });
      if (!playlistTracksRequests.isCurrent(request) || accountKeyRef.current !== key) return;
      setSelectedPlaylist({ summary: result.playlist, tracks: result.tracks });
    } catch (error) {
      if (!playlistTracksRequests.isCurrent(request) || accountKeyRef.current !== key) return;
      setNotice(messageOf(error));
    } finally {
      if (playlistTracksRequests.isCurrent(request)) setPlaylistLoading(null);
    }
  }, [playlistTracksRequests, rpc]);

  const startWave = async () => {
    const key = accountKeyRef.current;
    if (!account?.authenticated || !key.startsWith("auth:")) {
      setWaveError("Войдите через Яндекс, чтобы включить Мою волну.");
      return;
    }
    const request = waveStartRequests.begin();
    const selection = player.getSelectionGeneration();
    setWaveLoading(true);
    setWaveError(null);
    try {
      const batch = await rpc.call("wave_start");
      if (!waveStartRequests.isCurrent(request) || accountKeyRef.current !== key || player.getSelectionGeneration() !== selection) return;
      player.playNow(batch.tracks, 0, "wave", { sessionId: batch.sessionId, batchId: batch.batchId });
      void rpc.call("wave_feedback", { sessionId: batch.sessionId, type: "radioStarted", batchId: batch.batchId }).catch(() => null);
    } catch (error) {
      if (!waveStartRequests.isCurrent(request) || accountKeyRef.current !== key || player.getSelectionGeneration() !== selection) return;
      setWaveError(messageOf(error));
    } finally {
      if (waveStartRequests.isCurrent(request)) setWaveLoading(false);
    }
  };

  const canLike = account?.authenticated === true;
  const currentLiked = activeId ? likedIds.has(activeId) : false;
  const accountState = account === null ? (accountError ? "error" : "loading") : account.authenticated ? "ok" : account.hasToken ? "error" : "guest";
  const toggleQueue = useCallback(() => setQueueOpen((value) => !value), []);

  if (authFlow.kind !== "closed") {
    const waiting = authFlow.kind === "waiting" ? authFlow.attempt : null;
    return (
      <div className="ym-panel ym-auth-panel" data-ym-plugin="yandex-music">
        <div className="ym-head">
          <div className="ym-brand">
            <YandexMusicLogo className="ym-brand-logo" />
            <span>Яндекс Музыка</span>
          </div>
        </div>
        <div className="ym-auth">
          {authFlow.kind === "starting" ? <p className="ym-muted ym-state">Получаем код для входа…</p> : null}
          {waiting ? (
            <>
              <strong className="ym-auth-title">Вход в Яндекс Музыку</strong>
              <p className="ym-auth-text">Откройте страницу Яндекса и введите код:</p>
              <div className="ym-device-row">
                <code ref={authCodeRef} className="ym-device-code">{waiting.userCode}</code>
                <button type="button" className="ym-button ym-copy-button" onClick={() => void copyAuthCode()}>
                  {copyState === "copied" ? "Скопировано" : "Копировать"}
                </button>
              </div>
              {copyState === "manual" ? <p className="ym-auth-hint">Код выделен — скопируйте вручную.</p> : null}
              <p className="ym-auth-timer">Ожидаем подтверждение… Код действует ещё ~{formatTime(Math.ceil(authRemainingMs / 1000))}</p>
              <button type="button" className="ym-button ym-button-primary" onClick={() => navigate.openUrl(DEVICE_URL)}>Открыть Яндекс</button>
              <p className="ym-auth-note">На стороне Яндекса вход может отображаться как «Яндекс Музыка» для Android.</p>
              <div className="ym-auth-actions">
                <button type="button" className="ym-link-button" onClick={() => { void cancelAuth(); navigate.experimental_toSettings(); }}>Настройки</button>
                <button type="button" className="ym-button" onClick={() => void cancelAuth()}>Отмена</button>
              </div>
            </>
          ) : null}
          {authFlow.kind === "logout" || authFlow.kind === "loggingOut" ? (
            <>
              <strong className="ym-auth-title">Выйти из аккаунта?</strong>
              <p className="ym-auth-text">Устройство отключится от плеера bb. В браузере вы останетесь в аккаунте Яндекса — для возврата в bb понадобится новый код.</p>
              <div className="ym-auth-actions">
                <button type="button" className="ym-button" onClick={() => setAuthFlow({ kind: "closed" })} disabled={authFlow.kind === "loggingOut"}>Отмена</button>
                <button type="button" className="ym-button ym-button-primary ym-logout-confirm" onClick={() => void confirmLogout()} disabled={authFlow.kind === "loggingOut"}>
                  {authFlow.kind === "loggingOut" ? "Выходим…" : "Выйти"}
                </button>
              </div>
            </>
          ) : null}
          {authFlow.kind === "error" ? (
            <>
              <p className="ym-error" role="alert">{authFlow.message}</p>
              <div className="ym-auth-actions">
                <button type="button" className="ym-button ym-button-primary" onClick={() => { if (authFlow.retry === "auth") void startAuth(); else void confirmLogout(); }}>Повторить</button>
                <button type="button" className="ym-button" onClick={() => void cancelAuth()}>Отмена</button>
              </div>
              <button type="button" className="ym-link-button" onClick={() => { void cancelAuth(); navigate.experimental_toSettings(); }}>Настройки</button>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="ym-panel" data-ym-plugin="yandex-music">
      <div className="ym-head">
        <div className="ym-brand">
          <YandexMusicLogo className="ym-brand-logo" />
          <span>Яндекс Музыка</span>
        </div>
        {account?.authenticated ? (
          <div className="ym-head-actions">
            <span className="ym-account" data-state="ok">Аккаунт</span>
            <button type="button" className="ym-logout-link" onClick={() => setAuthFlow({ kind: "logout" })}>Выйти</button>
          </div>
        ) : account === null && !accountError ? (
          <span className="ym-account" data-state="loading">…</span>
        ) : (
          <button
            type="button"
            className="ym-login-button"
            data-state={accountState}
            title="Войти через Яндекс"
            onClick={() => void startAuth()}
          >
            {account?.hasToken ? "Войти снова" : "Войти"}
          </button>
        )}
      </div>
      {accountError ? <p className="ym-error" role="alert">{accountError}</p> : null}
      {account?.error ? <p className="ym-error" role="alert">{account.error}</p> : null}
      {notice ? <p className="ym-error" role="alert">{notice}</p> : null}

      <NowPlaying player={player} liked={currentLiked} canLike={canLike} onToggleLike={toggleLike} />
      <Queue player={player} open={queueOpen} onToggle={toggleQueue} />

      <div className="ym-tabs" role="tablist" aria-label="Разделы Яндекс Музыки">
        {([
          ["search", "Поиск"],
          ["likes", "Лайки"],
          ["playlists", "Плейлисты"],
          ["wave", "Волна"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="ym-tab"
            data-active={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="ym-content" role="tabpanel">
        {tab === "search" ? (
          <div className="ym-search">
            <label className="ym-search-box">
              <Icon name="Search" className="ym-icon-sm ym-muted" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Трек или исполнитель"
                aria-label="Поиск треков"
                autoComplete="off"
                spellCheck={false}
              />
              {query ? (
                <button type="button" className="ym-icon-button ym-search-clear" aria-label="Очистить поиск" title="Очистить" onClick={() => setQuery("")}>
                  <Icon name="X" className="ym-icon-xs" />
                </button>
              ) : null}
            </label>
            {searching ? <p className="ym-muted ym-state">Ищем…</p> : null}
            {searchError ? <p className="ym-error" role="alert">{searchError}</p> : null}
            {!searching && !searchError && searchResults.length === 0 && query.trim() ? (
              <p className="ym-muted ym-state">Ничего не найдено.</p>
            ) : null}
            {searchResults.length > 0 ? (
              <TrackList
                player={player}
                tracks={searchResults}
                context="search"
                activeId={activeId}
                likedIds={likedIds}
                canLike={canLike}
                onToggleLike={toggleLike}
              />
            ) : null}
          </div>
        ) : null}

        {tab === "likes" ? (
          <div>
            {!canLike ? (
              <p className="ym-muted ym-state">Войдите через Яндекс, чтобы видеть любимые треки.</p>
            ) : likesError ? (
              <div className="ym-state">
                <p className="ym-error" role="alert">{likesError}</p>
                <button type="button" className="ym-button" onClick={() => void loadLikes()}>Повторить</button>
              </div>
            ) : likedTracks === null ? (
              <p className="ym-muted ym-state">Загружаем любимые треки…</p>
            ) : likedTracks.length === 0 ? (
              <p className="ym-muted ym-state">Пока нет любимых треков. Добавьте их сердечком.</p>
            ) : (
              <TrackList
                player={player}
                tracks={likedTracks}
                context="likes"
                activeId={activeId}
                likedIds={likedIds}
                likedAll
                canLike
                onToggleLike={toggleLike}
              />
            )}
          </div>
        ) : null}

        {tab === "playlists" ? (
          <div>
            {!canLike ? (
              <p className="ym-muted ym-state">Войдите через Яндекс, чтобы открыть плейлисты.</p>
            ) : selectedPlaylist ? (
              <div>
                <div className="ym-subhead">
                  <button type="button" className="ym-icon-button" aria-label="К списку плейлистов" title="Назад" onClick={() => setSelectedPlaylist(null)}>
                    <Icon name="ChevronLeft" className="ym-icon-sm" />
                  </button>
                  <strong className="ym-subhead-title">{selectedPlaylist.summary.title}</strong>
                </div>
                {selectedPlaylist.tracks.length === 0 ? (
                  <p className="ym-muted ym-state">В плейлисте нет доступных треков.</p>
                ) : (
                  <TrackList
                    player={player}
                    tracks={selectedPlaylist.tracks}
                    context="playlist"
                    activeId={activeId}
                    likedIds={likedIds}
                    canLike
                    onToggleLike={toggleLike}
                  />
                )}
              </div>
            ) : playlistsError ? (
              <div className="ym-state">
                <p className="ym-error" role="alert">{playlistsError}</p>
                <button type="button" className="ym-button" onClick={() => void loadPlaylists()}>Повторить</button>
              </div>
            ) : playlists === null ? (
              <p className="ym-muted ym-state">Загружаем плейлисты…</p>
            ) : playlists.length === 0 ? (
              <p className="ym-muted ym-state">Плейлистов пока нет.</p>
            ) : (
              <PlaylistList playlists={playlists} playlistLoading={playlistLoading} onOpen={openPlaylist} />
            )}
          </div>
        ) : null}

        {tab === "wave" ? (
          <div className="ym-wave">
            <p className="ym-wave-text">Персональная волна под ваш вкус. Трек за треком, без ручного выбора.</p>
            {!canLike ? (
              <p className="ym-muted ym-state">Войдите через Яндекс, чтобы включить Мою волну.</p>
            ) : (
              <button type="button" className="ym-button ym-button-primary" disabled={waveLoading} onClick={() => void startWave()}>
                <Icon name={waveLoading ? "LoaderCircle" : "Radio"} className="ym-icon-sm" />
                <span>{waveLoading ? "Запускаем…" : playbackContext === "wave" ? "Новая волна" : "Включить Мою волну"}</span>
              </button>
            )}
            {playbackContext === "wave" && currentTrack ? <p className="ym-muted ym-state">Волна играет: {currentTrack.title}</p> : null}
            {waveError ? <p className="ym-error" role="alert">{waveError}</p> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "player-owner",
    component: PlayerOverlay,
  });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "player",
    label: "Яндекс Музыка",
    icon: "yandex-music/music",
    component: MusicPanel,
  });
});
