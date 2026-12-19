import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceAuth, createOAuthFetch } from "./device-auth.ts";
import { YandexPublicError } from "./yandex.ts";

type FetchCall = { url: string; init?: RequestInit };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function deviceResponse(overrides: Record<string, unknown> = {}): Response {
  return json({
    device_code: "mock-device-code",
    user_code: "ab-cd",
    verification_url: "https://ya.ru/device",
    expires_in: 300,
    interval: 5,
    ...overrides,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTimers() {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { fn, ms, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  return { timers, setTimer };
}

test("start returns only public attempt fields and blocks a second attempt", async () => {
  const now = 1_700_000_000_000;
  const { fetchImpl, calls } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    throw new Error("unexpected url");
  });
  const { timers, setTimer } = makeTimers();
  const auth = new DeviceAuth({
    setToken: async () => {},
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-1",
    setTimer,
  });

  const started = await auth.start();
  assert.deepEqual(started, {
    attemptId: "attempt-1",
    userCode: "ab-cd",
    expiresAt: now + 300_000,
    intervalMs: 5_000,
  });
  assert.deepEqual(Object.keys(started).sort(), ["attemptId", "expiresAt", "intervalMs", "userCode"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://oauth.yandex.ru/device/code");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 300_000);

  await assert.rejects(
    () => auth.start(),
    (error: unknown) => error instanceof YandexPublicError && error.code === "AUTH_ACTIVE",
  );
  assert.equal(calls.length, 1);

  assert.equal(await auth.cancel("attempt-1"), true);
  assert.equal(timers[0]!.cancelled, true);
  assert.deepEqual(await auth.poll("attempt-1"), { status: "cancelled", intervalMs: 0 });
  assert.equal(await auth.cancel("attempt-1"), false);
});

test("verification URL accepts only the two Yandex device URLs", async () => {
  for (const url of ["https://ya.ru/device", "https://oauth.yandex.ru/device"]) {
    const { fetchImpl } = fakeFetch(() => deviceResponse({ verification_url: url, user_code: "abc" }));
    const auth = new DeviceAuth({
      setToken: async () => {},
      verifyToken: async () => true,
      fetch: fetchImpl,
      now: () => 1000,
      createAttemptId: () => "id",
      setTimer: () => () => {},
    });
    const started = await auth.start();
    assert.equal(started.userCode, "abc");
  }

  for (const url of ["http://ya.ru/device", "https://ya.ru.evil.example/device", "https://evil.example/device", null]) {
    const { fetchImpl } = fakeFetch(() => deviceResponse({ verification_url: url }));
    const auth = new DeviceAuth({
      setToken: async () => {},
      verifyToken: async () => true,
      fetch: fetchImpl,
      now: () => 1000,
      createAttemptId: () => "id",
      setTimer: () => () => {},
    });
    await assert.rejects(
      () => auth.start(),
      (error: unknown) => error instanceof YandexPublicError && error.code === "AUTH_BAD_RESPONSE",
    );
  }
});

test("oauth transport blocks foreign origins and redirects", async () => {
  let calls = 0;
  const guarded = createOAuthFetch((async () => {
    calls += 1;
    return json({});
  }) as typeof fetch);
  await assert.rejects(() => guarded("https://evil.example/device/code"), YandexPublicError);
  await assert.rejects(() => guarded("http://oauth.yandex.ru/token"), YandexPublicError);
  assert.equal(calls, 0);

  let redirectMode: RequestInit["redirect"] | undefined;
  const redirecting = createOAuthFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    redirectMode = init?.redirect;
    return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
  }) as typeof fetch);
  await assert.rejects(() => redirecting("https://oauth.yandex.ru/token"), YandexPublicError);
  assert.equal(redirectMode, "manual");
});

test("poll enforces interval, handles slow_down, verifies and saves token", async () => {
  let now = 1000;
  let tokenCalls = 0;
  const { fetchImpl, calls } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    if (url === "https://oauth.yandex.ru/token") {
      tokenCalls += 1;
      if (tokenCalls === 1) return json({ error: "authorization_pending" }, 400);
      if (tokenCalls === 2) return json({ error: "slow_down" }, 400);
      return json({ access_token: "mock-access-token", token_type: "bearer", expires_in: 3600 });
    }
    throw new Error("unexpected url");
  });
  const written: Array<string | null> = [];
  const verified: string[] = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
    },
    verifyToken: async (token) => {
      verified.push(token);
      return true;
    },
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-2",
    setTimer: () => () => {},
  });

  await auth.start();
  assert.deepEqual(await auth.poll("attempt-2"), { status: "pending", intervalMs: 5000 });
  assert.equal(tokenCalls, 0);

  now += 5000;
  assert.deepEqual(await auth.poll("attempt-2"), { status: "pending", intervalMs: 5000 });
  assert.equal(tokenCalls, 1);

  now += 5000;
  assert.deepEqual(await auth.poll("attempt-2"), { status: "pending", intervalMs: 10000 });
  assert.equal(tokenCalls, 2);

  now += 9999;
  assert.deepEqual(await auth.poll("attempt-2"), { status: "pending", intervalMs: 10000 });
  assert.equal(tokenCalls, 2);

  now += 1;
  assert.deepEqual(await auth.poll("attempt-2"), { status: "success", intervalMs: 0 });
  assert.equal(tokenCalls, 3);
  assert.deepEqual(verified, ["mock-access-token"]);
  assert.deepEqual(written, ["mock-access-token"]);
  assert.equal(calls.length, 4);
  assert.deepEqual(await auth.poll("attempt-2"), { status: "success", intervalMs: 0 });
});

