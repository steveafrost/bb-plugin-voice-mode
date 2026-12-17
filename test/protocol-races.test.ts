import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";

const THREAD = "thr_qa01";
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const thread = (status: "idle" | "active" | "starting" | "error" = "idle") =>
  makeThreadResponse({ id: THREAD, status, title: "QA Thread" });

const sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: Record<string, any>[] = [];
  closed = false;
  onopen!: () => void;
  onmessage!: (event: { data: string | ArrayBuffer }) => void;
  onerror!: () => void;
  onclose!: (event: { code: number }) => void;
  constructor(readonly url: string, readonly init: { headers: Record<string, string> }) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose({ code: 1000 });
  }
  emit(data: unknown, binary = false) {
    const text = JSON.stringify(data);
    this.onmessage({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  content(serverContent: unknown) {
    this.emit({ serverContent }, true);
  }
  result(id: string): string | undefined {
    return this.sent.flatMap((m) => m.toolResponse?.functionResponses ?? [])
      .find((r) => r.id === id)?.response.result;
  }
  confirm(requestId: string, id = "confirm") {
    this.call(id, "confirm_agent_request", { requestId });
  }
  call(id: string, name: string, args = {}) {
    this.emit({ toolCall: { functionCalls: [{ id, name, args }] } }, true);
  }
}

const tempDirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function startSession(opts: {
  protocol?: "realtime" | "live" | "gemini";
  messageText?: "verbatim" | "rewritten";
  send?: (args: unknown) => Promise<unknown>;
  stop?: (args: unknown) => Promise<unknown>;
  status?: "idle" | "active";
} = {}) {
  const gemini = !opts.protocol || opts.protocol === "gemini";
  const live = opts.protocol === "live";
  const { bb, harness } = createFakePluginHost({
    pluginId: "voice-mode",
    settings: gemini ? { geminiApiKey: "fake-gemini-key" } : { openaiApiKey: "fake-openai" },
    sdk: {
      threads: {
        get: async () => thread(opts.status ?? "idle"),
        output: async () => ({ output: "Initial output" }),
        send: opts.send ?? (async () => ({})),
        stop: opts.stop ?? (async () => ({})),
        interactions: { list: async () => [] },
      },
      plugins: {
        experimental_discoverRpc: async () => [],
        callRpc: async () => { throw new Error("unexpected"); },
      },
    } as never,
  });
  await plugin(bb);
  if (opts.messageText) await harness.callRpc("settings.set", { messageText: opts.messageText });
  if (live) await harness.callRpc("modelSettings.set", { realtimeModel: "gpt-live-1", delegationModel: "gpt-4.1-mini" });
  const browser = await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
  await tick();
  const socket = sockets.at(-1)!;
  socket.open();
  socket.emit(gemini ? { setupComplete: {} } : { type: live ? "session.started" : "session.updated" }, gemini);
  await tick();
  return { bb, harness, browser, socket, events: () => browser.sent.map((m) => JSON.parse(String(m))) };
}

describe("Gemini Live", () => {
  it("answers a pending call when the turn ends during ASR", async () => {
    const { harness, socket } = await startSession();
    socket.content({ inputTranscription: { text: "run the unit tests" } });
    socket.call("fc-1", "send_to_agent", {});
    await tick(50); // still within 300ms quiet window
    socket.content({ turnComplete: true });
    await tick(2000);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(socket.result("fc-1")).toMatch(/confirm/);
    socket.content({ inputTranscription: { text: "yes", finished: true } });
    socket.confirm("fc-1");
    await tick(1500);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: "run the unit tests" }] });
  });

  it("retains speech that precedes the interruption marker", async () => {
    const { harness, socket } = await startSession();

    socket.content({ modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] } });
    socket.content({ inputTranscription: { text: "stop the agent", finished: true } });
    socket.content({ interrupted: true });
    socket.call("fc-stop", "stop_agent", {});
    await tick(1600);
    expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
    const resp = socket.sent.find((m) => "toolResponse" in m)?.toolResponse?.functionResponses?.[0];
    expect(resp?.response?.result).toMatch(/was stopped/);
  });

  it.each(["send_to_agent", "stop_agent"])("keeps only new speech after %s before any model output", async (name) => {
    const { harness, socket } = await startSession();
    socket.content({ inputTranscription: { text: "first request", finished: true } });
    socket.call("initial", name, {});
    await tick(10);
    expect(harness.sdk.callsTo(name === "send_to_agent" ? "threads.send" : "threads.stop")).toHaveLength(1);

    socket.content({ inputTranscription: { text: "actually run tests", finished: true } });
    socket.content({ interrupted: true });
    socket.call("barge-in", "send_to_agent", {});
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send").at(-1)?.[0]).toMatchObject({ input: [{ text: "actually run tests" }] });
  });

  it("allows a status check before a send", async () => {
    const { harness, socket } = await startSession();
    socket.content({ inputTranscription: { text: "check status and if idle run tests", finished: true } });
    socket.call("fc-1", "get_agent_status", {});
    await tick(10);
    expect(socket.sent.filter((m) => "toolResponse" in m)).toHaveLength(1);

    socket.call("fc-2", "send_to_agent", {});
    await tick(10);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    const second = socket.sent.filter((m) => "toolResponse" in m)[1]?.toolResponse?.functionResponses?.[0];
    expect(second?.response?.result).toMatch(/^Sent/);
  });

  it("accepts omitted repeated fields", async () => {
    const { socket, events } = await startSession();
    socket.content({ modelTurn: {} });
    socket.emit({ toolCall: {} }, true);
    socket.emit({ toolCallCancellation: {} }, true);
    await tick();
    expect(events().some((e) => e.type === "ERROR" && /Voice connection ended/.test(e.message))).toBe(false);
    expect(socket.closed).toBe(false);
  });

  it.each(["complete", "cancel", "close"])("handles %s during an in-flight send", async (action) => {
    let releaseSend!: () => void;
    const sendPromise = new Promise<void>((r) => { releaseSend = r; });
    const { harness, socket } = await startSession({
      send: async () => { await sendPromise; return {}; },
    });
    socket.content({ inputTranscription: { text: "deploy fix", finished: true } });
    socket.call("fc-1", "send_to_agent", {});
    await tick(10);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);

    socket.content({ turnComplete: true });
    if (action === "cancel") socket.emit({ toolCallCancellation: { ids: ["fc-1"] } });
    if (action === "close") socket.close();
    releaseSend();
    await tick(10);
    expect(socket.sent.filter((m) => "toolResponse" in m)).toHaveLength(action === "complete" ? 1 : 0);
  });

  it.each(["audio", "transcript"])("resumes readback only after the last cancellation despite filler %s", async (kind) => {
    const { harness, socket } = await startSession({ status: "active" });
    socket.content({ inputTranscription: { text: "check progress" } });
    socket.content(kind === "audio"
      ? { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] } }
      : { outputTranscription: { text: "Checking…" } });
    socket.call("first", "get_agent_status", {});
    socket.call("second", "get_agent_status", {});
    socket.emit({ toolCallCancellation: { ids: ["first"] } }, true);
    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "Build finished." });
    const updates = () => socket.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes("Build finished."));
    await tick(100);
    expect(updates()).toHaveLength(0);
    socket.emit({ toolCallCancellation: { ids: ["second"] } }, true);
    await tick(2000);
    expect(updates()).toHaveLength(1);
    expect(socket.sent.some((m) => m.toolResponse)).toBe(false);
  });

  it("resumes readback after standalone cancellation", async () => {
    const { harness, socket } = await startSession({ status: "active" });
    socket.content({ inputTranscription: { text: "check status" } });
    socket.call("fc-1", "get_agent_status", {});
    socket.emit({ toolCallCancellation: { ids: ["fc-1"] } }, true);
    await tick(2000);

    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "All tests passed." });
    await tick(100);

    const updates = socket.sent.filter((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes("All tests passed."));
    expect(updates).toHaveLength(1);
  });
});

