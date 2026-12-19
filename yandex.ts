import {
  Client,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
  UnauthorizedError,
  YandexMusicError,
} from "@dvxch/yandex-music";
import type { AccountInfo, PlaylistSummary, StreamInfo, Track, WaveBatch, WaveFeedback } from "./types.ts";

const API_TIMEOUT_MS = 10_000;
const STREAM_TTL_MS = 45_000;

export class YandexPublicError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "YandexPublicError";
    this.code = code;
  }
}

export function toPublicError(error: unknown): YandexPublicError {
  if (error instanceof YandexPublicError) return error;
  if (error instanceof ForbiddenError) {
    return new YandexPublicError("FORBIDDEN", "Яндекс Музыка запретила доступ (403). Проверьте подписку и права аккаунта.");
  }
  if (error instanceof UnauthorizedError) {
    return new YandexPublicError("AUTH_INVALID", "Токен недействителен или истёк. Обновите его в настройках плагина.");
  }
  if (error instanceof TooManyRequestsError) {
    return new YandexPublicError("RATE_LIMITED", "Яндекс Музыка временно ограничила запросы (429). Попробуйте позже.");
  }
  if (error instanceof NotFoundError) {
    return new YandexPublicError("NOT_FOUND", "Яндекс Музыка не нашла трек или плейлист.");
  }
  if (error instanceof YandexMusicError) {
    return new YandexPublicError("YANDEX_ERROR", "Не удалось получить данные из Яндекс Музыки. Попробуйте ещё раз.");
  }
  return new YandexPublicError("UNKNOWN", "Не удалось выполнить запрос к Яндекс Музыке.");
}

export function isAllowedCoverUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "avatars.yandex.net" ||
      host === "avatars.mds.yandex.net" ||
      host === "music-avatars.music.yandex.net" ||
      host.endsWith(".avatars.yandex.net")
    );
  } catch {
    return false;
  }
}

export function makeCoverUrl(uri: string | null | undefined, size = "80x80"): string | null {
  if (!uri) return null;
  const raw = /^https:\/\//i.test(uri) ? uri : `https://${uri.replace(/^\/+/, "")}`;
  const candidate = raw.replace("%%", size);
  return isAllowedCoverUrl(candidate) ? candidate : null;
}

function normalizeTrack(raw: any): Track | null {
  if (!raw || raw.id == null) return null;
  const albums = Array.isArray(raw.albums) ? raw.albums : [];
  const album = albums[0];
  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((artist: any) => artist?.name).filter(Boolean).join(", ")
    : "";
  const cover = raw.coverUri ?? raw.cover?.uri ?? album?.coverUri ?? album?.cover?.uri;
  return {
    id: String(raw.id),
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "Без названия",
    artists: artists || "Неизвестный исполнитель",
    albumId: album?.id != null ? String(album.id) : raw.albumId != null ? String(raw.albumId) : null,
    coverUrl: makeCoverUrl(cover),
    durationMs: Number.isFinite(raw.durationMs) ? Math.max(0, raw.durationMs) : 0,
    previewMs: Number.isFinite(raw.previewDurationMs) ? Math.max(0, raw.previewDurationMs) : null,
    available: raw.available !== false,
  };
}

export function normalizeTracks(raw: any[]): Track[] {
  return raw.map(normalizeTrack).filter((track): track is Track => track !== null);
}

function normalizePlaylist(raw: any): PlaylistSummary | null {
  if (!raw || raw.kind == null) return null;
  const kind = String(raw.kind);
  const cover = raw.cover?.uri ?? raw.cover?.itemsUri?.[0] ?? raw.coverUri ?? raw.image ?? raw.ogImage;
  return {
    id: kind,
    kind,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "Плейлист",
    trackCount: Number.isFinite(raw.trackCount) ? raw.trackCount : Array.isArray(raw.tracks) ? raw.tracks.length : 0,
    coverUrl: makeCoverUrl(cover),
  };
}

export function normalizePlaylists(raw: any[]): PlaylistSummary[] {
  return raw.map(normalizePlaylist).filter((playlist): playlist is PlaylistSummary => playlist !== null);
}

export function isAllowedStreamUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "api.music.yandex.net" ||
      host === "storage.mds.yandex.net" ||
      host === "mds.storage.yandex.net" ||
      host.endsWith(".storage.yandex.net") ||
      host.endsWith(".mds.yandex.net")
    );
  } catch {
    return false;
  }
}

