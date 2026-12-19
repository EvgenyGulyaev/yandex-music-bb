import assert from "node:assert/strict";
import { test } from "node:test";
import { Player, type AudioElementLike, type PlayerTransport } from "./player.ts";
import type { StreamInfo, Track, WaveBatch, WaveFeedback } from "./types.ts";

class FakeAudio implements AudioElementLike {
  src = "";
  currentTime = 0;
  duration = 0;
  volume = 1;
  muted = false;
  paused = true;
  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  removeAttributeCalls = 0;
  playError: Error | null = null;
  deferNextPlay = false;
  pendingPlay: { resolve: () => void; reject: (error: unknown) => void } | null = null;
  private listeners = new Map<string, Set<() => void>>();

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.playError) return Promise.reject(this.playError);
    this.paused = false;
    if (this.deferNextPlay) {
      this.deferNextPlay = false;
      return new Promise<void>((resolve, reject) => {
        this.pendingPlay = {
          resolve: () => {
            this.pendingPlay = null;
            this.emit("play");
            resolve();
          },
          reject: (error) => {
            this.pendingPlay = null;
            reject(error);
          },
        };
      });
    }
    return Promise.resolve().then(() => this.emit("play"));
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
    this.emit("pause");
  }

  load(): void {
    this.loadCalls += 1;
  }

  removeAttribute(name: string): void {
    this.removeAttributeCalls += 1;
    if (name === "src") this.src = "";
  }

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
}

function track(id: string, durationMs = 240_000): Track {
  return {
    id,
    title: `Track ${id}`,
    artists: "Artist",
    albumId: "1",
    coverUrl: null,
    durationMs,
    previewMs: 30_000,
    available: true,
  };
}

function stream(trackId: string, url = `https://api.music.yandex.net/get-mp3/${trackId}`): StreamInfo {
  return { url, preview: true, expiresAt: Date.now() + 45_000 };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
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

test("playNow resolves stream, plays, and emits started after playback starts", async () => {
  const audio = new FakeAudio();
  const feedback: WaveFeedback[] = [];
  const resolved: string[] = [];
  const transport: PlayerTransport = {
    resolveStream: async (id) => {
      resolved.push(id);
      return stream(id);
    },
    waveFeedback: async (event) => {
      feedback.push(event);
      return true;
    },
  };
  const player = new Player({ createAudio: () => audio, transport });
  player.attachAudio();
  player.playNow([track("a")], 0, "wave", { sessionId: "s1", batchId: "b1" });
  assert.equal(audio.src, "");
  await flush();
  assert.deepEqual(resolved, ["a"]);
  assert.equal(audio.src, "https://api.music.yandex.net/get-mp3/a");
  assert.equal(player.getSnapshot().isPlaying, true);
  assert.equal(player.getSnapshot().isPreview, true);
  assert.equal(feedback.filter((event) => event.type === "trackStarted").length, 1);
  audio.currentTime = 17;
  audio.emit("timeupdate");
  assert.equal(player.getProgressSnapshot().currentTime, 17);
});

test("detach invalidates late resolveStream and frees src", async () => {
  const audio = new FakeAudio();
  const pending = deferred<StreamInfo>();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: () => pending.promise } });
  player.attachAudio();
  player.playNow([track("a")], 0);
  player.detachAudio();
  pending.resolve(stream("a"));
  await flush();
  assert.equal(audio.src, "");
  assert.equal(audio.playCalls, 0);
  assert.equal(player.getSnapshot().isPlaying, false);
});

