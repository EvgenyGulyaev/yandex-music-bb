import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { AUDIO_PUBLIC_PATH, AUDIO_TTL_MS, AudioProxy } from "./audio-proxy.ts";

const STREAM_URL = "https://storage.mds.yandex.net/get-mp3/mock-file.mp3";

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function audioUrl(eqUrl: string): string {
  return `http://localhost${eqUrl}`;
}

function headersObject(headers?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function proxyWithFetch(fetchImpl: typeof fetch, options: { createId?: () => string; now?: () => number } = {}) {
  const proxy = new AudioProxy({ fetch: fetchImpl, ...options });
  const eqUrl = proxy.register(STREAM_URL);
  assert.ok(eqUrl);
  return { proxy, eqUrl };
}

test("registry issues opaque relative URLs, rejects foreign URLs, caps count and TTL", () => {
  let now = 1_000_000;
  let id = 0;
  const proxy = new AudioProxy({
    now: () => now,
    createId: () => `mock-id-${++id}`,
    maxEntries: 2,
  });

  const first = proxy.register(STREAM_URL);
  assert.equal(first, `${AUDIO_PUBLIC_PATH}?id=mock-id-1`);
  assert.match(first!, /^\/api\/v1\/plugins\/yandex-music\/http\/audio\?id=[0-9a-z-]+$/);
  assert.equal(proxy.resolve("mock-id-1"), STREAM_URL);

  assert.equal(proxy.register("https://evil.example/audio.mp3"), null);
  assert.equal(proxy.register("http://storage.mds.yandex.net/audio.mp3"), null);
  assert.equal(proxy.register("https://user:pass@storage.mds.yandex.net/audio.mp3"), null);

  proxy.register(STREAM_URL);
  proxy.register(STREAM_URL);
  assert.equal(proxy.resolve("mock-id-1"), null);
  assert.equal(proxy.resolve("mock-id-2"), STREAM_URL);
  assert.equal(proxy.resolve("mock-id-3"), STREAM_URL);

  now += 45_000;
  assert.equal(proxy.resolve("mock-id-3"), STREAM_URL);
  now += AUDIO_TTL_MS - 45_000 - 1;
  assert.equal(proxy.resolve("mock-id-3"), STREAM_URL);
  now += 1;
  assert.equal(proxy.resolve("mock-id-3"), null);
});

test("route rejects missing, unknown, expired and non-GET requests without fetching", async () => {
  let fetchCalls = 0;
  const { proxy, eqUrl } = proxyWithFetch((async () => {
    fetchCalls += 1;
    return new Response("unexpected");
  }) as typeof fetch, { now: () => 1000 });

  const missing = await proxy.handle(new Request(`http://localhost${AUDIO_PUBLIC_PATH}`));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");

  const unknown = await proxy.handle(new Request(`http://localhost${AUDIO_PUBLIC_PATH}?id=unknown`));
  assert.equal(unknown.status, 404);

  const post = await proxy.handle(new Request(audioUrl(eqUrl!), { method: "POST" }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");

  proxy.clear();
  const cleared = await proxy.handle(new Request(audioUrl(eqUrl!)));
  assert.equal(cleared.status, 404);
  assert.equal(fetchCalls, 0);
});

test("route streams Range response with only necessary headers and no-store", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("ab"));
        controller.enqueue(new TextEncoder().encode("cd"));
        controller.close();
      },
    }),
    {
      status: 206,
      headers: {
        "content-type": "audio/mpeg",
        "content-length": "4",
        "content-range": "bytes 0-3/100",
        "accept-ranges": "bytes",
        "set-cookie": "secret=cookie",
        "location": "https://evil.example/redirect",
      },
    },
  );
  const { proxy, eqUrl } = proxyWithFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return upstream;
  }) as typeof fetch);

  const response = await proxy.handle(new Request(audioUrl(eqUrl!), {
    headers: {
      range: "bytes=0-3",
      origin: "https://bb.example",
      cookie: "session=secret",
      authorization: "Bearer secret",
      "x-forwarded-for": "127.0.0.1",
    },
  }));

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, STREAM_URL);
  assert.equal(calls[0]!.init?.redirect, "manual");
  assert.equal(calls[0]!.init?.credentials, "omit");
  assert.deepEqual(headersObject(calls[0]!.init?.headers), { range: "bytes=0-3" });

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("content-range"), "bytes 0-3/100");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("location"), null);
  assert.equal(await response.text(), "abcd");
});

