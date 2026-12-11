// Start, stop and cleanup overlap in real use: closing an AudioContext takes
// time, and a double click or click plus shortcut calls start() twice.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ERROR_DISMISS_MS, sessionFor, stopAllSessions, undockedSession } from "../session";

const audio = vi.hoisted(() => ({ startMic: vi.fn(), closeMs: 20, closes: 0 }));

vi.mock("../audio", () => ({
  BARGE_IN_CHUNKS: 5,
  BARGE_IN_RMS: 0.04,
  startMic: audio.startMic,
  Player: class {
    readonly ready = Promise.resolve("worklet");
    playing = false;
    hasQueuedSpeech = false;
    onActive = null;
    onIdle = null;
    enqueue() {}
    interrupt() {}
    level() {
      return 0;
    }
    // AudioContext.close() takes real time.
    async close() {
      await sleep(audio.closeMs);
      audio.closes++;
    }
  },
}));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const READY = JSON.stringify({ type: "READY", inputHz: 24000, outputHz: 24000 });

class Socket {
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
let sockets: Socket[] = [];
let mic = { starts: 0, stops: 0 };
const socketsFor = (threadId: string) => sockets.filter((socket) => socket.url.includes(threadId));

beforeEach(() => {
  sockets = [];
  mic = { starts: 0, stops: 0 };
  audio.closes = 0;
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { location: { href: "http://localhost" } });
  audio.startMic.mockImplementation(async () => {
    mic.starts++;
    return async () => {
      mic.stops++;
    };
  });
});

