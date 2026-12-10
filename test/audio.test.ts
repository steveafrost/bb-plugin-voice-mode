import { afterEach, expect, it, vi } from "vitest";
import { Audibility, Player, startMic, workletSource } from "../audio";

afterEach(() => vi.unstubAllGlobals());

const RATE = 24000;
const chunk = (ms: number, value = 8000) => {
  const pcm = new Int16Array((RATE * ms) / 1000).fill(value);
  return Buffer.from(pcm.buffer).toString("base64");
};

/** A fake AudioContext without AudioWorklet, so Player uses its ScriptProcessor fallback. */
function scriptContext() {
  const state = { now: 0, processor: null as null | { onaudioprocess: ((e: unknown) => void) | null } };
  class Context {
    sampleRate = RATE;
    destination = {};
    get currentTime() { return state.now; }
    createScriptProcessor() {
      const p = { onaudioprocess: null, connect() {}, disconnect() {} };
      state.processor = p;
      return p;
    }
    close() { return Promise.resolve(); }
  }
  /** Renders `frames` samples at the current time and returns them. */
  const render = (frames = 2048) => {
    const out = new Float32Array(frames);
    state.processor!.onaudioprocess!({ outputBuffer: { getChannelData: () => out } });
    state.now += frames / RATE;
    return out;
  };
  return { Context, state, render };
}

it("plays through the ScriptProcessor fallback, reports audibility, and goes silent on interrupt", async () => {
  const { Context, render } = scriptContext();
  vi.stubGlobal("AudioContext", Context);
  const player = new Player(RATE);
  expect(await player.ready).toBe("script");
  const active = vi.fn();
  const idle = vi.fn();
  player.onActive = active;
  player.onIdle = idle;
  for (let i = 0; i < 25; i++) player.enqueue(chunk(20), i * 480);
  let audible = 0;
  for (let i = 0; i < 6; i++) audible += render().filter((x) => Math.abs(x) > 0.1).length;
  // 500 ms queued, 150 ms start-up reserve, 512 ms rendered.
  expect(audible / RATE).toBeGreaterThan(0.35);
  expect(active).toHaveBeenCalledTimes(1);
  expect(player.playing).toBe(true);
  expect(player.hasQueuedSpeech).toBe(true);
  player.interrupt();
  expect(player.hasQueuedSpeech).toBe(false);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(player.level()).toBe(0);
  const after = render();
  expect(after.slice(200).every((x) => x === 0)).toBe(true);
  expect(active).toHaveBeenCalledTimes(1);
  expect(player.playing).toBe(false);
  // Fresh audio is reported again after the interruption.
  for (let i = 0; i < 25; i++) player.enqueue(chunk(20), 20000 + i * 480);
  for (let i = 0; i < 4; i++) render();
  expect(active).toHaveBeenCalledTimes(2);
});

it("keeps queued speech interruptible after 350 ms of quiet PCM without showing Speaking", async () => {
  const { Context, render } = scriptContext();
  vi.stubGlobal("AudioContext", Context);
  const player = new Player(RATE);
  await player.ready;
  const active = vi.fn();
  const idle = vi.fn();
  player.onActive = active;
  player.onIdle = idle;
  player.enqueue(chunk(200));
  player.enqueue(chunk(900, 0));
  player.enqueue(chunk(200));

  render(RATE * 0.34); // 140 ms reserve plus the first 200 ms of speech.
  expect(player.playing).toBe(true);
  render(RATE * 0.6);
  expect(player.playing).toBe(false);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(player.hasQueuedSpeech).toBe(true);

  player.interrupt();
  expect(player.hasQueuedSpeech).toBe(false);
  expect(render(RATE).every((x) => x === 0)).toBe(true);
  expect(active).toHaveBeenCalledTimes(1);
});

it("clears queued speech at the last loud sample, before the silent PCM tail drains", async () => {
  const { Context, render } = scriptContext();
  vi.stubGlobal("AudioContext", Context);
  const player = new Player(RATE);
  await player.ready;
  expect(player.hasQueuedSpeech).toBe(false);
  const pcm = new Int16Array(RATE).fill(8000, 0, RATE / 5);
  player.enqueue(Buffer.from(pcm.buffer).toString("base64"));
  expect(player.hasQueuedSpeech).toBe(true);
  render(RATE * 0.34);
  expect(player.hasQueuedSpeech).toBe(false);
  render(RATE * 0.4);
  expect(player.playing).toBe(false);
  expect((await player.stats()).buffered).toBeGreaterThan(0);
  expect(player.hasQueuedSpeech).toBe(false);
  render(RATE);
  expect((await player.stats()).buffered).toBe(0);
  expect(player.hasQueuedSpeech).toBe(false);
});