test("invalid Range returns 416 without fetching and upstream 416 keeps content-range", async () => {
  const initHeaders: Array<Record<string, string>> = [];
  const { proxy, eqUrl } = proxyWithFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    initHeaders.push(headersObject(init?.headers));
    return new Response(null, { status: 416, headers: { "content-range": "bytes */100" } });
  }) as typeof fetch);

  const invalid = await proxy.handle(new Request(audioUrl(eqUrl!), { headers: { range: "bytes=0-1, 2-3" } }));
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("cache-control"), "no-store");
  assert.equal(invalid.headers.get("x-content-type-options"), "nosniff");
  assert.equal(initHeaders.length, 0);

  const partial = await proxy.handle(new Request(audioUrl(eqUrl!), { headers: { range: "bytes=10-" } }));
  assert.deepEqual(initHeaders, [{ range: "bytes=10-" }]);
  assert.equal(partial.status, 416);
  assert.equal(partial.headers.get("cache-control"), "no-store");
  assert.equal(partial.headers.get("x-content-type-options"), "nosniff");
  assert.equal(partial.headers.get("content-range"), "bytes */100");
});

test("only audio/mpeg or octet-stream is served, with audio/mpeg and nosniff", async () => {
  const octet = proxyWithFetch((async () => {
    return new Response("mp3", { status: 200, headers: { "content-type": "application/octet-stream" } });
  }) as typeof fetch);
  const octetResponse = await octet.proxy.handle(new Request(audioUrl(octet.eqUrl!)));
  assert.equal(octetResponse.status, 200);
  assert.equal(octetResponse.headers.get("content-type"), "audio/mpeg");
  assert.equal(octetResponse.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await octetResponse.text(), "mp3");

  for (const contentType of ["text/html", "application/javascript", "audio/ogg", null]) {
    let cancelled = false;
    const rejected = proxyWithFetch((async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<script>alert(1)</script>"));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: contentType ? { "content-type": contentType } : {},
      });
    }) as typeof fetch);
    const response = await rejected.proxy.handle(new Request(audioUrl(rejected.eqUrl!)));
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-type"), null);
    assert.equal(await response.text(), "");
    assert.equal(cancelled, true);
  }
});

test("upstream redirects and errors are not followed or exposed", async () => {
  let redirect: RequestInit["redirect"] | undefined;
  const redirecting = proxyWithFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    redirect = init?.redirect;
    return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
  }) as typeof fetch);
  const redirectResponse = await redirecting.proxy.handle(new Request(audioUrl(redirecting.eqUrl!)));
  assert.equal(redirect, "manual");
  assert.equal(redirectResponse.status, 502);
  assert.equal(redirectResponse.headers.get("cache-control"), "no-store");
  assert.equal(redirectResponse.headers.get("location"), null);
  assert.equal(await redirectResponse.text(), "");

  const failing = proxyWithFetch((async () => {
    return new Response("upstream secret body", { status: 403 });
  }) as typeof fetch);
  const failed = await failing.proxy.handle(new Request(audioUrl(failing.eqUrl!)));
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  assert.equal(await failed.text(), "");
});