function isApiOrigin(value: string): boolean {
  try {
    return new URL(value).origin === "https://api.music.yandex.net";
  } catch {
    return false;
  }
}

/**
 * Transport guard: allow only Yandex Music API/storage origins, follow redirects
 * manually, validate every Location, and drop privileged headers off the API.
 */
export function createSafeFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let requestInit: RequestInit = { ...init, redirect: "manual" };
    for (let hop = 0; hop < 5; hop += 1) {
      if (!isAllowedStreamUrl(url)) {
        throw new YandexPublicError("BLOCKED_URL", "Запрос к неизвестному источнику заблокирован.");
      }
      const response = await baseFetch(url, requestInit);
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      const next = new URL(location, url).toString();
      if (!isAllowedStreamUrl(next)) {
        throw new YandexPublicError("BLOCKED_REDIRECT", "Редирект на неизвестный источник заблокирован.");
      }
      const headers = new Headers(requestInit.headers as HeadersInit | undefined);
      if (!isApiOrigin(next)) {
        headers.delete("authorization");
        headers.delete("x-yandex-music-client");
      }
      requestInit = { ...requestInit, headers };
      url = next;
    }
    throw new YandexPublicError("TOO_MANY_REDIRECTS", "Слишком много редиректов.");
  }) as typeof fetch;
}

export interface Mp3Variant {
  codec?: string;
  bitrateInKbps?: number;
  preview?: boolean;
  direct?: boolean;
  downloadInfoUrl?: string;
}

export function selectMp3Variant<T extends Mp3Variant>(variants: T[]): T | null {
  const mp3 = variants.filter((variant) => variant.codec === "mp3" && typeof variant.downloadInfoUrl === "string" && variant.downloadInfoUrl.length > 0);
  const full = mp3.filter((variant) => variant.preview !== true);
  const preview = mp3.filter((variant) => variant.preview === true);
  const pool = full.length > 0 ? full : preview;
  return pool.sort((a, b) => (b.bitrateInKbps ?? 0) - (a.bitrateInKbps ?? 0))[0] ?? null;
}

export interface YandexServiceOptions {
  getToken: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}

export class YandexService {
  private readonly getToken: () => Promise<string>;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private authorizedClient: Client | null = null;
  private pendingInit: { token: string; generation: number; promise: Promise<Client> } | null = null;
  private authGeneration = 0;

  constructor(options: YandexServiceOptions) {
    this.getToken = options.getToken;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  resetAuthorizedClient(): void {
    this.authorizedClient = null;
    this.pendingInit = null;
    this.authGeneration += 1;
  }

  private newClient(token: string): Client {
    return new Client({
      token: token || undefined,
      language: "ru",
      userAgent: "bb-yandex-music/0.1.0",
      timeout: API_TIMEOUT_MS,
      retries: 0,
      fetch: createSafeFetch(this.fetchImpl ?? globalThis.fetch),
    });
  }

  private async client(requireAuth: boolean): Promise<Client> {
    const token = (await this.getToken()).trim();
    if (requireAuth && !token) {
      throw new YandexPublicError("AUTH_REQUIRED", "Нужен OAuth-токен. Добавьте его в настройках плагина «Яндекс Музыка».");
    }
    return this.newClient(token);
  }

  private async getAuthorizedClient(): Promise<Client> {
    let generation = this.authGeneration;
    const token = (await this.getToken()).trim();
    if (generation !== this.authGeneration) {
      throw new YandexPublicError("AUTH_CHANGED", "Настройки аккаунта изменились. Попробуйте ещё раз.");
    }
    if (!token) {
      throw new YandexPublicError("AUTH_REQUIRED", "Нужен OAuth-токен. Добавьте его в настройках плагина «Яндекс Музыка».");
    }
    if (this.authorizedClient && this.authorizedClient.token === token) return this.authorizedClient;
    if (this.pendingInit && this.pendingInit.token === token) return this.pendingInit.promise;
    if (this.authorizedClient || this.pendingInit) {
      this.resetAuthorizedClient();
      generation = this.authGeneration;
    }
    const client = this.newClient(token);
    let promise!: Promise<Client>;
    promise = (async () => {
      try {
        await client.init();
        if (generation !== this.authGeneration) {
          throw new YandexPublicError("AUTH_CHANGED", "Настройки аккаунта изменились. Попробуйте ещё раз.");
        }
        if (client.accountUid == null) {
          throw new YandexPublicError("AUTH_INVALID", "Не удалось подтвердить аккаунт. Проверьте OAuth-токен.");
        }
        if (this.pendingInit?.promise === promise) this.pendingInit = null;
        this.authorizedClient = client;
        return client;
      } catch (error) {
        if (this.pendingInit?.promise === promise) this.pendingInit = null;
        if (generation === this.authGeneration) this.resetAuthorizedClient();
        throw error;
      }
    })();
    this.pendingInit = { token, generation, promise };
    return promise;
  }

  private async withAuthorized<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.getAuthorizedClient();
    try {
      return await run(client);
    } catch (error) {
      if (error instanceof UnauthorizedError || toPublicError(error).code === "AUTH_INVALID") {
        this.resetAuthorizedClient();
      }
      throw error;
    }
  }

