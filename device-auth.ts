import { randomUUID } from "node:crypto";
import { Client } from "@dvxch/yandex-music";
import { createSafeFetch, YandexPublicError } from "./yandex.ts";

const OAUTH_ORIGIN = "https://oauth.yandex.ru";
const DEVICE_NAME = "bb · Яндекс Музыка";
const VERIFICATION_URLS = new Set(["https://ya.ru/device", "https://oauth.yandex.ru/device"]);
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 300_000;
const MAX_TTL_MS = 300_000;
const SLOW_DOWN_STEP_MS = 5_000;
const API_TIMEOUT_MS = 10_000;

export type DeviceAuthStatus = "pending" | "success" | "expired" | "denied" | "cancelled";

export interface DeviceAuthStart {
  attemptId: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
}

export interface DeviceAuthPoll {
  status: DeviceAuthStatus;
  intervalMs: number;
}

export interface DeviceAuthOptions {
  setToken: (token: string | null) => Promise<void>;
  verifyToken?: (token: string) => Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
  createAttemptId?: () => string;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

interface AuthAttempt {
  id: string;
  client: Client;
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  inFlight: boolean;
}

interface TerminalAttempt {
  id: string;
  status: Exclude<DeviceAuthStatus, "pending">;
}

export function createOAuthFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new YandexPublicError("AUTH_TRANSPORT", "Не удалось выполнить запрос авторизации.");
    }
    if (url.protocol !== "https:" || url.origin !== OAUTH_ORIGIN) {
      throw new YandexPublicError("AUTH_TRANSPORT", "Запрос авторизации заблокирован.");
    }
    const response = await baseFetch(url.href, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      throw new YandexPublicError("AUTH_TRANSPORT", "Редирект авторизации заблокирован.");
    }
    return response;
  }) as typeof fetch;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function defaultTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
}

function isAllowedVerificationUrl(value: unknown): value is string {
  return typeof value === "string" && VERIFICATION_URLS.has(value);
}

/**
 * One explicit Device Flow attempt. No background polling: the UI drives
 * `poll()`; the only timer clears the ephemeral attempt at its TTL.
 */
export class DeviceAuth {
  private readonly setToken: (token: string | null) => Promise<void>;
  private readonly verifyToken: (token: string) => Promise<boolean>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly createAttemptId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private attempt: AuthAttempt | null = null;
  private terminal: TerminalAttempt | null = null;
  private generation = 0;
  private starting = false;
  private cancelTimer: (() => void) | null = null;
  private saving: { id: string; intervalMs: number } | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private writesPending = 0;

  constructor(options: DeviceAuthOptions) {
    this.setToken = options.setToken;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.verifyToken = options.verifyToken ?? ((token) => this.verifyAccount(token));
    this.now = options.now ?? (() => Date.now());
    this.createAttemptId = options.createAttemptId ?? (() => randomUUID());
    this.setTimer = options.setTimer ?? defaultTimer;
  }

  private oauthClient(): Client {
    return new Client({
      language: "ru",
      userAgent: "bb-yandex-music/0.1.0",
      timeout: API_TIMEOUT_MS,
      retries: 0,
      fetch: createOAuthFetch(this.fetchImpl),
    });
  }

  private async verifyAccount(token: string): Promise<boolean> {
    try {
      const client = new Client({
        token,
        language: "ru",
        userAgent: "bb-yandex-music/0.1.0",
        timeout: API_TIMEOUT_MS,
        retries: 0,
        fetch: createSafeFetch(this.fetchImpl),
      });
      await client.init();
      return client.accountUid != null;
    } catch {
      return false;
    }
  }