test("safe redirect chain to strm.yandex.net keeps Range and caps at 3 hops", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const chain = [
    "https://strm-m9-75.strm.yandex.net/audio.mp3",
    "https://strm-mar-135.strm.yandex.net/audio.mp3",
  ];
  const { proxy, eqUrl } = proxyWithFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const index = calls.length - 1;
    if (index < chain.length) {
      return new Response(null, { status: index === 0 ? 308 : 302, headers: { location: chain[index]! } });
    }
    return new Response("mp3", {
      status: 206,
      headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-2/10" },
    });
  }) as typeof fetch);

  const response = await proxy.handle(new Request(audioUrl(eqUrl!), { headers: { range: "bytes=0-2", cookie: "session=secret", }}));
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await response.text(), "mp3");
  assert.deepEqual(calls.map((call) => call.url), [STREAM_URL, ...chain]);
  for (const call of calls) {
    assert.equal(call.init?.redirect, "manual");
    assert.equal(call.init?.credentials, "omit");
    assert.deepEqual(headersObject(call.init?.headers), { range: "bytes=0-2" });
  }
});

test("unsafe redirect targets and more than 3 redirects are rejected", async () => {
  const badLocations = [
    "http://strm-m9-75.strm.yandex.net/audio.mp3",
    "https://user:pass@strm-m9-75.strm.yandex.net/audio.mp3",
    "https://strm-m9-75.strm.yandex.net:8443/audio.mp3",
    "https://evil.example/audio.mp3",
    "https://strm.yandex.net.evil.example/audio.mp3",
  ];
  for (const location of badLocations) {
    let fetches = 0;
    const { proxy, eqUrl } = proxyWithFetch((async () => {
      fetches += 1;
      return new Response(null, { status: 302, headers: { location } });
    }) as typeof fetch);
    const response = await proxy.handle(new Request(audioUrl(eqUrl!)));
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(fetches, 1);
  }

  let fetches = 0;
  const limited = proxyWithFetch((async () => {
    fetches += 1;
    return new Response(null, { status: 302, headers: { location: "https://strm-m9-75.strm.yandex.net/audio.mp3" } });
  }) as typeof fetch);
  const tooMany = await limited.proxy.handle(new Request(audioUrl(limited.eqUrl!)));
  assert.equal(tooMany.status, 502);
  assert.equal(fetches, 4);
});

test("streaming starts before upstream closes and downstream cancel aborts upstream", async () => {
  let sourceCancelled = false;
  let upstreamSignal: AbortSignal | undefined;
  const { proxy, eqUrl } = proxyWithFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    upstreamSignal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first-chunk"));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch);

  const response = await proxy.handle(new Request(audioUrl(eqUrl!)));
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "first-chunk");
  assert.equal(first.done, false);
  assert.equal(sourceCancelled, false);
  await reader.cancel("stop");
  await flush();
  assert.equal(sourceCancelled, true);
  assert.equal(upstreamSignal?.aborted, true);
});

test("request abort cancels fetch and produces a no-store 499", async () => {
  let upstreamSignal: AbortSignal | undefined;
  const { proxy, eqUrl } = proxyWithFetch(((_input: RequestInfo | URL, init?: RequestInit) => {
    upstreamSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  }) as typeof fetch);

  const abort = new AbortController();
  const pending = proxy.handle(new Request(audioUrl(eqUrl!), { signal: abort.signal }));
  await flush();
  abort.abort();
  const response = await pending;
  assert.equal(response.status, 499);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(upstreamSignal?.aborted, true);
});

test("already aborted request does not start upstream fetch", async () => {
  let calls = 0;
  const { proxy, eqUrl } = proxyWithFetch((async () => {
    calls += 1;
    return new Response("unexpected");
  }) as typeof fetch);
  const abort = new AbortController();
  abort.abort();
  const response = await proxy.handle(new Request(audioUrl(eqUrl!), { signal: abort.signal }));
  assert.equal(response.status, 499);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(calls, 0);
});