it("treats empty audio with a position as the start of a pause, not as an underrun", async () => {
  const { Context, render } = scriptContext();
  vi.stubGlobal("AudioContext", Context);
  const player = new Player(RATE);
  await player.ready;
  for (let i = 0; i < 10; i++) player.enqueue(chunk(20), i * 480);
  player.enqueue("", 4800);
  for (let i = 0; i < 4; i++) render();
  expect((await player.stats()).underruns).toBe(0);
});

it("plays audio without positions after a fixed start reserve", async () => {
  const { Context, render } = scriptContext();
  vi.stubGlobal("AudioContext", Context);
  const player = new Player(RATE);
  await player.ready;
  player.enqueue(chunk(500));
  const out = render(24000);
  const first = out.findIndex((x) => x !== 0);
  expect(first / RATE).toBeCloseTo(0.14, 2);
  // Only the 3 ms fade-in is quieter.
  expect(out.slice(first + 72, first + 11800).every((x) => x > 0.2)).toBe(true);
});

it("ships a self-contained worklet that plays, flushes and posts audibility", () => {
  const posted: unknown[] = [];
  const processors = new Map<string, new () => { port: { onmessage: (e: { data: unknown }) => void }; process(i: unknown, o: Float32Array[][]): boolean }>();
  class AudioWorkletProcessor {
    port = { onmessage: (_e: { data: unknown }) => {}, postMessage: (m: unknown) => posted.push(m) };
  }
  const load = new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    `"use strict"; let currentFrame = 0;\n${workletSource()}\nreturn (frame) => { currentFrame = frame; };`,
  );
  const setFrame = load(AudioWorkletProcessor, (name: string, cls: never) => processors.set(name, cls), RATE);
  expect([...processors.keys()].sort()).toEqual(["bb-voice-player", "mic-capture"]);

  const mic = new (processors.get("mic-capture")!)();
  for (let q = 0; q < 8; q++) mic.process([[new Float32Array(128).fill(0.25)]], []);
  expect(posted.shift()).toEqual(new Float32Array(1024).fill(0.25));
  const player = new (processors.get("bb-voice-player")!)();
  const frame = new Float32Array(480).fill(0.5);
  for (let i = 0; i < 20; i++) player.port.onmessage({ data: { t: "pcm", d: frame.slice(), p: i * 480 } });
  let loud = 0;
  for (let q = 0; q < 100; q++) {
    const out = [[new Float32Array(128)]];
    setFrame(q * 128);
    player.process([], out);
    loud += out[0][0].filter((x) => x > 0.4).length;
  }
  expect(loud).toBeGreaterThan(9000);
  const events = (type: string) => posted.filter((m) => (m as { t?: string }).t === type);
  expect(events("audible")).toEqual([expect.objectContaining({ on: true, generation: 0 })]);
  expect(events("queuedSpeech")).toEqual([{ t: "queuedSpeech", on: true, generation: 0 }]);
  player.port.onmessage({ data: { t: "flush", generation: 1 } });
  const out = [[new Float32Array(128)]];
  setFrame(100 * 128);
  player.process([], out);
  expect(out[0][0].some((x) => x !== 0)).toBe(true); // Fade tail still renders.
  expect(out[0][0].slice(72).every((x) => x === 0)).toBe(true);
  expect(events("audible")).toHaveLength(1);
  expect(events("queuedSpeech")).toHaveLength(2);
  expect(events("queuedSpeech").at(-1)).toEqual({ t: "queuedSpeech", on: false, generation: 1 });
});