test("poll maps OAuth denials and expiry and hides upstream error details", async () => {
  for (const [oauthError, expected] of [
    ["access_denied", "denied"],
    ["expired_token", "expired"],
  ] as const) {
    const { fetchImpl } = fakeFetch((url) => {
      if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
      return json({ error: oauthError, error_description: "mock-secret-detail" }, 400);
    });
    let written = 0;
    let now = 1000;
    const auth = new DeviceAuth({
      setToken: async () => {
        written += 1;
      },
      verifyToken: async () => true,
      fetch: fetchImpl,
      now: () => now,
      createAttemptId: () => "attempt-3",
      setTimer: () => () => {},
    });
    await auth.start();
    now += 5000;
    const result = await auth.poll("attempt-3");
    assert.equal(result.status, expected);
    assert.equal(result.intervalMs, 0);
    assert.equal(written, 0);
  }

  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ error: "invalid_client", error_description: "mock-secret-detail" }, 401);
  });
  let now = 1000;
  const auth = new DeviceAuth({
    setToken: async () => {},
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-4",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  await assert.rejects(
    () => auth.poll("attempt-4"),
    (error: unknown) => {
      assert.ok(error instanceof YandexPublicError);
      assert.equal(error.code, "AUTH_POLL_FAILED");
      assert.equal(error.message.includes("mock-secret-detail"), false);
      assert.equal(error.message.includes("invalid_client"), false);
      return true;
    },
  );
});

test("cancel during an in-flight poll discards a late token response", async () => {
  const pendingToken = deferred<Response>();
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return pendingToken.promise;
  });
  const written: Array<string | null> = [];
  const { timers, setTimer } = makeTimers();
  let now = 1000;
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-5",
    setTimer,
  });
  await auth.start();
  now += 5000;
  const polled = auth.poll("attempt-5");
  assert.equal(await auth.cancel("attempt-5"), true);
  pendingToken.resolve(json({ access_token: "mock-late-token" }));
  assert.deepEqual(await polled, { status: "cancelled", intervalMs: 0 });
  assert.deepEqual(written, []);
  assert.equal(timers[0]!.cancelled, true);
});

test("settings change invalidates the old attempt and late poll without writing", async () => {
  const pendingToken = deferred<Response>();
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return pendingToken.promise;
  });
  const written: Array<string | null> = [];
  let now = 1000;
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-6",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  const polled = auth.poll("attempt-6");
  auth.invalidate();
  pendingToken.resolve(json({ access_token: "mock-late-token" }));
  assert.deepEqual(await polled, { status: "cancelled", intervalMs: 0 });
  assert.deepEqual(written, []);
});

test("TTL cleanup timer expires attempt and dispose cancels timers", async () => {
  const { fetchImpl } = fakeFetch(() => deviceResponse());
  const { timers, setTimer } = makeTimers();
  let now = 1000;
  let currentId = 0;
  const auth = new DeviceAuth({
    setToken: async () => {},
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => `attempt-${++currentId}`,
    setTimer,
  });

  await auth.start();
  const first = await auth.poll("attempt-1");
  assert.equal(first.status, "pending");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.cancelled, false);
  timers[0]!.fn();
  assert.deepEqual(await auth.poll("attempt-1"), { status: "expired", intervalMs: 0 });

  await auth.start();
  now += 300_000;
  assert.deepEqual(await auth.poll("attempt-2"), { status: "expired", intervalMs: 0 });
  assert.equal(timers[1]!.cancelled, true);

  await auth.start();
  auth.dispose();
  assert.equal(timers[2]!.cancelled, true);
  assert.deepEqual(await auth.poll("attempt-3"), { status: "cancelled", intervalMs: 0 });
});

test("TTL is capped at 300 seconds", async () => {
  const now = 1000;
  const { fetchImpl } = fakeFetch(() => deviceResponse({ expires_in: 900 }));
  const { timers, setTimer } = makeTimers();
  const auth = new DeviceAuth({
    setToken: async () => {},
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-ttl",
    setTimer,
  });
  const started = await auth.start();
  assert.equal(started.expiresAt, now + 300_000);
  assert.equal(timers[0]!.ms, 300_000);
});

