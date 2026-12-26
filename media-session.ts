import type { Player } from "./player.ts";
import type { Track } from "./types.ts";

function artworkFor(coverUrl: string | null): MediaImage[] | undefined {
  if (!coverUrl) return undefined;
  try {
    const url = new URL(coverUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? [{ src: coverUrl }] : undefined;
  } catch {
    return undefined;
  }
}

function defaultSession(): MediaSession | undefined {
  try { return typeof navigator === "undefined" ? undefined : navigator.mediaSession; } catch { return undefined; }
}

export function bindMediaSession(
  player: Player,
  session: MediaSession | null | undefined = defaultSession(),
  Metadata: typeof MediaMetadata | undefined = typeof MediaMetadata === "undefined" ? undefined : MediaMetadata,
): () => void {
  if (!session) return () => {};
  const handlers: Array<[MediaSessionAction, () => void]> = [
    ["play", () => { if (!player.getSnapshot().isPlaying) player.play(); }],
    ["pause", () => player.pause()],
    ["previoustrack", () => player.prev()],
    ["nexttrack", () => { void player.next(); }],
  ];
  let active = false, trackKey: Track | null = null, playback: MediaSessionPlaybackState | null = null;
  const set = (action: MediaSessionAction, handler: (() => void) | null): void => {
    try { session.setActionHandler(action, handler); } catch {}
  };
  const release = (): void => {
    if (!active) return;
    for (const [action] of handlers) set(action, null);
    try { session.metadata = null; } catch {}
    try { session.playbackState = "none"; } catch {}
    active = false;
    trackKey = null;
    playback = null;
  };
  const metadataFor = (track: Track): MediaMetadata | null => {
    if (!Metadata) return null;
    const artwork = artworkFor(track.coverUrl);
    const base: MediaMetadataInit = { title: track.title, artist: track.artists };
    if (artwork) base.artwork = artwork;
    try { return new Metadata(base); } catch {
      try { return new Metadata({ title: track.title, artist: track.artists }); } catch { return null; }
    }
  };
  const sync = (): void => {
    const snapshot = player.getSnapshot();
    const track = snapshot.current;
    if (!track) { release(); return; }
    if (!active) {
      active = true;
      for (const [action, handler] of handlers) set(action, handler);
    }
    if (trackKey !== track) {
      trackKey = track;
      try { session.metadata = metadataFor(track); } catch {}
    }
    const next: MediaSessionPlaybackState = snapshot.isPlaying ? "playing" : "paused";
    if (playback !== next) {
      playback = next;
      try { session.playbackState = next; } catch {}
    }
  };
  const unsubscribe = player.subscribe(sync);
  sync();
  return () => { unsubscribe(); release(); };
}
