import assert from "node:assert/strict";
import { test } from "node:test";
import { ForbiddenError, TooManyRequestsError, UnauthorizedError } from "@dvxch/yandex-music";
import {
  createSafeFetch,
  isAllowedCoverUrl,
  isAllowedStreamUrl,
  makeCoverUrl,
  normalizePlaylists,
  normalizeTracks,
  selectMp3Variant,
  toPublicError,
  YandexPublicError,
  YandexService,
} from "./yandex.ts";

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("cover URLs accept only Yandex avatar hosts", () => {
  assert.equal(makeCoverUrl("avatars.yandex.net/get-music-content/1/%%", "200x200"), "https://avatars.yandex.net/get-music-content/1/200x200");
  assert.equal(makeCoverUrl("https://avatars.mds.yandex.net/get-music-content/1/200x200"), "https://avatars.mds.yandex.net/get-music-content/1/200x200");
  assert.equal(
    makeCoverUrl("music-avatars.music.yandex.net/get-music-content/9737237/4545824a.a.25893901-1/%%"),
    "https://music-avatars.music.yandex.net/get-music-content/9737237/4545824a.a.25893901-1/80x80",
  );
  assert.equal(
    makeCoverUrl("https://music-avatars.music.yandex.net/get-music-content/9737237/4545824a.a.25893901-1/%%"),
    "https://music-avatars.music.yandex.net/get-music-content/9737237/4545824a.a.25893901-1/80x80",
  );
  assert.equal(makeCoverUrl("https://evil.example/cover.jpg"), null);
  assert.equal(makeCoverUrl("https://avatars.yandex.net.evil.example/cover.jpg"), null);
  assert.equal(isAllowedCoverUrl("http://avatars.yandex.net/x"), false);
  assert.equal(isAllowedCoverUrl("https://avatars.yandex.net/x"), true);
});

test("normalizers keep public track and playlist metadata", () => {
  const [track] = normalizeTracks([
    {
      id: 7,
      title: "Track",
      artists: [{ name: "A" }, { name: "B" }],
      albums: [{ id: 9, coverUri: "avatars.yandex.net/cover/%%" }],
      durationMs: 180000,
      previewDurationMs: 30000,
      available: true,
    },
  ]);
  assert.deepEqual(track, {
    id: "7",
    title: "Track",
    artists: "A, B",
    albumId: "9",
    coverUrl: "https://avatars.yandex.net/cover/80x80",
    durationMs: 180000,
    previewMs: 30000,
    available: true,
  });
  const [playlist] = normalizePlaylists([{ kind: 3, uid: 5, title: "Mix", trackCount: 4, cover: { uri: "avatars.yandex.net/p/%%" } }]);
  assert.equal(playlist.id, "3");
  assert.equal(playlist.kind, "3");
  assert.equal("ownerId" in playlist, false);
  assert.equal(playlist.trackCount, 4);
  assert.equal(playlist.coverUrl, "https://avatars.yandex.net/p/80x80");
});

test("MP3 variant selection prefers full tracks and highest bitrate, never non-MP3", () => {
  const variants = [
    { codec: "aac", bitrateInKbps: 256, preview: false, downloadInfoUrl: "https://api.music.yandex.net/a" },
    { codec: "mp3", bitrateInKbps: 128, preview: true, downloadInfoUrl: "https://api.music.yandex.net/p" },
    { codec: "mp3", bitrateInKbps: 192, preview: false, downloadInfoUrl: "https://api.music.yandex.net/f1" },
    { codec: "mp3", bitrateInKbps: 320, preview: false, downloadInfoUrl: "https://api.music.yandex.net/f2" },
  ];
  assert.equal(selectMp3Variant(variants)?.downloadInfoUrl, "https://api.music.yandex.net/f2");
  assert.equal(selectMp3Variant(variants.slice(0, 2))?.downloadInfoUrl, "https://api.music.yandex.net/p");
  assert.equal(selectMp3Variant(variants.slice(0, 1)), null);
});