afterEach(async () => {
  await stopAllSessions();
  await sleep(audio.closeMs * 2);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("opens one socket for a double start while another thread's session is stopping, and End stops it", async () => {
  const a = sessionFor("thr_race_a");
  await a.start();
  await socketsFor("thr_race_a")[0].onmessage({ data: READY });
  expect(a.state.phase).toBe("listening");

  const b = sessionFor("thr_race_b");
  const first = b.start();
  await sleep(5);
  const second = b.start(); // a second click or the shortcut, while A is still closing
  await Promise.all([first, second]);
  const forB = socketsFor("thr_race_b");
  expect(forB).toHaveLength(1);

  await forB[0].onmessage({ data: READY });
  expect(b.state.phase).toBe("listening");
  await b.stop();
  expect(b.state.phase).toBe("off");
  expect(forB[0].readyState).toBe(3);
  expect(mic).toEqual({ starts: 2, stops: 2 });
});

it("does not connect when stop() lands while start() waits for another session to end", async () => {
  const a = sessionFor("thr_race_c");
  await a.start();
  await socketsFor("thr_race_c")[0].onmessage({ data: READY });

  const b = sessionFor("thr_race_d");
  const starting = b.start();
  await sleep(5);
  await b.stop();
  await starting;
  expect(socketsFor("thr_race_d")).toHaveLength(0);
  expect(b.state.phase).toBe("off");

  // The abandoned start does not block the next one.
  await b.start();
  expect(socketsFor("thr_race_d")).toHaveLength(1);
  expect(b.state.phase).toBe("connecting");
});

it("keeps a restarted session's state when the previous run finishes its cleanup late", async () => {
  const session = sessionFor("thr_race_e");
  await session.start();
  const [old] = socketsFor("thr_race_e");
  await old.onmessage({ data: READY });
  // The server fails the session; cleanup now waits on the mic and the player.
  const failing = old.onmessage({ data: JSON.stringify({ type: "ERROR", message: "boom" }) });
  await session.start();
  expect(session.state.phase).toBe("connecting");
  const [, next] = socketsFor("thr_race_e");
  await next.onmessage({ data: READY });

  await failing;
  expect(session.state).toMatchObject({ phase: "listening", caption: "" });
  expect(next.readyState).toBe(1);

  // The new run is still the one End stops.
  await session.stop();
  expect(next.readyState).toBe(3);
  expect(session.state.phase).toBe("off");
});

it("shows an error with no composer on screen, then clears it without a pill mounted", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const session = sessionFor("thr_race_f");
    void session.start();
    await vi.advanceTimersByTimeAsync(0);
    const [socket] = socketsFor("thr_race_f");
    void socket.onmessage({ data: JSON.stringify({ type: "ERROR", message: "Missing OpenAI API key" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state).toMatchObject({ phase: "error", caption: "Missing OpenAI API key" });
    expect(undockedSession()).toBe(session);

    // A composer of its thread on screen shows the error itself.
    const release = session.retain();
    expect(undockedSession()).toBeNull();
    release();

    await vi.advanceTimersByTimeAsync(ERROR_DISMISS_MS - 1);
    expect(session.state.phase).toBe("error");
    await vi.advanceTimersByTimeAsync(1);
    expect(session.state).toMatchObject({ phase: "off", caption: "" });
    expect(undockedSession()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("does not let an old error's timer clear a session that was restarted", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const session = sessionFor("thr_race_g");
    void session.start();
    await vi.advanceTimersByTimeAsync(0);
    void socketsFor("thr_race_g")[0].onmessage({ data: JSON.stringify({ type: "ERROR", message: "boom" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.phase).toBe("error");
    void session.start();
    await vi.advanceTimersByTimeAsync(ERROR_DISMISS_MS);
    expect(session.state.phase).toBe("connecting");
  } finally {
    vi.useRealTimers();
  }
});

// Teardown takes real time (the mic's tracks stop, the AudioContext closes), and
// every way into it has to be waited for, or two runs hold the mic at once.
it("makes a second stop() wait for the teardown the first one started", async () => {
  const session = sessionFor("thr_race_h");
  await session.start();
  await socketsFor("thr_race_h")[0].onmessage({ data: READY });

  const first = session.stop();
  await session.stop(); // a second click on End, or the window closing
  expect(mic.stops).toBe(1);
  expect(audio.closes).toBe(1);
  expect(session.state.phase).toBe("off");
  await first;
});

it("does not connect a restart until the previous run has let go of the mic and its player", async () => {
  const session = sessionFor("thr_race_i");
  await session.start();
  await socketsFor("thr_race_i")[0].onmessage({ data: READY });

  const stopping = session.stop();
  const starting = session.start(); // the shortcut, twice in a row
  await sleep(5);
  expect(socketsFor("thr_race_i")).toHaveLength(1);
  expect(audio.closes).toBe(0);
  await starting;
  expect(mic.stops).toBe(1);
  expect(audio.closes).toBe(1);
  expect(socketsFor("thr_race_i")).toHaveLength(2);
  expect(session.state.phase).toBe("connecting");
  await stopping;
});

it("makes stop() and the next start() wait for a teardown the server started", async () => {
  const session = sessionFor("thr_race_j");
  await session.start();
  const [socket] = socketsFor("thr_race_j");
  await socket.onmessage({ data: READY });

  // The backend ends the session (idle limit); cleanup now waits on the mic and the player.
  const ended = socket.onmessage({ data: JSON.stringify({ type: "ENDED" }) });
  await session.stop();
  expect(audio.closes).toBe(1);
  await ended;

  await session.start();
  const [, next] = socketsFor("thr_race_j");
  await next.onmessage({ data: READY });
  const ending = next.onmessage({ data: JSON.stringify({ type: "ENDED" }) });
  await session.start();
  expect(audio.closes).toBe(2);
  expect(socketsFor("thr_race_j")).toHaveLength(3);
  await ending;
});

it("cancels a start() that a stop() overtakes while it waits for its own previous run", async () => {
  const session = sessionFor("thr_race_k");
  await session.start();
  await socketsFor("thr_race_k")[0].onmessage({ data: READY });

  void session.stop();
  const starting = session.start();
  await sleep(5);
  await session.stop();
  await starting;
  expect(socketsFor("thr_race_k")).toHaveLength(1);
  expect(session.state.phase).toBe("off");
});

it("reports a failed teardown to the stop() that ran it, and to nobody waiting behind it", async () => {
  audio.startMic.mockImplementation(async () => async () => {
    await sleep(5);
    throw new Error("track already ended");
  });
  const session = sessionFor("thr_race_l");
  await session.start();
  await socketsFor("thr_race_l")[0].onmessage({ data: READY });

  const first = session.stop();
  const second = session.stop();
  const restart = session.start();
  await expect(first).rejects.toThrow("track already ended");
  await expect(second).resolves.toBeUndefined();
  await expect(restart).resolves.toBeUndefined();
  expect(socketsFor("thr_race_l")).toHaveLength(2);
});