test("abort after stream response frees concurrency slot even without reading body", async () => {
  const signals: AbortSignal[] = [];
  const { proxy, eqUrl } = proxyWithFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal;
    signals.push(signal);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 4; i += 1) controller.enqueue(new Uint8Array(1024));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch);

  const abort = new AbortController();
  const first = await proxy.handle(new Request(audioUrl(eqUrl!), { signal: abort.signal }));
  assert.equal(first.status, 200);
  assert.equal(signals[0]!.aborted, false);
  abort.abort();
  assert.equal(signals[0]!.aborted, true);
  await first.body?.cancel().catch(() => {});

  const controllers: AbortController[] = [];
  const responses: Response[] = [];
  for (let i = 0; i < 8; i += 1) {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await proxy.handle(new Request(audioUrl(eqUrl!), { signal: controller.signal }));
    assert.equal(response.status, 200);
    responses.push(response);
  }

  const overflow = await proxy.handle(new Request(audioUrl(eqUrl!)));
  assert.equal(overflow.status, 429);
  assert.equal(overflow.headers.get("cache-control"), "no-store");
  assert.equal(overflow.headers.get("x-content-type-options"), "nosniff");
  assert.equal(signals.length, 9);

  for (const controller of controllers) controller.abort();
  for (const response of responses) await response.body?.cancel().catch(() => {});
});

test("concurrent upstream streams are capped at 8", async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  const { proxy, eqUrl } = proxyWithFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    signals.push(init?.signal as AbortSignal);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk"));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch);

  const controllers: AbortController[] = [];
  for (let i = 0; i < 8; i += 1) {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await proxy.handle(new Request(audioUrl(eqUrl!), { signal: controller.signal }));
    assert.equal(response.status, 200);
  }
  assert.equal(calls, 8);
  const overflow = await proxy.handle(new Request(audioUrl(eqUrl!)));
  assert.equal(overflow.status, 429);
  assert.equal(overflow.headers.get("cache-control"), "no-store");
  assert.equal(calls, 8);
  for (const controller of controllers) controller.abort();
  await flush();
  assert.equal(signals.every((signal) => signal.aborted), true);
});

test("upstream header timeout returns 504 and does not abort after headers", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let calls = 0;
    let pendingSignal: AbortSignal | undefined;
    let streamSignal: AbortSignal | undefined;
    const { proxy, eqUrl } = proxyWithFetch(((_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const signal = init?.signal as AbortSignal;
      if (calls === 1) {
        pendingSignal = signal;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      streamSignal = signal;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("ok"));
        },
      }), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    }) as typeof fetch);

    const timed = proxy.handle(new Request(audioUrl(eqUrl!)));
    await flush();
    assert.equal(pendingSignal?.aborted, false);
    mock.timers.tick(15_000);
    await flush();
    const timeoutResponse = await timed;
    assert.equal(timeoutResponse.status, 504);
    assert.equal(timeoutResponse.headers.get("cache-control"), "no-store");
    assert.equal(timeoutResponse.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pendingSignal?.aborted, true);

    const ok = await proxy.handle(new Request(audioUrl(eqUrl!)));
    assert.equal(ok.status, 200);
    assert.equal(streamSignal?.aborted, false);
    mock.timers.tick(60_000);
    assert.equal(streamSignal?.aborted, false);
    const reader = ok.body!.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), "ok");
    await reader.cancel();
  } finally {
    mock.timers.reset();
  }
});

test("clear removes entries and aborts in-flight upstream requests", async () => {
  let upstreamSignal: AbortSignal | undefined;
  let fetchStarted = false;
  const { proxy, eqUrl } = proxyWithFetch(((_input: RequestInfo | URL, init?: RequestInit) => {
    fetchStarted = true;
    upstreamSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  }) as typeof fetch);

  const pending = proxy.handle(new Request(audioUrl(eqUrl!)));
  await flush();
  assert.equal(fetchStarted, true);
  proxy.clear();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(upstreamSignal?.aborted, true);
  assert.equal(proxy.resolve(new URL(eqUrl!, "http://localhost").searchParams.get("id")!), null);
});
