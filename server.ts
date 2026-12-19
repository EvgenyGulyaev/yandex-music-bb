import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AUDIO_ROUTE_PATH, AudioProxy } from "./audio-proxy.ts";
import { DeviceAuth } from "./device-auth.ts";
import { YandexPublicError, YandexService, toPublicError } from "./yandex.ts";

const trackSchema = z.object({
  id: z.string(),
  title: z.string(),
  artists: z.string(),
  albumId: z.string().nullable(),
  coverUrl: z.string().nullable(),
  durationMs: z.number(),
  previewMs: z.number().nullable(),
  available: z.boolean(),
});

const playlistSchema = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  trackCount: z.number(),
  coverUrl: z.string().nullable(),
});

const accountSchema = z.object({
  hasToken: z.boolean(),
  authenticated: z.boolean(),
  uid: z.string().nullable(),
  name: z.string().nullable(),
  error: z.string().nullable(),
});

const streamSchema = z.object({
  url: z.string(),
  preview: z.boolean(),
  expiresAt: z.number(),
  eqUrl: z.string().optional(),
});

const waveBatchSchema = z.object({
  sessionId: z.string(),
  batchId: z.string().nullable(),
  tracks: z.array(trackSchema),
  terminated: z.boolean().optional(),
});

const feedbackTypeSchema = z.enum(["radioStarted", "trackStarted", "trackFinished", "skip"]);

const authAttemptSchema = z.object({ attemptId: z.string().min(1).max(200) });
const authStatusSchema = z.enum(["pending", "success", "expired", "denied", "cancelled"]);

export const rpcContract = defineRpcContract({
  account: {
    input: z.null(),
    output: accountSchema,
  },
  auth_start: {
    input: z.null(),
    output: z.object({
      attemptId: z.string(),
      userCode: z.string(),
      expiresAt: z.number(),
      intervalMs: z.number(),
    }),
  },
  auth_poll: {
    input: authAttemptSchema,
    output: z.object({
      status: authStatusSchema,
      intervalMs: z.number(),
    }),
  },
  auth_cancel: {
    input: authAttemptSchema,
    output: z.object({ ok: z.boolean() }),
  },
  auth_logout: {
    input: z.null(),
    output: z.object({ ok: z.boolean() }),
  },
  search: {
    input: z.object({ query: z.string().max(200) }),
    output: z.object({ tracks: z.array(trackSchema) }),
  },
  liked_ids: {
    input: z.null(),
    output: z.object({ ids: z.array(z.string()) }),
  },
  liked_tracks: {
    input: z.union([z.null(), z.object({ ids: z.array(z.string()).max(100).nullable() })]),
    output: z.object({ tracks: z.array(trackSchema), ids: z.array(z.string()) }),
  },
  like_toggle: {
    input: z.object({ trackId: z.string().min(1), liked: z.boolean() }),
    output: z.object({ liked: z.boolean() }),
  },
  playlists: {
    input: z.null(),
    output: z.object({ playlists: z.array(playlistSchema) }),
  },
  playlist_tracks: {
    input: z.object({ kind: z.string().min(1).max(100) }),
    output: z.object({ playlist: playlistSchema, tracks: z.array(trackSchema) }),
  },
  stream: {
    input: z.object({ trackId: z.string().min(1).max(100) }),
    output: streamSchema,
  },
  wave_start: {
    input: z.null(),
    output: waveBatchSchema,
  },
  wave_next: {
    input: z.object({
      sessionId: z.string().min(1).max(200),
      batchId: z.string().nullable(),
      queue: z.array(z.string()).max(100),
    }),
    output: waveBatchSchema,
  },
  wave_feedback: {
    input: z.object({
      sessionId: z.string().min(1).max(200),
      type: feedbackTypeSchema,
      trackId: z.string().optional(),
      totalPlayedSeconds: z.number().optional(),
      batchId: z.string().nullable().optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
});

async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new Error(toPublicError(error).message);
  }
}

export default function plugin(bb: BbPluginApi) {
  bb.log.info("Yandex Music loaded");

  const settings = bb.settings.define({
    token: {
      type: "string",
      label: "OAuth-токен Яндекс Музыки",
      description: "Нужен для лайков, плейлистов и Моей волны. Хранится только на сервере BB и не передаётся в интерфейс или на CDN.",
      secret: true,
    },
  });

  const yandex = new YandexService({
    getToken: async () => {
      const values = await settings.get();
      return typeof values.token === "string" ? values.token : "";
    },
  });

  const audio = new AudioProxy();
  let lifecycleGeneration = 0;
  let ownTokenWrite = false;
  const deviceAuth = new DeviceAuth({
    setToken: async (token) => {
      ownTokenWrite = true;
      try {
        await settings.experimental_set({ token });
      } finally {
        ownTokenWrite = false;
      }
    },
  });

  settings.onChange(() => {
    lifecycleGeneration += 1;
    audio.clear();
    yandex.resetAuthorizedClient();
    bb.realtime.publish("settings-changed", {});
    if (!ownTokenWrite) deviceAuth.invalidate();
  });

  bb.http.route("GET", AUDIO_ROUTE_PATH, (context) => audio.handle(context.req.raw), { auth: "local" });

  bb.rpc.register(rpcContract, {
    account: () => safe(() => yandex.account()),
    auth_start: () => safe(() => deviceAuth.start()),
    auth_poll: ({ attemptId }) => safe(() => deviceAuth.poll(attemptId)),
    auth_cancel: ({ attemptId }) => safe(async () => ({ ok: await deviceAuth.cancel(attemptId) })),
    auth_logout: () => safe(async () => ({ ok: await deviceAuth.logout() })),
    search: ({ query }) => safe(async () => ({ tracks: await yandex.search(query) })),
    liked_ids: () => safe(async () => ({ ids: await yandex.likedIds() })),
    liked_tracks: (input) => safe(async () => {
      const ids = input && typeof input === "object" ? input.ids : null;
      if (ids !== null) return { tracks: await yandex.likedTrackMetadata(ids), ids };
      return yandex.likedTracks();
    }),
    like_toggle: ({ trackId, liked }) => safe(async () => ({ liked: await yandex.likeToggle(trackId, liked) })),
    playlists: () => safe(async () => ({ playlists: await yandex.playlists() })),
    playlist_tracks: ({ kind }) => safe(() => yandex.playlistTracks(kind)),
    stream: ({ trackId }) => safe(async () => {
      const generation = lifecycleGeneration;
      const info = await yandex.stream(trackId);
      if (generation !== lifecycleGeneration) {
        throw new YandexPublicError("AUTH_CHANGED", "Настройки аккаунта изменились. Попробуйте ещё раз.");
      }
      const eqUrl = audio.register(info.url);
      return eqUrl ? { ...info, eqUrl } : info;
    }),
    wave_start: () => safe(() => yandex.waveStart()),
    wave_next: ({ sessionId, batchId, queue }) => safe(() => yandex.waveNext(sessionId, batchId, queue)),
    wave_feedback: async (feedback) => {
      try {
        return { ok: await yandex.waveFeedback(feedback) };
      } catch (error) {
        bb.log.warn(`wave feedback failed: ${toPublicError(error).code}`);
        return { ok: false };
      }
    },
  });

  bb.onDispose(() => {
    lifecycleGeneration += 1;
    audio.clear();
    deviceAuth.dispose();
    bb.log.info("Yandex Music disposed");
  });
}