  private stopTimer(): void {
    if (this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
  }

  private clearAttempt(): void {
    this.stopTimer();
    if (this.attempt) this.attempt.inFlight = false;
    this.attempt = null;
  }

  private enqueueWrite(value: string | null): Promise<void> {
    const previous = this.writeQueue;
    this.writesPending += 1;
    const run = (async () => {
      await previous;
      try {
        await this.setToken(value);
      } finally {
        this.writesPending -= 1;
      }
    })();
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private finish(attempt: AuthAttempt, status: TerminalAttempt["status"]): void {
    this.generation += 1;
    this.clearAttempt();
    this.saving = null;
    this.terminal = { id: attempt.id, status };
  }

  private scheduleCleanup(attempt: AuthAttempt): void {
    this.stopTimer();
    const generation = this.generation;
    const delay = Math.max(0, attempt.expiresAt - this.now());
    this.cancelTimer = this.setTimer(() => {
      if (this.attempt === attempt && this.generation === generation) {
        this.finish(attempt, "expired");
      }
    }, delay);
  }

  invalidate(): void {
    const id = this.attempt?.id ?? this.saving?.id;
    this.generation += 1;
    this.clearAttempt();
    this.saving = null;
    if (id) this.terminal = { id, status: "cancelled" };
  }

  dispose(): void {
    this.generation += 1;
    this.clearAttempt();
    this.saving = null;
    this.starting = false;
  }

  async start(): Promise<DeviceAuthStart> {
    if (this.attempt || this.starting || this.writesPending > 0 || this.saving) {
      throw new YandexPublicError("AUTH_ACTIVE", "Вход уже выполняется. Завершите текущую попытку или отмените её.");
    }
    this.starting = true;
    const generation = this.generation;
    try {
      const client = this.oauthClient();
      const code = await client.requestDeviceCode(undefined, DEVICE_NAME);
      if (generation !== this.generation) {
        throw new YandexPublicError("AUTH_CANCELLED", "Вход отменён.");
      }
      const deviceCode = typeof code.deviceCode === "string" ? code.deviceCode : "";
      const userCode = typeof code.userCode === "string" ? code.userCode.trim() : "";
      const expiresIn = typeof code.expiresIn === "number" && Number.isFinite(code.expiresIn) ? code.expiresIn : 0;
      if (!deviceCode || !userCode || expiresIn <= 0 || !isAllowedVerificationUrl(code.verificationUrl)) {
        throw new YandexPublicError("AUTH_BAD_RESPONSE", "Яндекс вернул некорректные данные для входа.");
      }
      const rawInterval = typeof code.interval === "number" && Number.isFinite(code.interval) && code.interval > 0
        ? code.interval * 1000
        : MIN_INTERVAL_MS;
      const intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, rawInterval));
      const now = this.now();
      const ttlMs = Math.min(expiresIn * 1000, MAX_TTL_MS);
      const attempt: AuthAttempt = {
        id: this.createAttemptId(),
        client,
        deviceCode,
        expiresAt: now + ttlMs,
        intervalMs,
        nextPollAt: now + intervalMs,
        inFlight: false,
      };
      this.terminal = null;
      this.attempt = attempt;
      this.scheduleCleanup(attempt);
      return { attemptId: attempt.id, userCode, expiresAt: attempt.expiresAt, intervalMs };
    } catch (error) {
      if (error instanceof YandexPublicError) throw error;
      throw new YandexPublicError("AUTH_START_FAILED", "Не удалось начать вход в Яндекс Музыку. Попробуйте ещё раз.");
    } finally {
      this.starting = false;
    }
  }

  private terminalResult(attemptId: string): DeviceAuthPoll {
    if (this.terminal?.id === attemptId) {
      return { status: this.terminal.status, intervalMs: 0 };
    }
    return { status: "cancelled", intervalMs: 0 };
  }