test("switching A to B stops A and ignores stale play promise", async () => {
  const audio = new FakeAudio();
  const a = deferred<StreamInfo>();
  const b = deferred<StreamInfo>();
  const player = new Player({
    createAudio: () => audio,
    transport: { resolveStream: (id) => (id === "a" ? a.promise : b.promise) },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  player.playNow([track("b")], 0);
  a.resolve(stream("a"));
  await flush();
  assert.equal(audio.src, "");
  assert.equal(audio.playCalls, 0);
  b.resolve(stream("b"));
  await flush();
  assert.equal(audio.src, "https://api.music.yandex.net/get-mp3/b");
  assert.equal(player.getSnapshot().current?.id, "b");
  assert.equal(audio.playCalls, 1);
});

test("play after failed B does not resume old A source", async () => {
  const audio = new FakeAudio();
  let bAttempts = 0;
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => {
        if (id === "a") return stream("a");
        bAttempts += 1;
        throw new Error("B недоступен");
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  assert.equal(audio.src, "https://api.music.yandex.net/get-mp3/a");
  player.playNow([track("b")], 0);
  await flush();
  assert.equal(player.getSnapshot().error, "B недоступен");
  assert.equal(audio.src, "");
  const before = audio.playCalls;
  player.play();
  await flush();
  assert.equal(bAttempts, 2);
  assert.equal(audio.src, "");
  assert.equal(audio.playCalls, before);
});

test("next on last track stops the actual source", async () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  assert.equal(player.getSnapshot().isPlaying, true);
  await player.next();
  assert.equal(audio.src, "");
  assert.equal(player.getSnapshot().isPlaying, false);
  assert.equal(audio.paused, true);
});

test("late wave_next after clearQueue or new queue cannot revive playback", async () => {
  const audio = new FakeAudio();
  const next = deferred<WaveBatch>();
  let nextCalls = 0;
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      nextWave: async () => {
        nextCalls += 1;
        return next.promise;
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  const nextPromise = player.next();
  await flush();
  player.clearQueue();
  next.resolve({ sessionId: "s1", batchId: "b2", tracks: [track("b")] });
  await nextPromise;
  await flush();
  assert.equal(nextCalls, 1);
  assert.equal(player.getSnapshot().queue.length, 0);
  assert.equal(player.getSnapshot().current, null);
  assert.equal(audio.src, "");
  assert.equal(audio.playCalls, 1);
});

test("wave_next receives bounded queue history and queue stays capped", async () => {
  const audio = new FakeAudio();
  const queues: string[][] = [];
  const initial = Array.from({ length: 100 }, (_, index) => track(String(index + 1)));
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      nextWave: async (_sessionId, _batchId, queue) => {
        queues.push(queue);
        return { sessionId: "s1", batchId: "b2", tracks: [track("new1"), track("new2")] };
      },
    },
  });
  player.attachAudio();
  player.playNow(initial, 99, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  await player.next();
  await flush();
  assert.deepEqual(queues, [Array.from({ length: 50 }, (_, index) => String(51 + index))]);
  const snapshot = player.getSnapshot();
  assert.equal(snapshot.queue.length, 100);
  assert.equal(snapshot.current?.id, "new1");
  assert.equal(snapshot.queue[snapshot.index]?.id, "new1");
  assert.equal(snapshot.queue[99]?.id, "new2");
});

test("started feedback waits for successful play and skip reports actual elapsed time", async () => {
  const audio = new FakeAudio();
  const feedback: WaveFeedback[] = [];
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      waveFeedback: async (event) => {
        feedback.push(event);
        return true;
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a", 240_000), track("b", 240_000)], 0, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  assert.equal(feedback.filter((event) => event.type === "trackStarted").length, 1);
  audio.currentTime = 12.5;
  await player.next();
  const skip = feedback.find((event) => event.type === "skip");
  assert.equal(skip?.totalPlayedSeconds, 12.5);
  assert.equal(player.getSnapshot().current?.id, "b");
});

test("failed play emits no trackStarted and exposes an error", async () => {
  const audio = new FakeAudio();
  audio.playError = new Error("play failed");
  const feedback: WaveFeedback[] = [];
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      waveFeedback: async (event) => {
        feedback.push(event);
        return true;
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  assert.equal(player.getSnapshot().error, "play failed");
  assert.equal(player.getSnapshot().isPlaying, false);
  assert.equal(feedback.filter((event) => event.type === "trackStarted").length, 0);
});

test("audio error refreshes expired stream once and ignores stale source", async () => {
  const audio = new FakeAudio();
  let resolves = 0;
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => {
        resolves += 1;
        return stream(id, `https://api.music.yandex.net/get-mp3/${id}/${resolves}`);
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  assert.equal(resolves, 1);
  audio.emit("error");
  await flush();
  assert.equal(resolves, 2);
  assert.equal(audio.src, "https://api.music.yandex.net/get-mp3/a/2");
  audio.emit("error");
  await flush();
  assert.equal(resolves, 2);
  assert.match(player.getSnapshot().error ?? "", /Не удалось воспроизвести/);
});

test("wave next RPC failure stops audio instead of leaving isPlaying false with sound", async () => {
  const audio = new FakeAudio();
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      nextWave: async () => {
        throw new Error("RPC error");
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  assert.equal(player.getSnapshot().isPlaying, true);
  await player.next();
  assert.equal(audio.src, "");
  assert.equal(audio.paused, true);
  assert.equal(audio.playCalls, 1);
  assert.equal(player.getSnapshot().isPlaying, false);
  assert.equal(player.getSnapshot().isLoading, false);
  assert.equal(player.getSnapshot().error, "RPC error");
});

test("prev during pending wave next invalidates the late batch", async () => {
  const audio = new FakeAudio();
  const pending = deferred<WaveBatch>();
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      nextWave: () => pending.promise,
    },
  });
  player.attachAudio();
  player.playNow([track("a"), track("b")], 1, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  const nextPromise = player.next();
  await flush();
  assert.equal(audio.src, "");
  player.prev();
  await flush();
  assert.equal(player.getSnapshot().current?.id, "a");
  pending.resolve({ sessionId: "s1", batchId: "b2", tracks: [track("c")] });
  await nextPromise;
  await flush();
  const snapshot = player.getSnapshot();
  assert.equal(snapshot.current?.id, "a");
  assert.deepEqual(snapshot.queue.map((item) => item.id), ["a", "b"]);
  assert.equal(snapshot.isLoading, false);
  assert.equal(snapshot.error, null);
  assert.match(audio.src, /\/get-mp3\/a$/);
});

test("prev at first track clears pending wave loading and invalidates late batch", async () => {
  const audio = new FakeAudio();
  const pending = deferred<WaveBatch>();
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: async (id) => stream(id),
      nextWave: () => pending.promise,
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0, "wave", { sessionId: "s1", batchId: "b1" });
  await flush();
  const nextPromise = player.next();
  await flush();
  player.prev();
  assert.equal(player.getSnapshot().isLoading, false);
  pending.resolve({ sessionId: "s1", batchId: "b2", tracks: [track("c")] });
  await nextPromise;
  await flush();
  assert.equal(player.getSnapshot().current?.id, "a");
  assert.deepEqual(player.getSnapshot().queue.map((item) => item.id), ["a"]);
});

test("late reject of an old resume play does not affect the new playing track", async () => {
  const audio = new FakeAudio();
  const player = new Player({
    createAudio: () => audio,
    transport: { resolveStream: async (id) => stream(id) },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  audio.deferNextPlay = true;
  player.play();
  assert.ok(audio.pendingPlay);
  const oldResume = audio.pendingPlay;
  player.playNow([track("b")], 0);
  await flush();
  assert.equal(player.getSnapshot().current?.id, "b");
  assert.equal(player.getSnapshot().isPlaying, true);
  assert.equal(player.getSnapshot().error, null);
  oldResume.reject(new Error("old resume failed"));
  await flush();
  assert.equal(player.getSnapshot().current?.id, "b");
  assert.equal(player.getSnapshot().isPlaying, true);
  assert.equal(player.getSnapshot().error, null);
  assert.match(audio.src, /\/get-mp3\/b$/);
});

test("clearQueue invalidates a pending wave_start selection even with an empty queue", () => {
  const player = new Player({ transport: { resolveStream: async (id) => stream(id) } });
  const before = player.getSelectionGeneration();
  player.clearQueue();
  const afterFirst = player.getSelectionGeneration();
  assert.ok(afterFirst > before);
  player.clearQueue();
  assert.ok(player.getSelectionGeneration() > afterFirst);
});

test("audio is created lazily on first playback and reused after detach", async () => {
  const audio = new FakeAudio();
  let created = 0;
  const player = new Player({
    createAudio: () => {
      created += 1;
      return audio;
    },
    transport: { resolveStream: async (id) => stream(id) },
  });
  player.attachAudio();
  assert.equal(created, 0);
  player.playNow([track("a")], 0);
  await flush();
  assert.equal(created, 1);
  player.detachAudio();
  assert.ok(audio.removeAttributeCalls > 0);
  assert.equal(audio.src, "");
  player.attachAudio();
  player.playNow([track("b")], 0);
  await flush();
  assert.equal(created, 1);
  assert.match(audio.src, /\/get-mp3\/b$/);
});

test("single track switch clears and loads the audio source once", async () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  player.attachAudio();
  player.playNow([track("a"), track("b")], 0);
  await flush();
  assert.equal(audio.loadCalls, 1);
  const removalsBefore = audio.removeAttributeCalls;
  await player.next();
  await flush();
  assert.equal(player.getSnapshot().current?.id, "b");
  assert.equal(audio.removeAttributeCalls, removalsBefore + 1);
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.loadCalls, 3);
});

test("synchronous resolveStream throw clears loading and can retry", async () => {
  const audio = new FakeAudio();
  let resolveCalls = 0;
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: () => {
        resolveCalls += 1;
        throw new Error("sync fail");
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  assert.equal(player.getSnapshot().isLoading, false);
  assert.equal(player.getSnapshot().error, "sync fail");
  player.play();
  await flush();
  assert.equal(resolveCalls, 2);
  assert.equal(player.getSnapshot().isLoading, false);
});

test("rapid play calls deduplicate the pending stream request", async () => {
  const audio = new FakeAudio();
  const pending = deferred<StreamInfo>();
  let resolveCalls = 0;
  const player = new Player({
    createAudio: () => audio,
    transport: {
      resolveStream: () => {
        resolveCalls += 1;
        return pending.promise;
      },
    },
  });
  player.attachAudio();
  player.playNow([track("a")], 0);
  player.play();
  player.play();
  player.play();
  assert.equal(resolveCalls, 1);
  pending.resolve(stream("a"));
  await flush();
  assert.equal(audio.playCalls, 1);
  assert.equal(player.getSnapshot().isPlaying, true);
  assert.match(audio.src, /\/get-mp3\/a$/);
});

test("volume changes notify only volume subscribers and keep main snapshot stable", () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  let mainCalls = 0;
  let volumeCalls = 0;
  const stateRef = player.getSnapshot();
  const unsubscribeMain = player.subscribe(() => mainCalls += 1);
  const unsubscribeVolume = player.subscribeVolume(() => volumeCalls += 1);
  player.setVolume(0.5);
  player.setVolume(0.5);
  player.toggleMute();
  assert.equal(mainCalls, 0);
  assert.equal(volumeCalls, 2);
  assert.equal(player.getSnapshot(), stateRef);
  assert.deepEqual(player.getVolumeSnapshot(), { volume: 0.5, muted: true });
  unsubscribeMain();
  unsubscribeVolume();
});

test("time updates only notify progress subscribers and quantize to seconds", async () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  player.attachAudio();
  player.playNow([track("a")], 0);
  await flush();
  let mainCalls = 0;
  let progressCalls = 0;
  const unsubscribeMain = player.subscribe(() => mainCalls += 1);
  const unsubscribeProgress = player.subscribeProgress(() => progressCalls += 1);
  audio.currentTime = 10.2;
  audio.emit("timeupdate");
  assert.equal(mainCalls, 0);
  assert.equal(progressCalls, 1);
  assert.equal(player.getProgressSnapshot().currentTime, 10);
  audio.currentTime = 10.9;
  audio.emit("timeupdate");
  assert.equal(progressCalls, 1);
  audio.currentTime = 11;
  audio.emit("timeupdate");
  assert.equal(progressCalls, 2);
  assert.equal(player.getSnapshot().currentTime, 0);
  unsubscribeProgress();
  unsubscribeMain();
  const stateRef = player.getSnapshot();
  audio.currentTime = 12;
  audio.emit("timeupdate");
  assert.equal(player.getSnapshot(), stateRef);
  assert.equal(player.getSnapshot().currentTime, 0);
  assert.equal(player.getProgressSnapshot().currentTime, 12);
  assert.equal(player.seek(30), undefined);
  assert.equal(player.getProgressSnapshot().currentTime, 30);
});

test("prev uses actual audio time around the three second boundary", async () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  player.attachAudio();
  player.playNow([track("a"), track("b")], 1);
  await flush();
  audio.currentTime = 3.8;
  audio.emit("timeupdate");
  player.prev();
  assert.equal(player.getSnapshot().current?.id, "b");
  assert.equal(audio.currentTime, 0);
});