type TestSession = Awaited<ReturnType<typeof startSession>>;
function prompt({ events }: TestSession) {
  return events().filter((event) => event.type === "CONFIRMATION").at(-1)?.request;
}
function click({ browser }: TestSession, type: "CONFIRM" | "CANCEL", requestId: string) {
  return browser.receive(JSON.stringify({ type, requestId }));
}

const request = "refactor the login code";
const suffix = " but do not deploy it";
const rewrite = "Refactor authentication.";
const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] } };
const cancel = (socket: FakeSocket, ...ids: string[]) => socket.emit({ toolCallCancellation: { ids } });
const say = (socket: FakeSocket, text: string, finished?: boolean) => socket.content({ inputTranscription: { text, finished } });
const complete = (socket: FakeSocket) => socket.content({ turnComplete: true });

describe.each(["verbatim", "rewritten"] as const)("Gemini confirmation (%s)", (messageText) => {
  const start = () => startSession({ messageText });
  async function propose(status: "idle" | "active" = "idle") {
    const session = await startSession({ messageText, status });
    say(session.socket, request);
    session.socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(300);
    complete(session.socket);
    return session;
  }

  it.each([
    ["Go", " ahead"], ["I", " confirm"], ["Yes,", " please"], ["Yes,", " go ahead"], ["Y", "es"],
    ["Yes p", "lease!"], ["Yes go", " ahead."], ["Confir", "med"], ["I confirm", "ed!"],
  ])("keeps the proposal across %j + %j until final speech", async (first, last) => {
    const session = await propose();
    const { socket, harness } = session;
    const original = prompt(session);
    say(socket, first);
    expect(prompt(session)).toEqual(original);
    socket.confirm("ask");
    await tick(50);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    say(socket, last, true);
    await tick();
    expect(prompt(session)).toBeNull();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: original.message }] });
  });

  it.each(["correction", "final marker"])("clears a partial Yes, immediately on %s", async (reason) => {
    const session = await propose();
    const { socket, harness } = session;
    const { id } = prompt(session);
    say(socket, "Yes,");
    expect(prompt(session).id).toBe(id);
    if (reason === "correction") say(socket, " but wait for review");
    else socket.content({ inputTranscription: { finished: true } });
    expect(prompt(session)).toBeNull();
    await click(session, "CONFIRM", id);
    socket.confirm("ask");
    await tick(1500);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("keeps an unfinished prefix through the tool deadline without approving it", async () => {
    const session = await propose();
    const { socket, harness } = session;
    const { id } = prompt(session);
    socket.confirm("ask");
    say(socket, "Go");
    await tick(1500);
    expect(socket.result("confirm")).toMatch(/did not finish/);
    expect(prompt(session).id).toBe(id);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    say(socket, " ahead", true);
    socket.confirm("ask", "retry");
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it.each(["no, cancel that", "yes"])("keeps %j separate from the revised request during readback", async (reply) => {
    const session = await start();
    const { socket, harness } = session;
    say(socket, request);
    socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(350);
    say(socket, suffix);
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("ask");
    await tick();
    const revised = prompt(session);
    expect(revised).toMatchObject({ heard: request + suffix, message: request + suffix });
    say(socket, reply, true);
    expect(prompt(session)).toEqual(reply === "yes" ? revised : null);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    await click(session, "CONFIRM", revised.id);
    await tick();
    const sends = harness.sdk.callsTo("threads.send");
    expect(sends).toHaveLength(reply === "yes" ? 1 : 0);
    if (reply === "yes") expect(sends[0]?.[0]).toMatchObject({ input: [{ text: request + suffix }] });
  });

  it("keeps the same confirmation through an unrelated thread update", async () => {
    const session = await propose("active");
    const { socket, harness } = session;
    const original = prompt(session);
    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "Earlier task finished." });
    await tick(100);
    expect(socket.sent.at(-1)?.clientContent?.turns[0].parts[0].text).toMatch(/\[bb update\].*Earlier task finished/s);
    socket.content({ outputTranscription: { text: "The earlier task finished." } });
    complete(socket);
    expect(prompt(session)).toEqual(original);
    await click(session, "CONFIRM", original.id);
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it.each(["speech", "tool"])("expires a proposal on a %s turn without confirmation", async (kind) => {
    const session = await propose();
    const { socket, harness } = session;
    if (kind === "speech") say(socket, "yes", true);
    else socket.call("other", "get_agent_status");
    complete(socket);
    await tick();
    expect(prompt(session)).toBeNull();
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it.each([0, 350, 1300, 1450])("never approves a split yes starting %i ms after the tool", async (delay) => {
    const session = await start();
    const { socket, harness } = session;
    say(socket, "deploy the code");
    socket.call("ask", "send_to_agent", { text: "Deploy the code." });
    await tick(400);
    complete(socket);
    const { id } = prompt(session);
    socket.confirm("ask");
    await tick(delay);
    say(socket, "yes");
    await tick(350);
    say(socket, ", but wait for review", true);
    expect(prompt(session)).toBeNull();
    await click(session, "CONFIRM", id);
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it.each(["send_to_agent", "stop_agent", "get_agent_status"])("requires a click for %s when neither turn has a final marker", async (name) => {
    const session = await start();
    const { socket, harness } = session;
    const counts = () => (["threads.send", "threads.stop", "threads.output"] as const).map((key) => harness.sdk.callsTo(key).length);
    const before = counts();
    say(socket, request);
    socket.call("ask", name, { text: rewrite });
    await tick(300);
    complete(socket);
    const { id } = prompt(session);
    expect(prompt(session)).toMatchObject({ name, heard: request });
    say(socket, "yes");
    socket.confirm("ask");
    await tick(1500);
    expect(socket.result("confirm")).toMatch(/did not finish.*click Confirm/);
    complete(socket);
    expect(prompt(session).id).toBe(id);
    expect(counts()).toEqual(before);
    await click(session, "CONFIRM", id);
    await click(session, "CONFIRM", id);
    await tick();
    expect(prompt(session)).toBeNull();
    expect(counts().map((n, i) => n - before[i]!)).toEqual([
      Number(name === "send_to_agent"), Number(name === "stop_agent"), Number(name === "get_agent_status"),
    ]);
    if (name === "send_to_agent") expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? rewrite : request }],
    });
    expect(socket.sent.at(-1)?.clientContent.turns[0].parts[0].text).toContain("clicked Confirm");
  });

  it("reads back a revision on an incomplete yes, then requires a new final yes", async () => {
    const session = await start();
    const { socket, harness } = session;
    say(socket, request);
    socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(350);
    say(socket, suffix);
    complete(socket);
    say(socket, "yes");
    socket.confirm("ask");
    complete(socket);
    await tick(1500);
    expect(socket.result("confirm")).toContain(request + suffix);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(prompt(session).message).toBe(request + suffix);
    say(socket, "yes", true);
    socket.confirm("confirm", "final");
    await tick();
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: request + suffix }] });
  });

  it("rotates the click ID for each late constraint and sends only the displayed revision", async () => {
    const session = await start();
    const { socket, harness } = session;
    say(socket, request);
    socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(350);
    const first = prompt(session);
    say(socket, suffix);
    const revised = prompt(session);
    expect(revised.message).toBe(request + suffix);
    expect(revised.id).not.toBe(first.id);
    await click(session, "CONFIRM", first.id);
    await click(session, "CANCEL", first.id);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(prompt(session)).toEqual(revised);
    await click(session, "CONFIRM", revised.id);
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: request + suffix }] });
  });

  it.each(["before", "after", "empty"])("retries only on final voice approval (%s completion)", async (when) => {
    const session = await propose();
    const { socket, harness } = session;
    const { id } = prompt(session);
    if (when !== "empty") say(socket, "yes");
    socket.confirm("ask");
    await tick(1500);
    expect(socket.result("confirm")).toMatch(/did not finish/);
    if (when === "before") socket.content({ inputTranscription: { finished: true } });
    else {
      complete(socket);
      say(socket, "yes", true);
    }
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    socket.confirm("ask", "retry");
    await click(session, "CONFIRM", id);
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(socket.result("retry")).toMatch(/^Sent/);
    expect(prompt(session)).toBeNull();
  });

  it("reserves the click before a competing voice confirmation", async () => {
    const session = await propose();
    const { socket, harness } = session;
    say(socket, "yes");
    socket.confirm("ask");
    await click(session, "CONFIRM", prompt(session).id);
    socket.content({ inputTranscription: { finished: true } });
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(socket.result("confirm")).toMatch(/Not allowed/);
  });

  it.each(["CANCEL", "interruption", "proposal cancellation", "retry cancellation", "refusal", "close"])("removes the prompt and rejects stale clicks after %s", async (reason) => {
    const session = await propose();
    const { socket, harness } = session;
    const { id } = prompt(session);
    say(socket, "yes");
    socket.confirm("ask");
    await tick(1500);
    complete(socket);
    if (reason === "CANCEL") await click(session, "CANCEL", id);
    if (reason === "proposal cancellation") cancel(socket, "ask");
    if (reason === "retry cancellation") cancel(socket, "confirm");
    if (reason === "interruption") socket.content({ interrupted: true, turnComplete: true });
    if (reason === "refusal") say(socket, "no");
    if (reason === "close") socket.close();
    expect(prompt(session)).toBeNull();
    if (reason !== "close") {
      await click(session, "CONFIRM", id);
      if (reason === "refusal") complete(socket);
      say(socket, "yes", true);
      socket.call("stray", "send_to_agent", { text: rewrite });
      socket.confirm("ask", "retry");
    }
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("accepts a new request after browser cancellation", async () => {
    const session = await propose();
    const { socket, harness } = session;
    await click(session, "CANCEL", prompt(session).id);
    say(socket, "run tests", true);
    socket.call("new", "send_to_agent", { text: "Run tests." });
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? "Run tests." : "run tests" }],
    });
  });

  it.each(["new request", "cancel then chat"])("allows an unrelated yes after %s", async (scenario) => {
    const session = await propose();
    const { socket, harness } = session;
    if (scenario === "new request") {
      say(socket, "test instead", true);
      socket.call("replace", "send_to_agent", { text: "Run tests." });
    } else {
      cancel(socket, "ask");
      say(socket, "what time is it?", true);
      socket.content({ outputTranscription: { text: "3pm" } });
    }
    complete(socket);
    say(socket, "Yes, go ahead", true);
    socket.call("reply", "send_to_agent", { text: "Fix the test." });
    await tick();
    expect(socket.result("reply")).toMatch(/^Sent/);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(scenario === "new request" ? 2 : 1);
  });

  it.each(["Yes", "Yes, please", "Yes, go ahead", "Go ahead", "Confirm"])("forwards an unrelated agent reply: %s", async (reply) => {
    const { socket, harness } = await start();
    say(socket, reply, true);
    socket.call("reply", "send_to_agent", { text: "Apply the migration." });
    await tick();
    expect(socket.result("reply")).toMatch(/^Sent/);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? "Apply the migration." : reply }],
    });
  });

  it.each(["cancelled", "interrupted", "cancelled then interrupted", "expired", "declined"])("blocks a stray yes for one turn after a proposal is %s", async (scenario) => {
    const { socket, harness } = await propose();
    if (scenario.startsWith("cancelled")) cancel(socket, "ask");
    if (scenario.endsWith("interrupted")) socket.content({ interrupted: true, turnComplete: true });
    if (scenario === "expired") {
      say(socket, "what time is it?", true);
      complete(socket);
    }
    if (scenario === "declined") {
      say(socket, "no", true);
      socket.confirm("ask");
      complete(socket);
    }
    say(socket, "Yes", true);
    socket.call("stale", "send_to_agent", { text: rewrite });
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(socket.result("stale")).toMatch(/Not confirmed/);
    complete(socket);
    say(socket, "Yes, go ahead", true);
    socket.call("fresh", "send_to_agent", { text: "Apply the migration." });
    await tick();
    expect(socket.result("fresh")).toMatch(/^Sent/);
  });

  it.each([true, false])("waits for a correction to a partial yes at 350 ms (early completion: %s)", async (early) => {
    const { socket, harness } = await propose();
    say(socket, "yes");
    socket.confirm("ask");
    if (early) complete(socket);
    await tick(350);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    say(socket, ", actually don't deploy it");
    await tick(1150);
    expect(socket.result("confirm")).toMatch(/Not confirmed/);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it.each([true, false])("requires a final marker for spoken approval (final: %s)", async (final) => {
    const { socket, harness } = await propose();
    say(socket, "yes");
    socket.confirm("ask");
    await tick(final ? 350 : 1499);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    if (final) socket.content({ inputTranscription: { finished: true } });
    await tick(final ? 0 : 1);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(final ? 1 : 0);
    if (!final) expect(socket.result("confirm")).toMatch(/did not finish.*click Confirm/);
  });

  it.each([100, 350, 1600])("keeps a constraint that arrives at %i ms, including after the readback", async (delay) => {
    const { socket, harness, events } = await start();
    say(socket, request);
    socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(delay);
    if (delay >= 300) expect(socket.result("ask")).toContain(request);
    say(socket, suffix);
    await tick(1500);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(events()).toContainEqual({ type: "TRANSCRIPT", role: "user", text: request + suffix });
    expect(socket.result("ask")).toMatch(/Read back.*confirm_agent_request/);
    complete(socket);
    say(socket, "Yes, go ahead.", true);
    socket.confirm("ask");
    await tick(1500);
    if (delay >= 300) {
      expect(harness.sdk.callsTo("threads.send")).toEqual([]);
      expect(socket.result("confirm")).toContain(request + suffix);
      complete(socket);
      say(socket, "yes", true);
      socket.confirm("confirm", "accept");
      await tick(1500);
    } else expect(socket.result("ask")).toContain(request + suffix);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: request + suffix }] });
  });

  it.each(["send_to_agent", "stop_agent", "get_agent_status"])("requires one fresh yes for unfinished %s", async (name) => {
    const { socket, harness } = await start();
    const counts = () => (["threads.send", "threads.stop", "threads.output"] as const).map((key) => harness.sdk.callsTo(key).length);
    const before = counts();
    say(socket, request, false);
    socket.call("ask", name, { text: rewrite });
    await tick(1600);
    expect(counts()).toEqual(before);
    expect(socket.result("ask")).toContain(name);
    socket.confirm("ask", "same-turn");
    await tick();
    expect(socket.result("same-turn")).toMatch(/Not allowed/);
    complete(socket);
    say(socket, "Yes, go ahead.", true);
    socket.confirm("ask");
    socket.confirm("ask", "duplicate");
    await tick(1500);
    expect(socket.result("confirm")).toMatch(/Sent to|was stopped|Agent status/);
    expect(socket.result("duplicate")).toMatch(/Not allowed/);
    socket.call("follow-up", "send_to_agent", { text: "unrelated" });
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("ask", "replay");
    await tick();
    expect(counts().map((n, i) => n - before[i]!)).toEqual([
      Number(name === "send_to_agent"), Number(name === "stop_agent"), Number(name === "get_agent_status"),
    ]);
    if (name === "send_to_agent") expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? rewrite : request }],
    });
  });

  it.each(["send_to_agent", "stop_agent", "get_agent_status"])("runs %s immediately when the final marker arrives", async (name) => {
    const { socket, harness } = await start();
    say(socket, request);
    socket.call("tool", name, { text: rewrite });
    socket.content({ inputTranscription: { finished: true } });
    await tick();
    expect(socket.result("tool")).toMatch(/Sent to|was stopped|Agent status/);
    if (name === "send_to_agent") expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? rewrite : request }],
    });
  });

  it.each(["no", "cancel", "yes, but wait", "actually just check the tests", "what time is it?"])("rejects confirmation for '%s' and expires the proposal", async (reply) => {
    const { socket, harness } = await propose();
    say(socket, reply, true);
    socket.confirm("ask");
    complete(socket);
    say(socket, "yes");
    socket.confirm("ask", "later");
    await tick(1500);
    expect(socket.result("confirm")).toMatch(/Not confirmed/);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it.each(["cancel proposal", "cancel confirmation", "interruption", "wrong id", "no speech", "non-tool reply", "wrong tool", "correction"])("does not apply a stale yes after %s", async (scenario) => {
    const { socket, harness } = await propose();
    if (scenario === "cancel proposal") cancel(socket, "ask");
    if (scenario === "interruption") socket.content({ interrupted: true, turnComplete: true });
    if (scenario === "non-tool reply") {
      say(socket, "not now");
      socket.content({ outputTranscription: { text: "Okay" }, turnComplete: true });
    }
    if (scenario !== "no speech") say(socket, "yes");
    if (scenario === "wrong tool") socket.call("retry", "send_to_agent", { text: rewrite });
    else socket.confirm(scenario === "wrong id" ? "someone-else" : "ask");
    if (scenario === "cancel confirmation") cancel(socket, "confirm");
    if (scenario === "correction") {
      await tick(100);
      say(socket, " actually don't", true);
    }
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(harness.sdk.callsTo("threads.stop")).toEqual([]);
  });

  it.each(["ask", "confirm"])("checks cancellation of %s again before the SDK send", async (id) => {
    const { socket, harness } = await propose();
    say(socket, "yes", true);
    socket.confirm("ask");
    cancel(socket, id);
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("uses the final words when a suffix arrives with the final marker", async () => {
    const { socket, harness } = await start();
    say(socket, request);
    socket.call("send", "send_to_agent", { text: rewrite });
    say(socket, suffix, true);
    await tick();
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: request + suffix }] });
  });

  it("replaces an unfinished proposal instead of reviving it on the next yes", async () => {
    const { socket, harness } = await propose();
    say(socket, "run tests instead");
    socket.call("new", "send_to_agent", { text: "Run tests.", utterances: 5 });
    await tick(300);
    expect(socket.result("new")).not.toContain(request);
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("new");
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? "Run tests." : "run tests instead" }],
    });
  });

  it("sends only a fresh replacement even when the model asks for several utterances", async () => {
    const { socket, harness } = await propose();
    say(socket, "run tests instead", true);
    socket.call("new", "send_to_agent", { text: "Run tests.", utterances: 5 });
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("ask");
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ text: messageText === "rewritten" ? "Run tests." : "run tests instead" }],
    });
  });
});

