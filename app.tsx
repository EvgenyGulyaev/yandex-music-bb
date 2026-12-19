import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server.ts";
import type { AccountInfo, PlaylistSummary, Track } from "./types.ts";
import { getSharedPlayer, type Player, type PlayerSnapshot } from "./player.ts";
import { accountIdentity, LatestGeneration } from "./latest.ts";
import { Icon, YandexMusicLogo } from "@/components/ui/icon";
import "./app.css";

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
  const updated = new Set(previous);
  updated.delete(id);
  if (!liked) return updated;
  return new Set([id, ...updated]);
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
    return () => player.detachAudio();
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
      title={canLike ? (active ? "Убрать из любимых" : "В любимые") : "Нужен OAuth-токен в настройках плагина"}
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

function TrackRow({
  track,
  active,
  liked,
  canLike,
  onPlay,
  onToggleLike,
}: {
  track: Track;
  active: boolean;
  liked: boolean;
  canLike: boolean;
  onPlay: () => void;
  onToggleLike: () => void;
}) {
  return (
    <li className="ym-track-row" data-active={active}>
      <button type="button" className="ym-track-main" onClick={onPlay} title={`${track.title} — ${track.artists}`}>
        <Cover url={track.coverUrl} />
        <span className="ym-track-text">
          <span className="ym-track-title">{track.title}</span>
          <span className="ym-track-artist">{track.artists}</span>
        </span>
        {active ? <Icon name="Volume2" className="ym-icon-sm ym-playing-mark" /> : null}
      </button>
      <LikeButton active={liked} canLike={canLike} onToggle={onToggleLike} title={`${track.title} — ${track.artists}`} />
    </li>
  );
}

function NowPlaying({ player, state, liked, canLike, onToggleLike }: {
  player: Player;
  state: PlayerSnapshot;
  liked: boolean;
  canLike: boolean;
  onToggleLike: () => void;
}) {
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
            <LikeButton active={liked} canLike={canLike} onToggle={onToggleLike} title={`${track.title} — ${track.artists}`} />
          </div>
          <div className="ym-now-subline">
            <span className="ym-now-artist" title={track.artists}>{track.artists}</span>
            <span className="ym-badge" data-live={!state.isPreview}>{state.isLoading ? "Загрузка…" : state.isPreview ? "Превью 30 с" : "Полный трек"}</span>
          </div>
        </div>
      </div>
      <PlaybackProgress player={player} fallbackDuration={track.durationMs / 1000} />
      {state.error ? <p className="ym-error" role="alert">{state.error}</p> : null}
      <div className="ym-controls">
        <button type="button" className="ym-icon-button" aria-label="Предыдущий трек" title="Предыдущий" onClick={() => player.prev()}>
          <Icon name="SkipBack" className="ym-icon-md" />
        </button>
        <button
          type="button"
          className="ym-play-button"
          aria-label={state.isPlaying ? "Пауза" : "Играть"}
          title={state.isPlaying ? "Пауза" : "Играть"}
          onClick={() => player.toggle()}
        >
          <Icon name={state.isPlaying ? "Pause" : "Play"} className="ym-icon-md" />
        </button>
        <button type="button" className="ym-icon-button" aria-label="Следующий трек" title="Следующий" onClick={() => void player.next()}>
          <Icon name="SkipForward" className="ym-icon-md" />
        </button>
        <span className="ym-controls-spacer" />
        <button type="button" className="ym-icon-button" aria-label={state.muted ? "Включить звук" : "Выключить звук"} title={state.muted ? "Включить звук" : "Выключить звук"} onClick={() => player.toggleMute()}>
          <Icon name={state.muted ? "VolumeX" : "Volume2"} className="ym-icon-sm" />
        </button>
        <input
          className="ym-range ym-volume"
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={state.muted ? 0 : state.volume}
          aria-label="Громкость"
          onChange={(event) => {
            if (state.muted) player.toggleMute();
            player.setVolume(Number(event.target.value));
          }}
        />
      </div>
    </div>
  );
}