test("playNow caps the queue at 100 while preserving the selected track", async () => {
  const audio = new FakeAudio();
  const player = new Player({ createAudio: () => audio, transport: { resolveStream: async (id) => stream(id) } });
  player.attachAudio();
  const many = Array.from({ length: 150 }, (_, index) => track(String(index + 1)));
  player.playNow(many, 120);
  await flush();
  const snapshot = player.getSnapshot();
  assert.equal(snapshot.queue.length, 100);
  assert.equal(snapshot.current?.id, "121");
  assert.equal(snapshot.queue[snapshot.index]?.id, "121");
});

test("selection generation advances on user switches and queue clear", async () => {
  const audio = new FakeAudio();
  const player = new Player({
    createAudio: () => audio,
    transport: { resolveStream: async (id) => stream(id) },
  });
  player.attachAudio();
  const initial = player.getSelectionGeneration();
  player.playNow([track("a")], 0);
  await flush();
  const afterPlay = player.getSelectionGeneration();
  assert.ok(afterPlay > initial);
  player.playNow([track("a"), track("b")], 1);
  await flush();
  const afterSwitch = player.getSelectionGeneration();
  assert.ok(afterSwitch > afterPlay);
  player.prev();
  await flush();
  const afterPrev = player.getSelectionGeneration();
  assert.ok(afterPrev > afterSwitch);
  player.clearQueue();
  assert.ok(player.getSelectionGeneration() > afterPrev);
});