test("poll during token save stays pending instead of cancelled", async () => {
  let now = 1000;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ access_token: "mock-access-token" });
  });
  const written: Array<string | null> = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
      await saveGate;
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-save",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  const saving = auth.poll("attempt-save");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["mock-access-token"]);
  assert.deepEqual(await auth.poll("attempt-save"), { status: "pending", intervalMs: 5000 });
  await assert.rejects(
    () => auth.start(),
    (error: unknown) => error instanceof YandexPublicError && error.code === "AUTH_ACTIVE",
  );
  releaseSave();
  assert.deepEqual(await saving, { status: "success", intervalMs: 0 });
  assert.deepEqual(written, ["mock-access-token"]);
  assert.deepEqual(await auth.poll("attempt-save"), { status: "success", intervalMs: 0 });
});

test("cancel during token save invalidates and waits for null cleanup", async () => {
  let now = 1000;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ access_token: "mock-access-token" });
  });
  const written: Array<string | null> = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
      if (token === "mock-access-token") await saveGate;
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-cancel-save",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  const saving = auth.poll("attempt-cancel-save");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["mock-access-token"]);
  let cancelled = false;
  const cancelling = auth.cancel("attempt-cancel-save").then((ok) => {
    cancelled = true;
    return ok;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelled, false);
  assert.deepEqual(written, ["mock-access-token"]);
  await assert.rejects(
    () => auth.start(),
    (error: unknown) => error instanceof YandexPublicError && error.code === "AUTH_ACTIVE",
  );
  releaseSave();
  assert.equal(await cancelling, true);
  assert.deepEqual(await saving, { status: "cancelled", intervalMs: 0 });
  assert.deepEqual(written, ["mock-access-token", null]);
  assert.equal(written.at(-1), null);
  assert.deepEqual(await auth.poll("attempt-cancel-save"), { status: "cancelled", intervalMs: 0 });
});

test("stale cancel id returns false and does not delete or invalidate anything", async () => {
  let now = 1000;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ access_token: "mock-access-token" });
  });
  const written: Array<string | null> = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
      if (token === "mock-access-token") await saveGate;
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-stale",
    setTimer: () => () => {},
  });
  await auth.start();
  assert.equal(await auth.cancel("wrong-id"), false);
  now += 5000;
  const saving = auth.poll("attempt-stale");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["mock-access-token"]);
  assert.equal(await auth.cancel("wrong-id"), false);
  assert.deepEqual(written, ["mock-access-token"]);
  releaseSave();
  assert.deepEqual(await saving, { status: "success", intervalMs: 0 });
  assert.deepEqual(written, ["mock-access-token"]);
  assert.deepEqual(await auth.poll("attempt-stale"), { status: "success", intervalMs: 0 });
});

test("logout writes null last after a delayed token save and blocks new start", async () => {
  let now = 1000;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ access_token: "mock-access-token" });
  });
  const written: Array<string | null> = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
      if (token === "mock-access-token") await saveGate;
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-logout",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  const saving = auth.poll("attempt-logout");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["mock-access-token"]);
  const loggedOut = auth.logout();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["mock-access-token"]);
  await assert.rejects(
    () => auth.start(),
    (error: unknown) => error instanceof YandexPublicError && error.code === "AUTH_ACTIVE",
  );
  releaseSave();
  assert.deepEqual(await saving, { status: "cancelled", intervalMs: 0 });
  assert.equal(await loggedOut, true);
  assert.deepEqual(written, ["mock-access-token", null]);
  assert.equal(written.at(-1), null);
  assert.deepEqual(await auth.poll("attempt-logout"), { status: "cancelled", intervalMs: 0 });
});

test("expiry during verifyToken prevents token save", async () => {
  let now = 1000;
  const { fetchImpl } = fakeFetch((url) => {
    if (url === "https://oauth.yandex.ru/device/code") return deviceResponse();
    return json({ access_token: "mock-access-token" });
  });
  const written: Array<string | null> = [];
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
    },
    verifyToken: async () => {
      now += 300_000;
      return true;
    },
    fetch: fetchImpl,
    now: () => now,
    createAttemptId: () => "attempt-expired",
    setTimer: () => () => {},
  });
  await auth.start();
  now += 5000;
  assert.deepEqual(await auth.poll("attempt-expired"), { status: "expired", intervalMs: 0 });
  assert.deepEqual(written, []);
});

test("logout only clears the local token and cancels active login without network revocation", async () => {
  const { fetchImpl, calls } = fakeFetch(() => deviceResponse());
  const written: Array<string | null> = [];
  const { timers, setTimer } = makeTimers();
  const auth = new DeviceAuth({
    setToken: async (token) => {
      written.push(token);
    },
    verifyToken: async () => true,
    fetch: fetchImpl,
    now: () => 1000,
    createAttemptId: () => "attempt-7",
    setTimer,
  });
  await auth.start();
  const callsBeforeLogout = calls.length;
  assert.equal(await auth.logout(), true);
  assert.deepEqual(written, [null]);
  assert.equal(calls.length, callsBeforeLogout);
  assert.equal(timers[0]!.cancelled, true);
  assert.deepEqual(await auth.poll("attempt-7"), { status: "cancelled", intervalMs: 0 });
});