describe("Gemini response boundaries", () => {
  it("rejects a stale rewrite with added whitespace", async () => {
    const { socket, harness } = await startSession({ messageText: "rewritten" });
    say(socket, request);
    socket.call("ask", "send_to_agent", { text: rewrite });
    await tick(300);
    complete(socket);
    say(socket, "actually just run tests", true);
    socket.call("stale", "send_to_agent", { text: " " + rewrite + " " });
    await tick();
    expect(socket.result("stale")).toMatch(/Not confirmed/);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("absorbs both stale completions after two interruptions", async () => {
    const { socket, harness } = await startSession();
    socket.content(audio);
    say(socket, "run");
    socket.content({ interrupted: true });
    socket.content({ interrupted: true });
    complete(socket);
    say(socket, " tests", true);
    complete(socket);
    socket.call("new", "send_to_agent");
    await tick();
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: "run tests" }] });
    complete(socket);
    socket.call("stale", "stop_agent");
    await tick(1500);
    expect(socket.result("stale")).toMatch(/Not allowed/);
    expect(harness.sdk.callsTo("threads.stop")).toEqual([]);
  });

  it("does not confuse an older cancellation with the next output boundary", async () => {
    const { socket, harness } = await startSession();
    say(socket, "cancel this");
    socket.call("cancelled", "send_to_agent");
    cancel(socket, "cancelled");
    say(socket, "old question", true);
    socket.content(audio);
    say(socket, "new request", true);
    socket.content({ interrupted: true, turnComplete: true });
    socket.call("new", "send_to_agent");
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: "new request" }] });
  });

  it("freezes the exact multi-utterance message and never sends a confirmation twice", async () => {
    const { socket, harness } = await startSession();
    say(socket, "refactor it", true);
    socket.content({ outputTranscription: { text: "Which file?" }, turnComplete: true });
    say(socket, "login.ts");
    socket.call("ask", "send_to_agent", { utterances: 2 });
    await tick(300);
    expect(socket.result("ask")).toContain(JSON.stringify("refactor it\nlogin.ts"));
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("ask");
    await tick();
    complete(socket);
    say(socket, "another request", true);
    socket.confirm("ask");
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: "refactor it\nlogin.ts" }] });
  });

  it("does not silently truncate a confirmed constraint", async () => {
    const { socket, harness } = await startSession();
    say(socket, "a".repeat(8000) + suffix);
    socket.call("ask", "send_to_agent");
    await tick(300);
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("ask");
    await tick();
    expect(socket.result("confirm")).toContain("too long");
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("separates the interrupted response from a normal non-tool response with its own completion", async () => {
    const { socket, harness } = await startSession();
    socket.content(audio);
    socket.content({ interrupted: true, inputTranscription: { text: "hello", finished: true } });
    complete(socket);
    socket.content(audio);
    complete(socket);
    socket.call("stale", "stop_agent");
    await tick(1500);
    expect(socket.result("stale")).toMatch(/Not allowed/);
    expect(harness.sdk.callsTo("threads.stop")).toEqual([]);
  });

  it.each(["same frame", "next frame", "between chunks", "after chunks", "cancel first", "cancel last", "cancel during"])("keeps only the barge-in when turnComplete arrives: %s", async (order) => {
    const { socket, harness } = await startSession();
    say(socket, "earlier question");
    socket.content(audio);
    const split = order.includes("chunks");
    if (order.startsWith("cancel")) socket.call("old", "get_agent_status");
    say(socket, split ? "stop" : "stop the agent");
    if (order === "cancel first") cancel(socket, "old");
    socket.content({ interrupted: true, turnComplete: order === "same frame" });
    if (order === "cancel during") cancel(socket, "old");
    if (order === "after chunks") say(socket, " the agent");
    if (order !== "same frame") complete(socket);
    if (order === "between chunks") say(socket, " the agent");
    socket.call("stop", "stop_agent");
    if (order === "cancel last") cancel(socket, "old");
    await tick(1600);
    expect(socket.result("stop")).toContain('"heard":"stop the agent"');
    expect(harness.sdk.callsTo("threads.stop")).toEqual([]);
    complete(socket);
    say(socket, "yes", true);
    socket.confirm("stop");
    await tick(1500);
    expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it.each([true, false])("preserves final barge-in ASR for send (same frame: %s)", async (same) => {
    const { socket, harness } = await startSession();
    say(socket, "old", true);
    socket.content({ outputTranscription: { text: "Working" } });
    say(socket, "new", true);
    socket.content({ interrupted: true, turnComplete: same });
    if (!same) complete(socket);
    socket.call("new", "send_to_agent", { utterances: 5 });
    socket.call("dup", "send_to_agent");
    complete(socket);
    await tick();
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ input: [{ text: "new" }] });
  });

  it.each(["normal", "interruption alone", "no output", "non-tool", "standalone cancellation"])("does not authorize a later call after %s", async (scenario) => {
    const { socket, harness } = await startSession();
    say(socket, "old request", true);
    if (scenario !== "no output") socket.content(audio);
    if (scenario === "standalone cancellation") {
      socket.call("old", "get_agent_status");
      cancel(socket, "old");
    } else {
      if (scenario === "non-tool") say(socket, "hello", true);
      if (scenario !== "normal") socket.content({ interrupted: true });
      if (scenario === "non-tool") socket.content({ outputTranscription: { text: "Hi!" } });
      complete(socket);
    }
    socket.call("later", "send_to_agent");
    await tick(1600);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(socket.result("later")).toMatch(/Not allowed/);
  });
});

