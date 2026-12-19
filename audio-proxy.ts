import { randomUUID } from "node:crypto";
import { isAllowedStreamUrl } from "./yandex.ts";

export const AUDIO_ROUTE_PATH = "/audio";
export const AUDIO_PUBLIC_PATH = `/api/v1/plugins/yandex-music/http${AUDIO_ROUTE_PATH}`;
export const AUDIO_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 128;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HEADER_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_STREAMS = 8;

interface AudioEntry {
  url: string;
  expiresAt: number;
}

export interface AudioProxyOptions {
  fetch?: typeof fetch;
  now?: () => number;
  maxEntries?: number;
  ttlMs?: number;
  createId?: () => string;
}

function isSafeStreamUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
      return false;
    }
    const host = url.hostname.toLowerCase();
    return isAllowedStreamUrl(value) || host.endsWith(".strm.yandex.net");
  } catch {
    return false;
  }
}

function normalizeRange(raw: string | null): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value === "bytes=-" || !/^bytes=\d*-\d*$/.test(value)) return null;
  return value;
}

function noStore(status: number, extra?: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra },
  });
}

function audioContentType(value: string | null): "audio/mpeg" | null {
  const mediaType = value?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "audio/mpeg" || mediaType === "application/octet-stream" ? "audio/mpeg" : null;
}

export class AudioProxy {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly createId: () => string;
  private readonly entries = new Map<string, AudioEntry>();
  private readonly active = new Set<AbortController>();

  constructor(options: AudioProxyOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const ttlMs = options.ttlMs ?? AUDIO_TTL_MS;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : AUDIO_TTL_MS;
    this.createId = options.createId ?? (() => randomUUID());
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(id);
    }
  }

  register(streamUrl: string): string | null {
    if (!isSafeStreamUrl(streamUrl)) return null;
    const now = this.now();
    this.prune(now);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const id = this.createId();
    this.entries.set(id, { url: streamUrl, expiresAt: now + this.ttlMs });
    return `${AUDIO_PUBLIC_PATH}?id=${encodeURIComponent(id)}`;
  }

  resolve(id: string): string | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(id);
      return null;
    }
    if (!isSafeStreamUrl(entry.url)) {
      this.entries.delete(id);
      return null;
    }
    return entry.url;
  }

  clear(): void {
    this.entries.clear();
    for (const controller of this.active) controller.abort();
    this.active.clear();
  }

  async handle(request: Request): Promise<Response> {
    if (request.method !== "GET") return noStore(405, { allow: "GET" });
    const id = new URL(request.url).searchParams.get("id");
    if (!id || id.length > 200) return noStore(404);
    const upstreamUrl = this.resolve(id);
    if (!upstreamUrl) return noStore(404);
    if (request.signal.aborted) return noStore(499);
    if (this.active.size >= MAX_CONCURRENT_STREAMS) return noStore(429);

    const rawRange = request.headers.get("range");
    const range = normalizeRange(rawRange);
    if (rawRange !== null && range === null) return noStore(416);
    const headers = new Headers();
    if (range) headers.set("range", range);

    const controller = new AbortController();
    let cleaned = false;
    let headerTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHeaderTimer = () => {
      if (headerTimer !== null) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearHeaderTimer();
      this.active.delete(controller);
      request.signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      controller.abort();
    };
    this.active.add(controller);
    request.signal.addEventListener("abort", onAbort, { once: true });

    let timedOut = false;
    headerTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, HEADER_TIMEOUT_MS);
    headerTimer.unref?.();

    let currentUrl = upstreamUrl;
    let upstream: Response;
    let redirects = 0;
    try {
      for (;;) {
        upstream = await this.fetchImpl(currentUrl, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
          credentials: "omit",
        });
        if (!REDIRECT_STATUSES.has(upstream.status)) break;
        await upstream.body?.cancel().catch(() => {});
        if (redirects >= MAX_REDIRECTS) {
          cleanup();
          return noStore(502);
        }
        const location = upstream.headers.get("location");
        if (!location) {
          cleanup();
          return noStore(502);
        }
        const next = new URL(location, currentUrl).href;
        if (!isSafeStreamUrl(next)) {
          cleanup();
          return noStore(502);
        }
        currentUrl = next;
        redirects += 1;
      }
    } catch {
      cleanup();
      if (request.signal.aborted) return noStore(499);
      if (timedOut) return noStore(504);
      if (controller.signal.aborted) return noStore(503);
      return noStore(502);
    }

    clearHeaderTimer();
    if (controller.signal.aborted) {
      await upstream.body?.cancel().catch(() => {});
      cleanup();
      if (request.signal.aborted) return noStore(499);
      if (timedOut) return noStore(504);
      return noStore(503);
    }

    if (upstream.status !== 200 && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      cleanup();
      if (upstream.status === 416) {
        const contentRange = upstream.headers.get("content-range");
        return noStore(416, contentRange ? { "content-range": contentRange } : undefined);
      }
      return noStore(502);
    }
    const contentType = audioContentType(upstream.headers.get("content-type"));
    if (!contentType || !upstream.body) {
      await upstream.body?.cancel().catch(() => {});
      cleanup();
      return noStore(502);
    }

    const responseHeaders = new Headers({
      "cache-control": "no-store",
      "content-type": contentType,
      "x-content-type-options": "nosniff",
    });
    for (const name of ["content-length", "content-range", "accept-ranges"] as const) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }

    const reader = upstream.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            cleanup();
            target.close();
            return;
          }
          if (chunk.value) target.enqueue(chunk.value);
        } catch (error) {
          cleanup();
          target.error(error);
        }
      },
      async cancel(reason) {
        cleanup();
        controller.abort();
        await reader.cancel(reason).catch(() => {});
      },
    }, { highWaterMark: 1 });

    return new Response(stream, { status: upstream.status, headers: responseHeaders });
  }
}
