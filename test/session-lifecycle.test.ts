
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_DISMISS_MS, VoiceSession, sessionFor, stopAllSessions } from "../session";
import plugin from "../server";

const audio = vi.hoisted(() => ({
  startMic: vi.fn(),
  closeMs: 20,
}));

vi.mock("../audio", () => ({
  BARGE_IN_CHUNKS: 5,
  BARGE_IN_RMS: 0.04,
  startMic: audio.startMic,
  Player: class {
    readonly ready = Promise.resolve("worklet");
    playing = false;
    hasQueuedSpeech = false;
    onActive: (() => void) | null = null;
    onIdle: (() => void) | null = null;
    enqueue(data: string) { atob(data); }
    interrupt() {}
    level() {
      return 0;
    }
    async close() {
      await new Promise((r) => setTimeout(r, audio.closeMs));
    }
  },
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const READY = JSON.stringify({ type: "READY", inputHz: 24000, outputHz: 24000 });

class MockBrowserSocket {
  static OPEN = 1;
  readyState = 1;
  onmessage!: (event: { data: string }) => Promise<void>;
  onerror!: () => void;
  onclose!: (event: { code: number; reason: string }) => void;
  sent: string[] = [];
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

let sockets: MockBrowserSocket[] = [];

beforeEach(() => {
  sockets = [];
  audio.closeMs = 20;
  vi.stubGlobal("WebSocket", MockBrowserSocket);
  vi.stubGlobal("window", { location: { href: "http://localhost" } });
  audio.startMic.mockImplementation(async () => async () => {});
});

afterEach(async () => {
  vi.useRealTimers();
  await stopAllSessions().catch(() => {});
  await sleep(50);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("VoiceSession lifecycle", () => {
  it("starts and returns to the off state with an explicit empty confirmation", async () => {
    const session = sessionFor("thr_empty_prompt");
    expect(session.state.confirmation).toBeNull();
    await session.start();
    expect(session.state.confirmation).toBeNull();
    await session.stop();
    expect(session.state.confirmation).toBeNull();
  });

  it.each(["disconnect", "end", "stop"])("routes only current confirmation controls and clears on %s", async (reason) => {
    const session = sessionFor("thr_prompt");
    await session.start();
    const socket = sockets.at(-1)!;
    await socket.onmessage({ data: READY });
    const show = (id: string) => socket.onmessage({ data: JSON.stringify({
      type: "CONFIRMATION", request: { id, name: "send_to_agent", message: "run tests", heard: "run tests" },
    }) });
    await show("first");
    await show("second");
    session.decide("CONFIRM", "first");
    session.decide("CANCEL", "second");
    await socket.onmessage({ data: JSON.stringify({ type: "CONFIRMATION", request: null }) });
    expect(session.state.confirmation).toBeNull();
    await show("third");
    session.decide("CONFIRM", "third");
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "CANCEL", requestId: "second" }, { type: "CONFIRM", requestId: "third" },
    ]);
    if (reason === "disconnect") socket.onclose({ code: 1006, reason: "" });
    if (reason === "end") await socket.onmessage({ data: JSON.stringify({ type: "ENDED" }) });
    if (reason === "stop") await session.stop();
    expect(session.state.confirmation).toBeNull();
    session.decide("CONFIRM", "third");
    expect(socket.sent.filter((s) => s.includes("CONFIRM"))).toHaveLength(1);
  });

  it.each(["{", JSON.stringify({ type: "AUDIO", base64Data: "%%%" })])("closes on malformed frame %s", async (data) => {
    const session = sessionFor("thr_badframe");
    await session.start();
    const socket = sockets.at(-1)!;
    await socket.onmessage({ data: READY });
    await socket.onmessage({ data });
    expect(session.state.phase).toBe("error");
    expect(session.state.caption).toMatch(/Invalid voice data/);
    expect(socket.readyState).toBe(3);
  });

  it("releases ownership when the prior thread fails to stop", async () => {
    audio.startMic.mockImplementationOnce(async () => async () => {
      throw new Error("track already ended");
    });

    const a = sessionFor("thr_wedge_a");
    await a.start();
    await sockets[0]!.onmessage({ data: READY });
    expect(a.state.phase).toBe("listening");

    const b = sessionFor("thr_wedge_b");
    await b.start();
    expect(b.state.phase).toBe("error");
    const socketsBeforeRetry = sockets.length;

    await b.start();
    expect(sockets.length).toBe(socketsBeforeRetry + 1);
    expect(b.state.phase).toBe("connecting");
  });

  it("recovers from a synchronous socket construction error", async () => {
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          throw new Error("SecurityError: blocked by CSP");
        }
      },
    );
    const s = new VoiceSession("thr_wedge_ws");
    await s.start();
    expect(s.state.phase).toBe("error");
    await s.stop();
    expect(s.state.phase).toBe("off");
    vi.stubGlobal("WebSocket", MockBrowserSocket);
    await s.start();
    expect(sockets).toHaveLength(1);
    await s.stop();
  });

  it.each([1006, 1011, 1012])("reports abnormal close %i after READY", async (code) => {
    const s = new VoiceSession("thr_reload_1012");
    await s.start();
    await sockets[0]!.onmessage({ data: READY });
    expect(s.state.phase).toBe("listening");

    sockets[0]!.readyState = 3;
    sockets[0]!.onclose({ code, reason: code === 1012 ? "Service Restart" : "" });
    await sleep(40);
    expect(s.state.phase).toBe("error");
    expect(s.state.caption).toContain(String(code));
  });

  it("keeps the reason when error precedes close", async () => {
    const s = new VoiceSession("thr_onerror_swallows");
    await s.start();

    sockets[0]!.onerror();
    sockets[0]!.readyState = 3;
    sockets[0]!.onclose({ code: 1008, reason: "Forbidden" });
    await sleep(40);
    expect(s.state.phase).toBe("error");
    expect(s.state.caption).toContain("1008");
    expect(s.state.caption).toContain("Forbidden");
  });

  it.each(["stop", "stopAll"])("cancels error dismissal when %s races teardown", async (action) => {
    vi.useFakeTimers();
    try {
      const s = sessionFor("thr_stop_during_err");
      const startP = s.start();
      await vi.advanceTimersByTimeAsync(0);
      await startP;
      const readyP = sockets[0]!.onmessage({ data: READY });
      await vi.advanceTimersByTimeAsync(0);
      await readyP;
      expect(s.state.phase).toBe("listening");

      const errP = sockets[0]!.onmessage({ data: JSON.stringify({ type: "ERROR", message: "Upstream dropped" }) });

      const stopP = action === "stop" ? s.stop() : stopAllSessions();
      await vi.advanceTimersByTimeAsync(30);
      await Promise.all([errP, stopP]);

      expect(s.state.phase).toBe("off");
      expect(s.state.caption).toBe("");
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(ERROR_DISMISS_MS);
      expect(s.state.phase).toBe("off");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains an abandoned permission request before the next capture", async () => {
    let resolveFirstMic!: (stop: () => Promise<void>) => void;
    let activeMics = 0;
    let maxConcurrentMics = 0;
    let firstMicResolved = false;

    audio.startMic
      .mockImplementationOnce(
        () =>
          new Promise<() => Promise<void>>((resolve) => {
            resolveFirstMic = (stop) => {
              activeMics++;
              maxConcurrentMics = Math.max(maxConcurrentMics, activeMics);
              firstMicResolved = true;
              resolve(async () => {
                await stop();
                activeMics--;
              });
            };
          }),
      )
      .mockImplementationOnce(async () => {
        activeMics++;
        maxConcurrentMics = Math.max(maxConcurrentMics, activeMics);
        return async () => {
          activeMics--;
        };
      });

    const s = new VoiceSession("thr_mic_overlap");
    await s.start();
    const firstReady = sockets[0]!.onmessage({ data: READY });
    await sleep(5);

    await s.stop();
    expect(s.state.phase).toBe("off");
    expect(firstMicResolved).toBe(false);

    await s.start();
    const secondReady = sockets[1]!.onmessage({ data: READY });
    await sleep(5);
    expect(activeMics).toBe(0);

    resolveFirstMic(async () => {});
    await Promise.all([firstReady, secondReady]);
    expect(activeMics).toBe(1);
    expect(maxConcurrentMics).toBe(1);
    await s.stop();
  });
});

describe("server handshake", () => {
  it("does not replay stale status on READY", async () => {
    class FakeUpstream {
      static last: FakeUpstream | null = null;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(readonly url: string) {
        FakeUpstream.last = this;
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", Object.assign(FakeUpstream, { OPEN: 1 }));

    const { bb, harness } = createFakePluginHost({
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ id: "thr_status1", status: "active" }),
          output: async () => ({ output: "Working..." }),
          interactions: { list: async () => [] },
        },
        plugins: {
          experimental_discoverRpc: async () => [
            {
              pluginId: "mock-conn",
              method: "realtimeConnection",
              outputSchema: { properties: { protocol: { const: "openai-realtime" } } },
            },
          ],
          callRpc: async () => ({
            protocol: "openai-realtime",
            url: "wss://example.invalid/realtime",
            headers: {},
            model: "gpt-realtime-2",
          }),
        },
      } as never,
    });
    await plugin(bb);

    const browser = await harness.experimental_openWebSocket("/session?threadId=thr_status1");
    await sleep(10);

    const upstream = FakeUpstream.last!;
    expect(upstream).not.toBeNull();
    upstream.readyState = 1;
    upstream.onopen?.();

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_status1", status: "idle" }),
      lastAssistantText: "All done!",
    });

    upstream.onmessage?.({ data: JSON.stringify({ type: "session.updated" }) });
    await sleep(10);

    const browserMessages = browser.sent.map((m) => JSON.parse(String(m)) as Record<string, unknown>);
    const statuses = browserMessages
      .filter((m) => m.type === "AGENT_STATUS")
      .map((m) => m.status);
    expect(statuses).toEqual(["idle"]);
    browser.close();
  });
});