it.each(["realtime", "live"] as const)("ignores Gemini decisions for %s", async (protocol) => {
  const session = await startSession({ protocol });
  await click(session, "CONFIRM", "test");
  await click(session, "CANCEL", "test");
  expect(prompt(session)).toBeUndefined();
  expect(JSON.stringify(session.socket.sent)).not.toContain("confirm_agent_request");
  expect(session.harness.sdk.callsTo("threads.send")).toEqual([]);
  expect(session.harness.sdk.callsTo("threads.stop")).toEqual([]);
});

describe("OpenAI Realtime", () => {
  it("releases transcript timers on shutdown without a late send", async () => {
    const { browser, socket, harness } = await startSession({ protocol: "realtime" });
    socket.emit({ type: "input_audio_buffer.speech_started" });
    socket.emit({ type: "input_audio_buffer.committed", item_id: "slow" });
    socket.emit({ type: "response.function_call_arguments.done", call_id: "wait", name: "send_to_agent" });
    expect(vi.getTimerCount()).toBeGreaterThan(1);
    await browser.close();
    await tick();
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("shows failed handoff and allows retry without repeating a successful send", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue({});
    const { socket, events } = await startSession({ protocol: "realtime", send });
    socket.emit({ type: "input_audio_buffer.speech_started" });
    socket.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "retry", transcript: "try it" });
    for (const call_id of ["first", "retry", "duplicate"]) {
      socket.emit({ type: "response.function_call_arguments.done", call_id, name: "send_to_agent" });
      await tick();
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(events().filter((e) => e.type === "TOOL").map((e) => e.name)).toEqual(["send_failed", "send_to_agent"]);
    expect(JSON.stringify(events())).not.toContain("private");
  });

  it("claims slow transcripts once across overlapping sends", async () => {
    const { harness, socket } = await startSession({ protocol: "realtime" });

    socket.emit({ type: "input_audio_buffer.speech_started" });
    socket.emit({ type: "input_audio_buffer.committed", item_id: "item_1" });
    socket.emit({ type: "response.function_call_arguments.done", call_id: "c1", name: "send_to_agent", arguments: '{"utterances":1}' });
    await tick(50);

    socket.emit({ type: "input_audio_buffer.speech_started" });
    socket.emit({ type: "input_audio_buffer.committed", item_id: "item_2" });
    socket.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_2", transcript: "and lint too" });
    socket.emit({ type: "response.function_call_arguments.done", call_id: "c2", name: "send_to_agent", arguments: '{"utterances":2}' });
    await tick(50);

    socket.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_1", transcript: "run tests" });
    await tick(50);

    const sends = harness.sdk.callsTo("threads.send");
    expect(sends).toHaveLength(2);
    expect(sends.map(([input]) => (input as { input: { text: string }[] }).input[0]!.text))
      .toEqual(["run tests", "and lint too"]);

  });

  it.each(["failed", "idle"])("observes %s before threads.send returns and recovers idle timeout", async (status) => {
    const { socket, harness, browser } = await startSession({
      protocol: "realtime",
      send: async () => {
        if (status === "failed") await harness.emitThreadEvent("thread.failed", { thread: thread("error"), error: "Failed" });
        else await harness.emitThreadEvent("thread.idle", { thread: thread(), lastAssistantText: "All done" });
        return {};
      },
    });

    socket.emit({ type: "input_audio_buffer.speech_started" });
    socket.emit({ type: "input_audio_buffer.committed", item_id: "item_1" });
    socket.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_1", transcript: "run tests" });
    socket.emit({ type: "response.function_call_arguments.done", call_id: "c1", name: "send_to_agent", arguments: "{}" });
    await tick(50);

    socket.emit({ type: "response.created" });
    socket.emit({ type: "response.done", response: { status: "completed" } });
    await tick(50);

    const failUpdates = socket.sent.filter((m) =>
      m.type === "conversation.item.create" && m.item?.content?.[0]?.text?.includes(status === "failed" ? "turn failed" : "All done")
    );
    expect(failUpdates).toHaveLength(1);

    await tick(6 * 60_000);
    expect(browser.sent.some((m) => JSON.parse(String(m)).type === "ENDED")).toBe(true);
  });

  it("keeps an idle event during threads.get", async () => {
    let resolveGet!: (v: unknown) => void;
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      settings: { openaiApiKey: "fake-openai" },
      sdk: {
        threads: {
          get: () => new Promise((r) => { resolveGet = r; }),
          output: async () => ({ output: "" }),
          send: async () => ({}),
          stop: async () => ({}),
          interactions: { list: async () => [] },
        },
        plugins: { experimental_discoverRpc: async () => [], callRpc: async () => { throw new Error("nope"); } },
      } as never,
    });
    await plugin(bb);
    await harness.callRpc("settings.set", { connection: "openai-api-key" });
    const browser = await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();

    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "Done!" });
    resolveGet(thread("active"));
    await tick();

    const socket = sockets.at(-1)!;
    socket.open();
    socket.emit({ type: "session.updated" });
    await tick();

    const statuses = browser.sent.map((m) => JSON.parse(String(m))).filter((e) => e.type === "AGENT_STATUS");
    expect(statuses.at(-1)?.status).toBe("idle");
    const doneUpdates = socket.sent.filter((m) =>
      m.type === "conversation.item.create" && m.item?.content?.[0]?.text?.includes("Done!")
    );
    expect(doneUpdates).toHaveLength(1);
  });
});