it("ignores stale worklet events after interrupt and reports the next playback", async () => {
  const { Context } = scriptContext();
  let port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn>; close: () => void };
  vi.stubGlobal("AudioContext", class extends Context {
    audioWorklet = { addModule: vi.fn() };
  });
  vi.stubGlobal("AudioWorkletNode", class {
    constructor() {
      port = { onmessage: null, postMessage: vi.fn(), close() {} };
    }
    get port() { return port; }
    connect() {}
    disconnect() {}
  });
  const player = new Player(RATE);
  expect(await player.ready).toBe("worklet");
  const active = vi.fn();
  const idle = vi.fn();
  player.onActive = active;
  player.onIdle = idle;
  const emit = (data: unknown) => port.onmessage?.({ data });
  emit({ t: "queuedSpeech", on: true, generation: 0 });
  expect(player.hasQueuedSpeech).toBe(true);
  expect(player.playing).toBe(false);
  emit({ t: "audible", on: true, generation: 0, level: 0.5 });
  expect(player.playing).toBe(true);
  player.interrupt();
  expect(port!.postMessage).toHaveBeenCalledWith({ t: "flush", generation: 1 }, []);
  expect(idle).toHaveBeenCalledTimes(1);
  emit({ t: "queuedSpeech", on: true, generation: 0 });
  expect(player.hasQueuedSpeech).toBe(false);
  emit({ t: "audible", on: true, generation: 0, level: 0.5 });
  expect(active).toHaveBeenCalledTimes(1);
  expect(player.playing).toBe(false);
  emit({ t: "audible", on: true, generation: 1, level: 0.25 });
  emit({ t: "audible", on: false, generation: 0, level: 0 });
  expect(active).toHaveBeenCalledTimes(2);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(player.level()).toBe(0.25);
  emit({ t: "queuedSpeech", on: true, generation: 1 });
  emit({ t: "queuedSpeech", on: false, generation: 0 });
  expect(player.hasQueuedSpeech).toBe(true);
  emit({ t: "queuedSpeech", on: false, generation: 1 });
  expect(player.hasQueuedSpeech).toBe(false);
  expect(player.level()).toBe(0.25);
  await player.close();
  expect(port!.onmessage).toBeNull();
});

it("falls back to ScriptProcessor when a worklet module is blocked", async () => {
  const { Context, state } = scriptContext();
  vi.stubGlobal("AudioContext", class extends Context {
    audioWorklet = { addModule: vi.fn().mockRejectedValue(new Error("blocked by CSP")) };
  });
  const player = new Player(RATE);
  expect(await player.ready).toBe("script");
  expect(state.processor?.onaudioprocess).toBeTypeOf("function");
  await player.close();
  expect(state.processor?.onaudioprocess).toBeNull();
});

it("needs sustained quiet before reporting the voice idle", () => {
  const a = new Audibility(RATE * 0.35, 0.004);
  expect(a.update(0.1, 128)).toBe(true);
  for (let i = 0; i < 60; i++) expect(a.update(0, 128)).toBe(false);
  let changed = false;
  for (let i = 0; i < 10; i++) changed ||= a.update(0, 128);
  expect(changed).toBe(true);
  expect(a.audible).toBe(false);
});

it("resumes a suspended playback context and leaves a running one alone", async () => {
  const { Context } = scriptContext();
  const resume = vi.fn(() => Promise.resolve());
  let state = "suspended";
  class Suspendable extends Context {
    get state() { return state; }
    resume = resume;
  }
  vi.stubGlobal("AudioContext", Suspendable);
  const player = new Player(RATE);
  await player.ready;
  expect(resume).toHaveBeenCalledTimes(1);
  player.enqueue(chunk(20), 0);
  expect(resume).toHaveBeenCalledTimes(2);
  state = "running";
  player.enqueue(chunk(20), 480);
  expect(resume).toHaveBeenCalledTimes(2);
});

it("releases the mic and its context when setup fails after permission", async () => {
  const stop = vi.fn();
  const close = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }, { stop }] }) },
  });
  vi.stubGlobal("AudioContext", class {
    state = "running";
    close = close;
    createMediaStreamSource() {
      throw new Error("sample rates differ");
    }
  });
  await expect(startMic(RATE, () => false, () => {})).rejects.toThrow("sample rates differ");
  expect(stop).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
});

it("releases the mic when the capture context cannot be created", async () => {
  const stop = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
  vi.stubGlobal("AudioContext", class {
    constructor() {
      throw new Error("unsupported rate");
    }
  });
  await expect(startMic(RATE, () => false, () => {})).rejects.toThrow("unsupported rate");
  expect(stop).toHaveBeenCalledTimes(1);
});