function PlaybackProgress({ player, fallbackDuration }: { player: Player; fallbackDuration: number }) {
  const progress = useSyncExternalStore(player.subscribeProgress, player.getProgressSnapshot, player.getProgressSnapshot);
  const duration = progress.duration > 0 ? progress.duration : fallbackDuration;
  const max = duration > 0 ? duration : 1;
  const value = Math.max(0, Math.min(progress.currentTime, max));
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
        onChange={(event) => player.seek(Number(event.target.value))}
      />
      <div className="ym-times">
        <span>{formatTime(value)}</span>
        <span>{formatTime(duration)}</span>
      </div>
    </div>
  );
}

function Queue({ player, state, open, onToggle }: { player: Player; state: PlayerSnapshot; open: boolean; onToggle: () => void }) {
  if (state.queue.length === 0) return null;
  return (
    <div className="ym-queue">
      <div className="ym-queue-head">
        <button type="button" className="ym-queue-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name="PlayQueue" className="ym-icon-xs" />
          <span>Очередь</span>
          <span className="ym-muted">{state.index + 1} / {state.queue.length}</span>
          <Icon name="ChevronDown" className="ym-icon-xs ym-chevron" />
        </button>
        {open ? <button type="button" className="ym-link-button" onClick={() => player.clearQueue()}>Очистить</button> : null}
      </div>
      {open ? (
        <div className="ym-queue-list">
          {state.queue.map((track, index) => (
            <button
              type="button"
              key={`${track.id}-${index}`}
              className="ym-queue-row"
              data-active={index === state.index}
              title={`${track.title} — ${track.artists}`}
              onClick={() => player.playNow(state.queue, index, state.context, state.wave)}
            >
              <span className="ym-queue-index">{index === state.index ? <Icon name="Volume2" className="ym-icon-xs" /> : index + 1}</span>
              <span className="ym-queue-title">{track.title}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PlaylistRow({ playlist, loading, onOpen }: { playlist: PlaylistSummary; loading: boolean; onOpen: () => void }) {
  return (
    <li>
      <button type="button" className="ym-playlist-row" onClick={onOpen} disabled={loading}>
        <Cover url={playlist.coverUrl} />
        <span className="ym-track-text">
          <span className="ym-track-title">{playlist.title}</span>
          <span className="ym-track-artist">{loading ? "Загрузка…" : `${playlist.trackCount} треков`}</span>
        </span>
        <Icon name="ChevronRight" className="ym-icon-sm ym-muted" />
      </button>
    </li>
  );
}

type Tab = "search" | "likes" | "playlists" | "wave";

function MusicPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const player = useMemo(() => getSharedPlayer(), []);
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot, player.getSnapshot);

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

  const accountRequests = useRef(new LatestGeneration()).current;
  const likesRequests = useRef(new LatestGeneration()).current;
  const playlistsRequests = useRef(new LatestGeneration()).current;
  const playlistTracksRequests = useRef(new LatestGeneration()).current;
  const waveStartRequests = useRef(new LatestGeneration()).current;
  const likedIdsRef = useRef<Set<string>>(new Set());
  const likedIdsKnownRef = useRef(false);
  const aliveRef = useRef(true);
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
    };
  }, [accountRequests, likesRequests, playlistsRequests, playlistTracksRequests, waveStartRequests]);

  const clearSearch = useCallback(() => {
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
    const metadataIds = likedIdsKnownRef.current ? [...likedIdsRef.current].slice(0, 100) : null;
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
  }, [state.current?.id]);

  useEffect(() => {
    const text = query.trim();
    if (!text) {
      setSearchResults([]);
      setSearchError(null);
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
  }, [query, rpc]);

  const toggleLike = async (track: Track) => {
    const key = accountKeyRef.current;
    if (!account?.authenticated || !key.startsWith("auth:")) {
      setNotice("Нужен OAuth-токен в настройках плагина.");
      return;
    }
    const next = !likedIds.has(track.id);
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
  };

  const openPlaylist = async (playlist: PlaylistSummary) => {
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
  };

  const startWave = async () => {
    const key = accountKeyRef.current;
    if (!account?.authenticated || !key.startsWith("auth:")) {
      setWaveError("Нужен OAuth-токен в настройках плагина.");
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
  const currentLiked = state.current ? likedIds.has(state.current.id) : false;
  const accountLabel = account === null ? "…" : account.authenticated ? "Аккаунт" : account.hasToken ? "Токен не принят" : "Гость";
  const accountState = account === null ? "loading" : account.authenticated ? "ok" : account.hasToken ? "error" : "guest";

  return (
    <div className="ym-panel" data-ym-plugin="yandex-music">
      <div className="ym-head">
        <div className="ym-brand">
          <YandexMusicLogo className="ym-brand-logo" />
          <span>Яндекс Музыка</span>
        </div>
        <span className="ym-account" data-state={accountState} title={account?.error ?? undefined}>{accountLabel}</span>
      </div>
      {accountError ? <p className="ym-error" role="alert">{accountError}</p> : null}
      {account?.error ? <p className="ym-error" role="alert">{account.error}</p> : null}
      {notice ? <p className="ym-error" role="alert">{notice}</p> : null}

      <NowPlaying
        player={player}
        state={state}
        liked={currentLiked}
        canLike={canLike}
        onToggleLike={() => {
          if (state.current) void toggleLike(state.current);
        }}
      />
      <Queue player={player} state={state} open={queueOpen} onToggle={() => setQueueOpen((value) => !value)} />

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
            {!searching && !searchError && searchResults.length === 0 ? (
              <p className="ym-muted ym-state">{query.trim() ? "Ничего не найдено." : "Найдите трек и слушайте превью прямо в BB."}</p>
            ) : null}
            {searchResults.length > 0 ? (
              <ul className="ym-list">
                {searchResults.map((track, index) => (
                  <TrackRow
                    key={track.id}
                    track={track}
                    active={state.current?.id === track.id}
                    liked={likedIds.has(track.id)}
                    canLike={canLike}
                    onPlay={() => player.playNow(searchResults, index, "search")}
                    onToggleLike={() => void toggleLike(track)}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {tab === "likes" ? (
          <div>
            {!canLike ? (
              <p className="ym-muted ym-state">Лайки доступны с OAuth-токеном в настройках плагина.</p>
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
              <ul className="ym-list">
                {likedTracks.map((track, index) => (
                  <TrackRow
                    key={track.id}
                    track={track}
                    active={state.current?.id === track.id}
                    liked
                    canLike
                    onPlay={() => player.playNow(likedTracks, index, "likes")}
                    onToggleLike={() => void toggleLike(track)}
                  />
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {tab === "playlists" ? (
          <div>
            {!canLike ? (
              <p className="ym-muted ym-state">Плейлисты доступны с OAuth-токеном в настройках плагина.</p>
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
                  <ul className="ym-list">
                    {selectedPlaylist.tracks.map((track, index) => (
                      <TrackRow
                        key={track.id}
                        track={track}
                        active={state.current?.id === track.id}
                        liked={likedIds.has(track.id)}
                        canLike
                        onPlay={() => player.playNow(selectedPlaylist.tracks, index, "playlist")}
                        onToggleLike={() => void toggleLike(track)}
                      />
                    ))}
                  </ul>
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
              <ul className="ym-list">
                {playlists.map((playlist) => (
                  <PlaylistRow
                    key={playlist.id}
                    playlist={playlist}
                    loading={playlistLoading === playlist.id}
                    onOpen={() => void openPlaylist(playlist)}
                  />
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {tab === "wave" ? (
          <div className="ym-wave">
            <p className="ym-wave-text">Персональная волна под ваш вкус. Трек за треком, без ручного выбора.</p>
            {!canLike ? (
              <p className="ym-muted ym-state">Моя волна доступна с OAuth-токеном в настройках плагина.</p>
            ) : (
              <button type="button" className="ym-button ym-button-primary" disabled={waveLoading} onClick={() => void startWave()}>
                <Icon name={waveLoading ? "LoaderCircle" : "Radio"} className="ym-icon-sm" />
                <span>{waveLoading ? "Запускаем…" : state.context === "wave" ? "Новая волна" : "Включить Мою волну"}</span>
              </button>
            )}
            {state.context === "wave" && state.current ? <p className="ym-muted ym-state">Волна играет: {state.current.title}</p> : null}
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