describe("GPT-Live", () => {
  it.each([2450, undefined])("keeps a newer user delegation separate from a pending follow-up (offset %s)", async (offset_ms) => {
    const { harness, socket } = await startSession({ protocol: "live" });
    const response = (delegation_id: string, type: string, id: string) =>
      socket.emit({ type: "response.event", delegation_id, event: { type, response: { id } } });
    const call = (delegation_id: string, call_id: string, name: string) => socket.emit({
      type: "response.event", delegation_id,
      event: { type: "response.output_item.done", item: { type: "function_call", call_id, name, arguments: "{}" } },
    });
    socket.emit({ type: "session.input_transcript.delta", delta: "status", start_ms: 100, end_ms: 200 });
    socket.emit({ type: "session.delegation.created", delegation: { id: "del_1" }, offset_ms: 250 });
    response("del_1", "response.created", "r1");
    call("del_1", "status", "get_agent_status");
    await tick(20);
    socket.emit({ type: "session.input_transcript.delta", delta: "run tests", start_ms: 2000, end_ms: 2400 });
    socket.emit({ type: "session.delegation.created", delegation: { id: "del_2" }, offset_ms });
    response("del_1", "response.completed", "r1");
    await tick(20);
    expect(socket.sent.some((m) => m.type === "response.create")).toBe(true);

    response("del_2", "response.created", "r2");
    response("del_1", "response.created", "follow-up");
    call("del_1", "blocked", "send_to_agent");
    response("del_1", "response.completed", "follow-up");
    call("del_2", "allowed", "send_to_agent");
    response("del_2", "response.completed", "r2");
    await tick(2000);
    const output = (id: string) => socket.sent.find((m) => m.item?.call_id === id)?.item.output;
    expect(output("blocked")).toMatch(/Not allowed: tool follow-up/);
    expect(output("allowed")).toMatch(/^Sent to the agent/);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it.each([undefined, "mismatch", "new"])("releases follow-up waits for delegation %s", async (delegation_id) => {
    const { harness, browser, socket } = await startSession({ protocol: "live" });

    socket.emit({ type: "session.input_transcript.delta", delta: "status please", start_ms: 100, end_ms: 300 });
    socket.emit({ type: "session.delegation.created", delegation: { id: "del_1" }, offset_ms: 350 });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.created", response: { id: "r1" } } });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "get_agent_status", arguments: "{}" } } });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.completed", response: { id: "r1" } } });
    await tick(50);
    expect(socket.sent.some((m) => m.type === "response.create")).toBe(true);

    if (delegation_id === "new") {
      socket.emit({ type: "session.delegation.created", delegation: { id: "new" }, offset_ms: 500 });
    } else {
      socket.emit({ type: "response.event", delegation_id, event: { type: "response.created", response: { id: "r2" } } });
      socket.emit({ type: "response.event", delegation_id, event: { type: "response.completed", response: { id: "r2" } } });
    }
    await tick(2000);

    await harness.emitThreadEvent("thread.active", { thread: thread("active") });
    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "Build green" });
    await tick(2000);
    expect(socket.sent.some((m) => m.type === "session.commentary.append" && m.content?.includes("Build green"))).toBe(true);

    await tick(6 * 60_000);
    expect(browser.sent.some((m) => JSON.parse(String(m)).type === "ENDED")).toBe(true);
  });

  it("keeps user speech for delayed delegation across commentary", async () => {
    const { harness, socket } = await startSession({ protocol: "live", status: "active" });

    socket.emit({ type: "session.input_transcript.delta", delta: "now check the logs", start_ms: 100, end_ms: 500 });
    await tick(1600);

    await harness.emitThreadEvent("thread.idle", { thread: thread("idle"), lastAssistantText: "Previous task done" });
    await tick(50);

    socket.emit({ type: "session.delegation.created", delegation: { id: "del_1" }, offset_ms: 600 });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.created", response: { id: "r1" } } });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "send_to_agent", arguments: "{}" } } });
    socket.emit({ type: "response.event", delegation_id: "del_1", event: { type: "response.completed", response: { id: "r1" } } });
    await tick(2000);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    const output = socket.sent.find((m) => m.type === "response.item.create" && m.item?.call_id === "c1")?.item?.output;
    expect(output).toContain("Sent to the agent");
  });
});