test("public errors are stable and do not expose transport details", () => {
  assert.equal(toPublicError(new UnauthorizedError("secret body")).code, "AUTH_INVALID");
  assert.equal(toPublicError(new ForbiddenError("secret body")).code, "FORBIDDEN");
  assert.equal(toPublicError(new TooManyRequestsError("secret body")).code, "RATE_LIMITED");
  assert.equal(toPublicError(new Error("socket secret")).code, "UNKNOWN");
  assert.equal(toPublicError(new Error("socket secret")).message.includes("socket"), false);
});

test("account returns authenticated uid without exposing profile name", async () => {
  const fetchMock = (async (input: RequestInfo | URL) => {
    assert.match(urlOf(input), /\/account\/status$/);
    return json({ result: { account: { uid: 42, displayName: "Private Name", login: "private-login" } } });
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const account = await service.account();
  assert.equal(account.authenticated, true);
  assert.equal(account.uid, "42");
  assert.equal(account.name, null);
});

test("account without uid is not authenticated", async () => {
  const fetchMock = (async (input: RequestInfo | URL) => {
    assert.match(urlOf(input), /\/account\/status$/);
    return json({ result: { account: null } });
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const account = await service.account();
  assert.equal(account.hasToken, true);
  assert.equal(account.authenticated, false);
  assert.equal(account.uid, null);
  assert.ok(account.error);
});

test("liked tracks returns all ids but caps metadata to 100 tracks", async () => {
  const refs = Array.from({ length: 105 }, (_, index) => ({
    id: String(index + 1),
    track: { id: index + 1, title: `Track ${index + 1}`, artists: [{ name: "Artist" }], albums: [{ id: 1 }], durationMs: 1000 },
  }));
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) return json({ result: { account: { uid: 42, displayName: "Test" } } });
    if (url.endsWith("/users/42/likes/tracks")) return json({ result: { library: { uid: 42, revision: 1, tracks: refs } } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const result = await service.likedTracks();
  assert.equal(result.ids.length, 105);
  assert.equal(result.tracks.length, 100);
  assert.equal(result.tracks[0]?.id, "1");
});

test("liked ids loads only ids without resolving track metadata", async () => {
  const refs = [{ id: 1 }, { id: "2" }, { id: 2 }];
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) return json({ result: { account: { uid: 42 } } });
    if (url.endsWith("/users/42/likes/tracks")) return json({ result: { library: { uid: 42, revision: 1, tracks: refs } } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  assert.deepEqual(await service.likedIds(), ["1", "2"]);
});

test("liked track metadata fetches only the first 100 known ids", async () => {
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) return json({ result: { account: { uid: 42 } } });
    if (url.endsWith("/tracks")) {
      return json({
        result: Array.from({ length: 105 }, (_, index) => ({
          id: index + 1,
          title: `Track ${index + 1}`,
          artists: [{ name: "Artist" }],
          albums: [{ id: 1 }],
          durationMs: 1000,
        })),
      });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const tracks = await service.likedTrackMetadata(Array.from({ length: 105 }, (_, index) => String(index + 1)));
  assert.equal(tracks.length, 100);
  assert.equal(tracks[0]?.id, "1");
});

test("authorized client is reused across account and wave feedback", async () => {
  let statusCalls = 0;
  let feedbackCalls = 0;
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) {
      statusCalls += 1;
      return json({ result: { account: { uid: 42, displayName: "Test" } } });
    }
    if (url.endsWith("/users/42/likes/tracks")) return json({ result: { library: { uid: 42, revision: 1, tracks: [{ id: "1" }] } } });
    if (url.endsWith("/rotor/session/s1/feedback")) {
      feedbackCalls += 1;
      return json({ result: {} });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  await service.likedIds();
  const account = await service.account();
  assert.equal(account.authenticated, true);
  assert.equal(await service.waveFeedback({ sessionId: "s1", type: "trackStarted", trackId: "1" }), true);
  assert.equal(await service.waveFeedback({ sessionId: "s1", type: "trackFinished", trackId: "1" }), true);
  assert.equal(statusCalls, 1);
  assert.equal(feedbackCalls, 2);
});

test("parallel authorization init is deduplicated and reset ignores late init", async () => {
  let statusCalls = 0;
  const started = deferred<void>();
  const gate = deferred<void>();
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) {
      statusCalls += 1;
      if (statusCalls === 1) {
        started.resolve();
        await gate.promise;
      }
      return json({ result: { account: { uid: 42 } } });
    }
    if (url.endsWith("/users/42/likes/tracks")) return json({ result: { library: { uid: 42, revision: 1, tracks: [{ id: "1" }] } } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const first = service.likedIds();
  const second = service.likedIds();
  await started.promise;
  assert.equal(statusCalls, 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [["1"], ["1"]]);
  assert.equal(statusCalls, 1);

  let lateStatusCalls = 0;
  const lateStarted = deferred<void>();
  const lateGate = deferred<void>();
  const lateFetch = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) {
      lateStatusCalls += 1;
      if (lateStatusCalls === 1) {
        lateStarted.resolve();
        await lateGate.promise;
      }
      return json({ result: { account: { uid: 42 } } });
    }
    if (url.endsWith("/users/42/likes/tracks")) return json({ result: { library: { uid: 42, revision: 1, tracks: [{ id: "1" }] } } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const lateService = new YandexService({ getToken: async () => "token", fetch: lateFetch });
  const lateCall = lateService.likedIds();
  await lateStarted.promise;
  lateService.resetAuthorizedClient();
  lateGate.resolve();
  await assert.rejects(lateCall, /Настройки аккаунта изменились/);
  assert.deepEqual(await lateService.likedIds(), ["1"]);
  assert.equal(lateStatusCalls, 2);
});

test("late token read after reset cannot overwrite the new account client", async () => {
  const oldToken = deferred<string>();
  let tokenCalls = 0;
  let statusCalls = 0;
  const likeAuthHeaders: Array<string | null> = [];
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) {
      statusCalls += 1;
      return json({ result: { account: { uid: statusCalls === 1 ? 99 : 77 } } });
    }
    if (url.endsWith("/users/99/likes/tracks")) {
      likeAuthHeaders.push(new Headers(init?.headers).get("authorization"));
      return json({ result: { library: { uid: 99, revision: 1, tracks: [{ id: "1" }] } } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({
    getToken: async () => {
      tokenCalls += 1;
      return tokenCalls === 1 ? oldToken.promise : "new";
    },
    fetch: fetchMock,
  });
  const oldCall = service.likedIds();
  assert.equal(tokenCalls, 1);
  service.resetAuthorizedClient();
  const fresh = await service.account();
  assert.equal(fresh.uid, "99");
  oldToken.resolve("old");
  await assert.rejects(oldCall, /Настройки аккаунта изменились/);
  assert.equal(statusCalls, 1);
  assert.equal((await service.account()).uid, "99");
  assert.deepEqual(await service.likedIds(), ["1"]);
  assert.equal(statusCalls, 1);
  assert.deepEqual(likeAuthHeaders, ["OAuth new"]);
});

test("changed token without explicit reset reinitializes account client", async () => {
  let token = "a";
  const service = new YandexService({
    getToken: async () => token,
    fetch: (async () => json({ result: { account: { uid: token === "a" ? 1 : 2 } } })) as typeof fetch,
  });
  assert.equal((await service.account()).uid, "1");
  token = "b";
  const next = await service.account();
  assert.equal(next.authenticated, true);
  assert.equal(next.uid, "2");
});

test("401 resets the cached authorized client", async () => {
  let statusCalls = 0;
  let likeCalls = 0;
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.endsWith("/account/status")) {
      statusCalls += 1;
      return json({ result: { account: { uid: 42 } } });
    }
    if (url.endsWith("/users/42/likes/tracks")) {
      likeCalls += 1;
      if (likeCalls === 1) return new Response("{\"error\":\"unauthorized\"}", { status: 401, headers: { "content-type": "application/json" } });
      return json({ result: { library: { uid: 42, revision: 1, tracks: [{ id: "1" }] } } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  await assert.rejects(service.likedIds());
  assert.deepEqual(await service.likedIds(), ["1"]);
  assert.equal(statusCalls, 2);
});

test("user endpoints refuse an init response without uid", async () => {
  const fetchMock = (async (input: RequestInfo | URL) => {
    assert.match(urlOf(input), /\/account\/status$/);
    return json({ result: { account: null } });
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  await assert.rejects(service.likedTracks(), /Не удалось подтвердить аккаунт/);
});

test("stream handles direct:true without requesting XML", async () => {
  const calls: string[] = [];
  const fetchMock = (async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    calls.push(url);
    assert.match(url, /\/tracks\/1\/download-info/);
    return json({
      result: [{
        codec: "mp3",
        bitrateInKbps: 128,
        preview: true,
        direct: true,
        downloadInfoUrl: "https://api.music.yandex.net/get-mp3/direct.mp3",
      }],
    });
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock, now: () => 1000 });
  const stream = await service.stream("1");
  assert.equal(stream.url, "https://api.music.yandex.net/get-mp3/direct.mp3");
  assert.equal(stream.preview, true);
  assert.equal(stream.expiresAt, 46000);
  assert.equal(calls.length, 1);
});

test("stream XML request never sends OAuth to storage", async () => {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const xml = "<download-info><host>api.music.yandex.net</host><path>/path/audio</path><ts>abc</ts><s>sig</s></download-info>";
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    if (url.includes("/tracks/1/download-info")) {
      return json({
        result: [{
          codec: "mp3",
          bitrateInKbps: 128,
          preview: true,
          direct: false,
          downloadInfoUrl: "https://storage.mds.yandex.net/file-download-info/1",
        }],
      });
    }
    if (url === "https://storage.mds.yandex.net/file-download-info/1") {
      return new Response(xml, { status: 200, headers: { "content-type": "text/xml" } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const service = new YandexService({ getToken: async () => "token", fetch: fetchMock });
  const stream = await service.stream("1");
  assert.equal(stream.preview, true);
  assert.match(stream.url, /^https:\/\/api\.music\.yandex\.net\/get-mp3\//);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.headers.get("authorization"), "OAuth token");
  assert.equal(calls[1]!.headers.has("authorization"), false);
  assert.equal(calls[1]!.headers.has("x-yandex-music-client"), false);
});

test("stream rejects unknown hosts and redirects before contacting them", async () => {
  assert.equal(isAllowedStreamUrl("https://evil.example/audio.mp3"), false);
  assert.equal(isAllowedStreamUrl("http://api.music.yandex.net/get-mp3/x"), false);
  const calls: string[] = [];
  const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push(url);
    if (url === "https://api.music.yandex.net/start") {
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    }
    if (url === "https://api.music.yandex.net/redirect-storage") {
      return new Response(null, { status: 302, headers: { location: "https://storage.mds.yandex.net/file" } });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const safe = createSafeFetch(base);
  await assert.rejects(safe("https://api.music.yandex.net/start"), (error: unknown) => error instanceof YandexPublicError && error.code === "BLOCKED_REDIRECT");
  assert.deepEqual(calls, ["https://api.music.yandex.net/start"]);

  const recorded: Array<{ url: string; headers: Headers }> = [];
  const base2 = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    recorded.push({ url, headers: new Headers(init?.headers) });
    if (url.endsWith("/redirect-storage")) {
      return new Response(null, { status: 302, headers: { location: "https://storage.mds.yandex.net/file" } });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const safe2 = createSafeFetch(base2);
  await safe2("https://api.music.yandex.net/redirect-storage", {
    headers: { Authorization: "OAuth token", "X-Yandex-Music-Client": "client" },
  });
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0]!.headers.get("authorization"), "OAuth token");
  assert.equal(recorded[1]!.headers.has("authorization"), false);
  assert.equal(recorded[1]!.headers.has("x-yandex-music-client"), false);
});
