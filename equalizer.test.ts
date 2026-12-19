import assert from "node:assert/strict";
import { test } from "node:test";
import { clampEqDb, EQ_FREQUENCIES, EQ_SMOOTHING, Equalizer, presetBands } from "./equalizer.ts";

function param() {
  return {
    value: 0,
    targetCalls: [] as Array<{ value: number; time: number; constant: number }>,
    setTargetAtTime(value: number, time: number, constant: number) {
      this.value = value;
      this.targetCalls.push({ value, time, constant });
    },
  };
}

function node() {
  return {
    connected: [] as unknown[],
    disconnected: 0,
    connect(destination: unknown) {
      this.connected.push(destination);
      return destination;
    },
    disconnect() {
      this.disconnected += 1;
    },
  };
}

class FakeAudioContext {
  currentTime = 1.5;
  destination = node();
  filters: Array<ReturnType<typeof node> & { type: string; frequency: ReturnType<typeof param>; gain: ReturnType<typeof param>; Q: ReturnType<typeof param> }> = [];
  sources: Array<ReturnType<typeof node> & { audio: unknown }> = [];
  suspendCalls = 0;
  resumeCalls = 0;
  closeCalls = 0;

  createBiquadFilter() {
    const filter = {
      ...node(),
      type: "",
      frequency: param(),
      gain: param(),
      Q: param(),
    };
    this.filters.push(filter);
    return filter;
  }

  createMediaElementSource(audio: unknown) {
    const source = { ...node(), audio };
    this.sources.push(source);
    return source;
  }

  suspend() {
    this.suspendCalls += 1;
    return Promise.resolve();
  }

  resume() {
    this.resumeCalls += 1;
    return Promise.resolve();
  }

  close() {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

test("equalizer graph is lazy, uses five peaking bands, smooth gains and no FFT", () => {
  const context = new FakeAudioContext();
  let contexts = 0;
  const equalizer = new Equalizer({
    createContext: () => {
      contexts += 1;
      return context as unknown as AudioContext;
    },
  });
  assert.equal(contexts, 0);
  equalizer.setBands([0, 0, 0, 0, 0]);
  assert.equal(contexts, 0);

  equalizer.setBands([9, -9, 3, 2, 1, 5]);
  assert.equal(equalizer.ensureGraph(), true);
  assert.equal(contexts, 1);
  assert.equal(context.filters.length, 5);
  assert.deepEqual(context.filters.map((filter) => filter.frequency.value), [...EQ_FREQUENCIES]);
  assert.deepEqual(context.filters.map((filter) => filter.type), ["peaking", "peaking", "peaking", "peaking", "peaking"]);
  assert.deepEqual(context.filters.map((filter) => filter.gain.value), [6, -6, 3, 2, 1]);
  assert.equal("createAnalyser" in context, false);

  equalizer.setBands([-6, 0, 2.5, 0, 6]);
  for (const [index, filter] of context.filters.entries()) {
    assert.equal(filter.gain.targetCalls.length, 1);
    assert.deepEqual(filter.gain.targetCalls[0], { value: [-6, 0, 2.5, 0, 6][index], time: context.currentTime, constant: EQ_SMOOTHING });
  }
  assert.equal(clampEqDb(Number.NaN), 0);
  assert.deepEqual(presetBands("vocal"), [-1, 0, 3, 2, 0]);
});

test("equalizer attaches one source, suspends on pause and releases on dispose", () => {
  const context = new FakeAudioContext();
  const equalizer = new Equalizer({ createContext: () => context as unknown as AudioContext });
  const audio = {} as unknown as HTMLMediaElement;
  assert.equal(equalizer.attach(audio), true);
  assert.equal(equalizer.isAttachedTo(audio), true);
  assert.equal(context.sources.length, 1);
  assert.equal(context.sources[0]?.audio, audio);
  assert.equal(context.sources[0]?.connected[0], context.filters[0]);
  assert.equal(equalizer.attach(audio), true);
  assert.equal(context.sources.length, 1);

  equalizer.setPaused(true);
  equalizer.setPaused(true);
  assert.equal(context.suspendCalls, 1);
  equalizer.setPaused(false);
  assert.equal(context.resumeCalls, 1);

  equalizer.dispose();
  assert.equal(equalizer.isAttachedTo(audio), false);
  assert.equal(context.closeCalls, 1);
  assert.ok(context.filters.every((filter) => filter.disconnected === 1));
  assert.equal(context.sources[0]?.disconnected, 1);

  assert.equal(equalizer.ensureGraph(), true);
  assert.equal(context.filters.length, 10);
});

test("equalizer creation failure falls back without throwing", () => {
  const equalizer = new Equalizer({
    createContext: () => {
      throw new Error("no web audio");
    },
  });
  assert.equal(equalizer.ensureGraph(), false);
  assert.equal(equalizer.attach({} as unknown as HTMLMediaElement), false);
});