  async poll(attemptId: string): Promise<DeviceAuthPoll> {
    const attempt = this.attempt;
    if (!attempt || attempt.id !== attemptId) {
      if (this.saving?.id === attemptId) return { status: "pending", intervalMs: this.saving.intervalMs };
      return this.terminalResult(attemptId);
    }
    const now = this.now();
    if (now >= attempt.expiresAt) {
      this.finish(attempt, "expired");
      return { status: "expired", intervalMs: 0 };
    }
    if (attempt.inFlight) return { status: "pending", intervalMs: attempt.intervalMs };
    if (now < attempt.nextPollAt) return { status: "pending", intervalMs: attempt.intervalMs };

    attempt.inFlight = true;
    const generation = this.generation;
    try {
      const outcome = await attempt.client.pollDeviceTokenOnce(attempt.deviceCode);
      if (this.attempt !== attempt || this.generation !== generation) {
        return this.terminalResult(attemptId);
      }
      if (this.now() >= attempt.expiresAt) {
        this.finish(attempt, "expired");
        return { status: "expired", intervalMs: 0 };
      }
      if (outcome === "pending") {
        attempt.inFlight = false;
        attempt.nextPollAt = this.now() + attempt.intervalMs;
        return { status: "pending", intervalMs: attempt.intervalMs };
      }
      if (outcome === "slow_down") {
        attempt.inFlight = false;
        attempt.intervalMs = Math.min(MAX_INTERVAL_MS, attempt.intervalMs + SLOW_DOWN_STEP_MS);
        attempt.nextPollAt = this.now() + attempt.intervalMs;
        return { status: "pending", intervalMs: attempt.intervalMs };
      }
      const token = typeof outcome === "object" && outcome !== null && typeof outcome.accessToken === "string"
        ? outcome.accessToken
        : "";
      if (!token) {
        this.finish(attempt, "cancelled");
        throw new YandexPublicError("AUTH_BAD_RESPONSE", "Яндекс вернул некорректные данные для входа.");
      }
      let verified = false;
      try {
        verified = await this.verifyToken(token);
      } catch {
        verified = false;
      }
      if (this.attempt !== attempt || this.generation !== generation) {
        return this.terminalResult(attemptId);
      }
      if (!verified) {
        this.finish(attempt, "cancelled");
        throw new YandexPublicError("AUTH_VERIFY", "Не удалось подтвердить аккаунт Яндекс Музыки. Попробуйте ещё раз.");
      }
      if (this.now() >= attempt.expiresAt) {
        this.finish(attempt, "expired");
        return { status: "expired", intervalMs: 0 };
      }
      this.clearAttempt();
      this.generation += 1;
      const saveGeneration = this.generation;
      this.saving = { id: attemptId, intervalMs: attempt.intervalMs };
      try {
        await this.enqueueWrite(token);
      } catch {
        if (this.saving?.id === attemptId) this.saving = null;
        if (this.generation !== saveGeneration) return this.terminalResult(attemptId);
        throw new YandexPublicError("AUTH_SAVE_FAILED", "Не удалось сохранить вход в Яндекс Музыку. Попробуйте ещё раз.");
      }
      if (this.generation !== saveGeneration) return this.terminalResult(attemptId);
      if (this.saving?.id === attemptId) this.saving = null;
      this.terminal = { id: attemptId, status: "success" };
      return { status: "success", intervalMs: 0 };
    } catch (error) {
      if (error instanceof YandexPublicError) throw error;
      if (this.attempt !== attempt || this.generation !== generation) {
        return this.terminalResult(attemptId);
      }
      attempt.inFlight = false;
      const code = errorCode(error);
      if (code === "access_denied") {
        this.finish(attempt, "denied");
        return { status: "denied", intervalMs: 0 };
      }
      if (code === "expired_token") {
        this.finish(attempt, "expired");
        return { status: "expired", intervalMs: 0 };
      }
      attempt.nextPollAt = this.now() + attempt.intervalMs;
      throw new YandexPublicError("AUTH_POLL_FAILED", "Не удалось проверить статус входа. Попробуйте ещё раз.");
    }
  }

  async cancel(attemptId: string): Promise<boolean> {
    if (this.attempt?.id === attemptId) {
      this.finish(this.attempt, "cancelled");
      return true;
    }
    if (this.saving?.id !== attemptId) return false;
    this.invalidate();
    try {
      await this.enqueueWrite(null);
      return true;
    } catch {
      return false;
    }
  }

  async logout(): Promise<boolean> {
    this.invalidate();
    try {
      await this.enqueueWrite(null);
    } catch {
      throw new YandexPublicError("AUTH_SAVE_FAILED", "Не удалось выйти из аккаунта. Попробуйте ещё раз.");
    }
    return true;
  }
}