  async account(): Promise<AccountInfo> {
    const token = (await this.getToken()).trim();
    if (!token) {
      return { hasToken: false, authenticated: false, uid: null, name: null, error: null };
    }
    try {
      const client = await this.getAuthorizedClient();
      const uid = client.accountUid;
      if (uid == null) {
        return {
          hasToken: true,
          authenticated: false,
          uid: null,
          name: null,
          error: "Не удалось подтвердить аккаунт. Проверьте OAuth-токен.",
        };
      }
      return {
        hasToken: true,
        authenticated: true,
        uid: String(uid),
        name: null,
        error: null,
      };
    } catch (error) {
      const publicError = toPublicError(error);
      if (publicError.code === "AUTH_INVALID") this.resetAuthorizedClient();
      return { hasToken: true, authenticated: false, uid: null, name: null, error: publicError.message };
    }
  }

  async search(query: string, limit = 20): Promise<Track[]> {
    const text = query.trim();
    if (!text) return [];
    const client = await this.client(false);
    const result = await client.search(text, false, "track", 0);
    return normalizeTracks(result?.tracks?.results ?? []).slice(0, Math.max(1, Math.min(limit, 30)));
  }

  private async resolveShorts(client: Client, shorts: any[], limit: number): Promise<Track[]> {
    const capped = shorts.slice(0, limit);
    const slots: Array<Track | null> = capped.map((short) => (short?.track ? normalizeTrack(short.track) : null));
    const missing = [...new Set(capped.flatMap((short, index) => (slots[index] === null && short?.id != null ? [String(short.id)] : [])))];
    if (missing.length > 0) {
      const fetched = await client.tracks(missing);
      const byId = new Map(fetched.map((track: any) => [String(track.id), normalizeTrack(track)]));
      for (let index = 0; index < capped.length; index += 1) {
        if (slots[index] === null && capped[index]?.id != null) {
          slots[index] = byId.get(String(capped[index].id)) ?? null;
        }
      }
    }
    return slots.filter((track): track is Track => track !== null);
  }

  private likedIdsFromRefs(refs: any[]): string[] {
    return [...new Set(refs.map((ref: any) => (ref?.id != null ? String(ref.id) : null)).filter((id): id is string => id !== null))];
  }

  async likedIds(): Promise<string[]> {
    return this.withAuthorized(async (client) => {
      const library = await client.usersLikesTracks();
      return this.likedIdsFromRefs(library?.tracks ?? []);
    });
  }

  async likedTrackMetadata(ids: string[]): Promise<Track[]> {
    const capped = [...new Set(ids)].slice(0, 100);
    if (capped.length === 0) return [];
    return this.withAuthorized(async (client) => {
      const fetched = await client.tracks(capped);
      const byId = new Map(fetched.map((raw: any) => [String(raw.id), normalizeTrack(raw)]));
      return capped
        .map((id) => byId.get(id))
        .filter((track): track is Track => track !== null && track !== undefined);
    });
  }

  async likedTracks(): Promise<{ tracks: Track[]; ids: string[] }> {
    return this.withAuthorized(async (client) => {
      const library = await client.usersLikesTracks();
      const refs = library?.tracks ?? [];
      return { tracks: await this.resolveShorts(client, refs, 100), ids: this.likedIdsFromRefs(refs) };
    });
  }