describe("Connection selection", () => {
  it("ignores a connector that resolves after timeout even if it ignores abort", async () => {
    let release!: (result: unknown) => void;
    const callRpc = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const { bb, harness } = createFakePluginHost({ pluginId: "voice-mode", sdk: {
      threads: { get: async () => thread(), output: async () => ({ output: "" }), interactions: { list: async () => [] } },
      plugins: { experimental_discoverRpc: async () => [{ method: "realtimeConnection", pluginId: "slow" }], callRpc },
    } as never });
    await plugin(bb);
    await harness.callRpc("modelSettings.set", { realtimeModel: "gpt-realtime-mini" });
    await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick(10001);
    release({ protocol: "openai-realtime", url: "wss://example.invalid/realtime" });
    await tick();
    expect(callRpc).toHaveBeenCalledTimes(1);
    expect(await harness.callRpc("settings.get", null)).not.toHaveProperty("family");
    expect(sockets).toHaveLength(0);
  });

  it("lets only the latest concurrent session start", async () => {
    const resolves: Array<(v: unknown) => void> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      settings: { openaiApiKey: "fake-openai" },
      sdk: {
        threads: {
          get: () => new Promise((r) => { resolves.push(r); }),
          output: async () => ({ output: "" }),
          send: async () => ({}),
          stop: async () => ({}),
          interactions: { list: async () => [] },
        },
        plugins: { experimental_discoverRpc: async () => [], callRpc: async () => { throw new Error("nope"); } },
      } as never,
    });
    await plugin(bb);
    await harness.callRpc("settings.set", { connection: "openai-api-key" });

    const browserA = await harness.experimental_openWebSocket(`/session?threadId=thr_a1`);
    const browserB = await harness.experimental_openWebSocket(`/session?threadId=thr_b2`);
    await tick();

    resolves[1]!(makeThreadResponse({ id: "thr_b2", status: "idle", title: "B" }));
    await tick();
    expect(sockets).toHaveLength(1);
    const socketB = sockets[0]!;
    socketB.open();
    socketB.emit({ type: "session.updated" });
    await tick();

    resolves[0]!(makeThreadResponse({ id: "thr_a1", status: "idle", title: "A" }));
    await tick();
    expect(socketB.closed).toBe(false);
    expect(browserB.sent.map((m) => JSON.parse(String(m))).some((e) => e.type === "ENDED")).toBe(false);
    expect(sockets).toHaveLength(1);
    expect(browserA.sent.some((m) => JSON.parse(String(m)).type === "ENDED")).toBe(true);
  });

  it("refreshes connector credentials once on a setup error frame", async () => {
    const rpcCalls: Array<{ input: Record<string, unknown> }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      sdk: {
        threads: {
          get: async () => thread("idle"),
          output: async () => ({ output: "" }),
          send: async () => ({}),
          stop: async () => ({}),
          interactions: { list: async () => [] },
        },
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) =>
            method === "realtimeConnection" ? [{ pluginId: "corp-proxy", method }] : [],
          callRpc: async (call: { input: Record<string, unknown> }) => {
            rpcCalls.push(call);
            return { protocol: "openai-realtime", url: "wss://corp.example/realtime", headers: { authorization: call.input.refresh ? "Bearer fresh" : "Bearer expired" }, model: "gpt-realtime-2" };
          },
        },
      } as never,
    });
    await plugin(bb);
    const browser = await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();

    sockets[0]!.open();
    sockets[0]!.emit({ type: "error", error: { code: "invalid_api_key", message: "token expired" } });
    await tick();
    expect(rpcCalls.map((c) => c.input.refresh)).toEqual([undefined, true]);
    sockets[1]!.open();
    sockets[1]!.emit({ type: "error", error: { code: "invalid_api_key" } });
    await tick();
    expect(rpcCalls).toHaveLength(2);
    expect(browser.sent.map((m) => JSON.parse(String(m))).some((e) => e.type === "ERROR")).toBe(true);
  });

  it("retains both families after a session", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      sdk: {
        threads: {
          get: async () => thread("idle"),
          output: async () => ({ output: "" }),
          send: async () => ({}),
          stop: async () => ({}),
          interactions: { list: async () => [] },
        },
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) => [{
            pluginId: "multi-proxy",
            method,
            outputSchema: method === "realtimeConnection"
              ? { properties: { protocol: { enum: ["openai-realtime", "gemini-live"] } } }
              : undefined,
          }],
          callRpc: async (call: { method: string }) => {
            if (call.method === "models.list") {
              return {
                models: [
                  { id: "gpt-realtime-2", name: "GPT Realtime 2", vendor: "openai" },
                  { id: "gemini-live-1", name: "Gemini Live 1", vendor: "google" },
                ],
              };
            }
            return { protocol: "openai-realtime", url: "wss://proxy.example/realtime", headers: {}, model: "gpt-realtime-2" };
          },
        },
      } as never,
    });
    await plugin(bb);

    const before = await harness.callRpc("models.list", { scope: "realtime" });
    expect((before as any).models.map((m: any) => m.id)).toEqual(["gpt-realtime-2", "gemini-live-1"]);

    const browser = await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();
    sockets[0]!.open();
    sockets[0]!.emit({ type: "session.updated" });
    await tick();
    await browser.receive(JSON.stringify({ type: "END" }));
    await tick();

    const after = await harness.callRpc("models.list", { scope: "realtime" });
    expect((after as any).models.map((m: any) => m.id)).toEqual(["gpt-realtime-2", "gemini-live-1"]);
  });

  it("never uses a fallback key for connectors without a catalog", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetchedUrls.push(url);
      return {
        ok: true,
        json: async () => ({ data: [{ id: "gpt-realtime-2" }] }),
      };
    });

    const hostA = createFakePluginHost({
      pluginId: "voice-mode",
      settings: { openaiApiKey: "sk-personal-fallback" },
      sdk: {
        threads: { get: async () => thread(), output: async () => ({ output: "" }), send: async () => ({}), stop: async () => ({}), interactions: { list: async () => [] } },
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) =>
            method === "realtimeConnection"
              ? [{ pluginId: "acme-gemini", method, outputSchema: { oneOf: [{ properties: { protocol: { const: "gemini-live" } } }] } }]
              : [],
          callRpc: async () => { throw new Error("no models.list"); },
        },
      } as never,
    });
    await plugin(hostA.bb);
    await expect(hostA.harness.callRpc("models.list", { scope: "realtime" })).rejects.toThrow("no model list");

    const hostB = createFakePluginHost({
      pluginId: "voice-mode",
      settings: { openaiApiKey: "sk-personal-fallback" },
      sdk: {
        threads: { get: async () => thread(), output: async () => ({ output: "" }), send: async () => ({}), stop: async () => ({}), interactions: { list: async () => [] } },
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) =>
            method === "realtimeConnection"
              ? [{ pluginId: "acme-openai", method, outputSchema: { properties: { protocol: { const: "openai-realtime" } } } }]
              : [],
          callRpc: async () => { throw new Error("no models.list"); },
        },
      } as never,
    });
    await plugin(hostB.bb);
    await expect(hostB.harness.callRpc("models.list", { scope: "realtime" })).rejects.toThrow("no model list");
    expect(fetchedUrls).toEqual([]);
  });

  it("reports the primary key catalog failure without trying a second key", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("api.openai.com")) return { ok: false, status: 401 };
      return {
        ok: true,
        json: async () => ({
          models: [{ name: "models/gemini-live-1", displayName: "Gemini Live 1", supportedGenerationMethods: ["bidiGenerateContent"] }],
        }),
      };
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      settings: { openaiApiKey: "sk-bad", geminiApiKey: "gm-good" },
      sdk: {
        threads: { get: async () => thread(), output: async () => ({ output: "" }), send: async () => ({}), stop: async () => ({}), interactions: { list: async () => [] } },
        plugins: { experimental_discoverRpc: async () => [], callRpc: async () => { throw new Error("nope"); } },
      } as never,
    });
    await plugin(bb);

    const snapshot = await harness.callRpc("settings.get", null) as any;

    await expect(harness.callRpc("models.list", { scope: "realtime" })).rejects.toThrow("Check your connection");
    expect(snapshot.family).toBe("openai");

  });

  it("reports removal for an empty CLI key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vm-qa-"));
    tempDirs.push(dir);
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode",
      sdk: {
        threads: { get: async () => thread(), output: async () => ({ output: "" }), send: async () => ({}), stop: async () => ({}), interactions: { list: async () => [] } },
        plugins: { experimental_discoverRpc: async () => [], callRpc: async () => { throw new Error("nope"); } },
      } as never,
    });
    (bb.storage as { experimental_directory?: () => string }).experimental_directory = () => dir;
    await plugin(bb);
    await harness.callRpc("apiKey.set", { apiKey: "fake-key" });
    expect((await harness.callRpc("settings.get", null) as any).hasOpenaiApiKey).toBe(true);

    const cliResult = await harness.runCli(["config", "set", "openaiApiKey", ""]);
    expect(cliResult.stdout).toContain("Removed the OpenAI API key.");
    expect((await harness.callRpc("settings.get", null) as any).hasOpenaiApiKey).toBe(false);
  });

});