  async likeToggle(trackId: string, liked: boolean): Promise<boolean> {
    return this.withAuthorized(async (client) => {
      const ok = liked
        ? await client.usersLikesTracksAdd(trackId)
        : await client.usersLikesTracksRemove(trackId);
      if (!ok) throw new YandexPublicError("LIKE_FAILED", "Не удалось обновить лайк.");
      return liked;
    });
  }

  async playlists(): Promise<PlaylistSummary[]> {
    return this.withAuthorized(async (client) => {
      const list = await client.usersPlaylistsList();
      return normalizePlaylists(list).slice(0, 50);
    });
  }

  async playlistTracks(kind: string): Promise<{ playlist: PlaylistSummary; tracks: Track[] }> {
    return this.withAuthorized(async (client) => {
      const playlist = await client.usersPlaylists(kind);
      if (!playlist || Array.isArray(playlist)) {
        throw new YandexPublicError("NOT_FOUND", "Плейлист не найден.");
      }
      const summary = normalizePlaylist(playlist);
      if (!summary) throw new YandexPublicError("NOT_FOUND", "Плейлист не найден.");
      return { playlist: summary, tracks: await this.resolveShorts(client, playlist.tracks ?? [], 100) };
    });
  }

  async stream(trackId: string): Promise<StreamInfo> {
    const client = await this.client(false);
    const variants = await client.tracksDownloadInfo(trackId, false, { antiAdParams: false });
    const best = selectMp3Variant(variants);
    if (!best) {
      throw new YandexPublicError("PLAYBACK_UNAVAILABLE", "Для этого трека нет доступного MP3-потока без DRM.");
    }
    const infoUrl = best.downloadInfoUrl!;
    let url: string;
    if (best.direct === true) {
      url = infoUrl;
    } else {
      if (!isAllowedStreamUrl(infoUrl)) {
        throw new YandexPublicError("PLAYBACK_UNAVAILABLE", "Яндекс Музыка вернула ссылку на неизвестный источник. Воспроизведение остановлено.");
      }
      url = await best.getDirectLink({ timeout: API_TIMEOUT_MS });
    }
    if (!isAllowedStreamUrl(url)) {
      throw new YandexPublicError("PLAYBACK_UNAVAILABLE", "Яндекс Музыка вернула ссылку на неизвестный источник. Воспроизведение остановлено.");
    }
    return { url, preview: best.preview === true, expiresAt: this.now() + STREAM_TTL_MS };
  }

  private static sequenceTracks(sequence: any[]): Track[] {
    return normalizeTracks(sequence.map((item) => item?.track).filter(Boolean));
  }

  async waveStart(): Promise<WaveBatch> {
    return this.withAuthorized(async (client) => {
      const session = await client.rotorSessionNew("user:onyourwave", {
        includeTracksInResponse: true,
        includeWaveModel: true,
      });
      const sessionId = session?.id ?? session?.radioSessionId;
      if (!session || !sessionId) throw new YandexPublicError("WAVE_UNAVAILABLE", "Моя волна сейчас недоступна.");
      let sequence = session.sequence ?? [];
      let batchId = session.batchId ?? null;
      if (sequence.length === 0) {
        const batch = await client.rotorSessionTracks(sessionId, {});
        sequence = batch?.sequence ?? [];
        batchId = batch?.batchId ?? batchId;
      }
      const tracks = YandexService.sequenceTracks(sequence).slice(0, 30);
      if (tracks.length === 0) throw new YandexPublicError("WAVE_UNAVAILABLE", "Моя волна сейчас недоступна.");
      return { sessionId, batchId, tracks };
    });
  }

  async waveNext(sessionId: string, _batchId: string | null, queue: string[]): Promise<WaveBatch> {
    return this.withAuthorized(async (client) => {
      const batch = await client.rotorSessionTracks(sessionId, { queue: queue.slice(-50) });
      return {
        sessionId: batch?.radioSessionId ?? sessionId,
        batchId: batch?.batchId ?? null,
        tracks: YandexService.sequenceTracks(batch?.sequence ?? []).slice(0, 30),
        terminated: batch?.terminated === true,
      };
    });
  }

  async waveFeedback(feedback: WaveFeedback): Promise<boolean> {
    return this.withAuthorized(async (client) => {
      const ok = await client.rotorSessionFeedback(
        feedback.sessionId,
        {
          type: feedback.type,
          trackId: feedback.trackId,
          totalPlayedSeconds: feedback.totalPlayedSeconds,
        },
        feedback.batchId ?? undefined,
      );
      return ok;
    });
  }
}
