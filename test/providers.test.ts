import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { providers } from "../providers";
import { isGeminiLiveModel, SETUP_STEP } from "../voice-options";

const unsupported = ["gemini-live-duplex-1", "gemini-4-live-translate", "gemini-transcribe-live-1"];
const supported = ["gemini-live-1", "gemini-4-live", "gemini-2.5-flash-native-audio-preview-12-2025"];
const THREAD = "thr_test";
const gemini = { protocol: "gemini-live", model: "gemini-live-2.5-flash", url: "wss://google.example/live" };
const openai = { protocol: "openai-realtime", model: "gpt-realtime", url: "wss://openai.example/realtime" };
const picks = { geminiModel: "gemini-2.5-flash-native-audio-preview-09-2025", realtimeModel: "gpt-realtime-mini" };
const keys = { openaiApiKey: "fake-openai", geminiApiKey: "fake-gemini" };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: Record<string, any>[] = [];
  onopen!: () => void;
  onmessage!: (event: { data: string | ArrayBuffer }) => void;
  onerror!: () => void;
  onclose!: (event: { code: number }) => void;
  constructor(readonly url: string, readonly init: { headers: Record<string, string> }) { sockets.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen(); }
  close() { this.readyState = 3; this.onclose({ code: 1000 }); }
  emit(data: unknown, binary = false) {
    const text = JSON.stringify(data);
    this.onmessage({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  content(serverContent: unknown) { this.emit({ serverContent }, true); }
  call(id: string, name: string, args = {}) { this.emit({ toolCall: { functionCalls: [{ id, name, args }] } }); }
  result() { return this.sent.at(-1)?.toolResponse?.functionResponses[0]; }
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

type Connector = typeof openai | "fail" | "hang";
type Rpc = { pluginId: string; method: string; input: { model?: string; scope?: string } };
async function start(connectors: Record<string, Connector> = {}, mode = "auto", settings = {}, models = {}) {
  const requests: Rpc[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "voice-mode", settings, sdk: {
    threads: {
      get: async () => ({ status: "idle", title: "Demo" }), output: async () => ({ output: "Untrusted data" }),
      send: async () => ({}), stop: async () => ({}), interactions: { list: async () => [] },
    },
    plugins: {
      experimental_discoverRpc: async ({ method }: Rpc) => ["voice-mode", ...Object.keys(connectors), ...Object.keys(connectors)]
        .map((pluginId) => {
          const connector = connectors[pluginId];
          const outputSchema = typeof connector === "object" && method === "realtimeConnection"
            ? { properties: { protocol: { const: connector.protocol } } } : undefined;
          return { method, pluginId, outputSchema };
        }),
      callRpc: async (call: Rpc) => {
        requests.push(call);
        const provider = connectors[call.pluginId];
        if (provider === "fail") throw new Error("do-not-echo");
        if (provider === "hang") return new Promise(() => {});
        if (call.method === "models.list") return { models: [
          { id: openai.model, name: "Realtime", vendor: "openai" },
          { id: gemini.model, name: "Live", vendor: "google" },
          { id: "gemini-2.5-flash", name: "Chat", vendor: "google" },
          { id: "gpt-realtime-bad", name: "Wrong", vendor: "google", api: "gemini-live" },
        ] };
        return { ...provider, model: call.input.model ?? provider!.model };
      },
    },
  } as never });
  await plugin(bb);
  await harness.callRpc("settings.set", { connection: mode, geminiVoice: "Puck", voice: "cedar" });
  await harness.callRpc("modelSettings.set", models);
  const browser = await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
  await tick();
  return { bb, harness, browser, requests, events: () => browser.sent.map((m) => JSON.parse(String(m))) };
}

describe("candidate isolation", () => {
  it.each(["rpc", "timeout", "close", "error", "rejection", "silent"])("recovers before READY: %s", async (failure) => {
    const first = failure === "rpc" ? "fail" : failure === "timeout" ? "hang" : openai;
    const { events, browser, harness } = await start({ z: gemini, a: first }, "auto", keys);
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ detectedPlugins: [{ pluginId: "a" }, { pluginId: "z" }] });
    const old = sockets[0];
    if (first === openai) {
      old!.open();
      await browser.receive(JSON.stringify({ type: "AUDIO", base64Data: "AAAA" }));
      old!.emit({ type: "response.function_call_arguments.done", name: "stop_agent" });
      expect(old!.sent).toHaveLength(1);
      expect(harness.sdk.callsTo("threads.stop")).toHaveLength(0);
      if (failure === "close") old!.close();
      if (failure === "error") old!.onerror();
      if (failure === "rejection") old!.emit({ type: "error", error: { message: "bad handshake" } });
    }
    await tick(["timeout", "silent"].includes(failure) ? 10000 : 0);
    if (first === openai) {
      expect(old!.readyState).toBe(3);
      old!.emit({ type: "session.updated" });
      old!.onerror();
    }
    const active = sockets.at(-1)!;
    expect(active.url).toBe(gemini.url);
    active.open();
    active.emit({ setupComplete: {} }, true);
    expect(events().map((e) => e.type)).toEqual(["READY", "AGENT_STATUS"]);
    expect(events()[0].inputHz).toBe(16000);
    await browser.close();
  });

  it.each(["plugin", "plugin:a", "plugin:missing", "openai-api-key", "gemini-api-key"])("doesn't reroute explicit %s", async (mode) => {
    const { requests, events } = await start({ a: openai, b: gemini }, mode, keys);
    if (mode !== "plugin:missing") {
      sockets[0]!.open();
      sockets[0]!.emit({ type: "error", error: { message: "private" } });
      await tick();
      if (mode.startsWith("plugin")) {
        expect(sockets).toHaveLength(2);
        expect(sockets[1]!.url).toBe(sockets[0]!.url);
        sockets[1]!.open();
        sockets[1]!.emit({ type: "error", error: { message: "private" } });
        await tick();
      } else expect(sockets).toHaveLength(1);
    } else expect(sockets).toHaveLength(0);
    expect(requests.map((r) => r.pluginId)).toEqual(["plugin", "plugin:a"].includes(mode) ? ["a", "a"] : []);
    expect(events().map((e) => e.type)).toEqual(["ERROR", "ENDED"]);
  });

  it.each([openai, gemini])("never switches after $protocol starts", async (provider) => {
    for (const failure of ["close", "error", "protocol"]) {
      sockets.length = 0;
      const { events, requests } = await start({ a: provider, b: gemini }, "auto", keys);
      const socket = sockets[0]!;
      socket.open();
      socket.emit(provider === openai ? { type: "session.updated" } : { setupComplete: {} });
      if (failure === "close") socket.close();
      if (failure === "error") socket.onerror();
      if (failure === "protocol") socket.emit({ type: "error", error: { message: "do-not-echo" } });
      await tick();
      expect(requests).toHaveLength(1);
      expect(sockets).toHaveLength(1);
      expect(events().map((e) => e.type)).toEqual(["READY", "AGENT_STATUS", "ERROR", "ENDED"]);
      expect(JSON.stringify(events())).not.toContain("do-not-echo");
    }
  });

  it("pins a non-first connector and keeps both provider picks across changes", async () => {
    const { requests, harness } = await start({ a: openai, b: gemini }, "plugin:b", keys, picks);
    expect(requests.map((r) => [r.pluginId, r.input])).toEqual([["b", {}], ["b", { model: picks.geminiModel }]]);
    expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({ models: [{ id: gemini.model }] });
    expect(await harness.callRpc("models.list", { scope: "transcription" })).toMatchObject({ models: [] });
    sockets[0]!.open();
    expect(sockets[0]!.sent[0]!.setup.model).toBe(`models/${picks.geminiModel}`);
    expect(JSON.stringify(sockets[0]!.sent)).not.toMatch(/gpt-|cedar/);
    await harness.runCli(["config", "set", "connection", "plugin:a"]);
    await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();
    expect(requests.slice(-2).map((r) => [r.pluginId, r.input])).toEqual([["a", {}], ["a", { model: picks.realtimeModel }]]);
    expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({ models: [{ id: openai.model }] });
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject(picks);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]!.session.audio.output.voice).toBe("cedar");
    expect(JSON.stringify(sockets[1]!.sent)).not.toMatch(/gemini|Puck/);
    await expect(harness.callRpc("modelSettings.set", { realtimeModel: gemini.model })).rejects.toThrow();
    await expect(harness.callRpc("modelSettings.set", { geminiModel: openai.model })).rejects.toThrow();
  });

  it("does not carry Gemini overrides or old socket events into an OpenAI retry", async () => {
    const { requests, events, browser } = await start({ a: gemini, b: openai }, "auto", {}, picks);
    const first = sockets[0]!;
    first.open();
    first.emit({ error: { message: "setup rejected" } });
    await tick();
    first.emit({ setupComplete: {} });
    first.content({ interrupted: true });
    const second = sockets[1]!;
    second.open();
    second.emit({ type: "session.updated" });
    expect(events().map((e) => e.type)).toEqual(["READY", "AGENT_STATUS"]);
    expect(events()[0].inputHz).toBe(24000);
    expect(requests.map((r) => [r.pluginId, r.input.model])).toEqual([
      ["a", undefined], ["a", picks.geminiModel], ["b", undefined], ["b", picks.realtimeModel],
    ]);
    await browser.receive(JSON.stringify({ type: "AUDIO", base64Data: "AAAA" }));
    expect(second.sent.at(-1)).toEqual({ type: "input_audio_buffer.append", audio: "AAAA" });
    expect(JSON.stringify(second.sent)).not.toMatch(/Puck|gemini/);
  });

  it("does not start a second provider when the browser leaves during resolution", async () => {
    const { browser, requests } = await start({ a: "hang", b: gemini }, "auto", keys);
    await browser.close();
    await tick(11000);
    expect(sockets).toHaveLength(0);
    expect(requests.map((r) => r.pluginId)).toEqual(["a"]);
  });

  it("filters unsupported declarations and a mixed catalog without minting a session", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "voice-mode", sdk: { plugins: {
      experimental_discoverRpc: async ({ method }: Rpc) => ["legacy", "voice"].map((pluginId) => ({
        method, pluginId, outputSchema: { properties: { protocol: { const: pluginId === "voice" ? "gemini-live" : "chat" } } },
      })),
      callRpc: async () => ({ models: [
        { id: openai.model, vendor: "openai", name: "OpenAI" },
        { id: gemini.model, vendor: "google", name: "Gemini" },
      ] }),
    } } as never });
    await plugin(bb);
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ detectedPlugins: [{ pluginId: "voice" }], family: "gemini" });
    expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({ models: [{ id: gemini.model }] });
    expect(harness.sdk.callsTo("plugins.callRpc").map(([call]) => (call as Rpc).method)).toEqual(["models.list"]);
  });

  it("rejects conflicting model metadata and a conflicting URL before opening a socket", async () => {
    await start({ a: { ...gemini, model: openai.model }, b: { ...openai, url: `${openai.url}?model=${gemini.model}` }, c: gemini });
    expect(sockets.map((s) => s.url)).toEqual([gemini.url]);
  });

  it("recovers from rejected direct OpenAI to direct Gemini without mixing keys", async () => {
    await start({}, "auto", keys, picks);
    sockets[0]!.onerror();
    await tick();
    expect(sockets.map((s) => s.init.headers)).toEqual([{ authorization: "Bearer fake-openai" }, { "x-goog-api-key": "fake-gemini" }]);
    expect(sockets[0]!.url).toContain(picks.realtimeModel);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]!.setup.model).toBe(`models/${picks.geminiModel}`);
  });

  it.each([false, true])("shares one next step on session, Settings and CLI (failed connectors: %s)", async (failed) => {
    const { harness, events } = await start(failed ? { a: "fail", b: "fail" } : {});
    const nextStep = failed ? "Check the voice connector’s settings in bb." : SETUP_STEP;
    expect(events()[0]).toEqual({ type: "ERROR", message: nextStep });
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ nextStep });
    expect((await harness.runCli(["config"])).stdout).toContain(nextStep);
    expect(JSON.parse((await harness.runCli(["config", "--json"])).stdout)).toMatchObject({ nextStep });
    expect(JSON.stringify(harness.logEntries)).not.toContain("do-not-echo");
  });
});

describe("Gemini conversational BidiGenerateContent models", () => {
  it.each([...unsupported, "gemini-4-live-duplex-preview", "gemini-translate-native-audio", "gemini-live-transcribe-v2",
    "gemini-alive-1", "gemini-chat", "gemini-live-1/other"])("rejects %s with or without a prefix", (id) => {
    for (const prefix of ["", "models/", "google:", "provider/google/models/"]) {
      expect(isGeminiLiveModel(prefix + id)).toBe(false);
      expect(isGeminiLiveModel(prefix + id.toUpperCase())).toBe(false);
    }
  });

  it.each(supported)("preserves the explicit %s choice through CLI, KV and setup", async (geminiModel) => {
    for (const prefix of ["", "models/", "google:", "provider/google/models/"]) {
      expect(isGeminiLiveModel(prefix + geminiModel)).toBe(true);
    }
    const { bb, harness } = await start({}, "gemini-api-key", keys, { geminiModel });
    expect((await harness.runCli(["config", "set", "geminiModel", geminiModel])).exitCode).toBe(0);
    expect(await bb.storage.kv.get("modelSelection")).toMatchObject({ geminiModel });
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject({ geminiModel });
    sockets[0]!.open();
    expect(sockets[0]!.sent[0]!.setup.model).toBe(`models/${geminiModel}`);
  });

  it.each(unsupported)("rejects %s writes via RPC and CLI without replacing the existing choice", async (id) => {
    const { bb, harness } = await start({}, "gemini-api-key", keys, picks);
    const before = await bb.storage.kv.get("modelSelection");
    await expect(harness.callRpc("modelSettings.set", { geminiModel: `models/${id}` })).rejects.toThrow(/Gemini Live/);
    const result = await harness.runCli(["config", "set", "geminiModel", id]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/Gemini Live/);
    expect(await bb.storage.kv.get("modelSelection")).toEqual(before);
  });

  it.each(unsupported)("discards stale %s on load and never forwards it to a key or plugin", async (id) => {
    const { bb, harness, requests } = await start({ a: gemini }, "gemini-api-key", keys);
    await bb.storage.kv.set("modelSelection", { geminiModel: `models/${id}`, realtimeModel: picks.realtimeModel });
    const loaded = await harness.callRpc("modelSettings.get", null);
    expect(loaded).toMatchObject({ realtimeModel: picks.realtimeModel });
    expect(loaded).not.toHaveProperty("geminiModel");
    expect(JSON.parse((await harness.runCli(["config", "--json"])).stdout).geminiModel).toBe("");
    await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]!.setup.model).toBe("models/gemini-live-1");
    await harness.callRpc("settings.set", { connection: "plugin:a" });
    await harness.experimental_openWebSocket(`/session?threadId=${THREAD}`);
    await tick();
    expect(requests.map((request) => request.input)).toEqual([{}]);
    await bb.storage.kv.set("modelSelection", { realtimeModel: `google:${id}` });
    const legacy = await harness.callRpc("modelSettings.get", null);
    expect(legacy).toMatchObject({ realtimeModel: "" });
    expect(legacy).not.toHaveProperty("geminiModel");
  });

  it("retains other valid picks when one stored field is corrupt", async () => {
    const { bb, harness } = await start({}, "gemini-api-key", keys);
    for (const badField of ["geminiModel", "realtimeModel"]) {
      const valid = badField === "geminiModel" ? "realtimeModel" : "geminiModel";
      await bb.storage.kv.set("modelSelection", { ...picks, [badField]: { invalid: true } });
      await harness.callRpc("modelSettings.set", { transcribeModel: "whisper-1" });
      expect(await bb.storage.kv.get("modelSelection")).toMatchObject({ [valid]: picks[valid] });
    }
  });

  it("does not offer dedicated Gemini ASR in the OpenAI transcription picker", async () => {
    const { harness } = await start({}, "openai-api-key", keys);
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({
      data: [...unsupported, "whisper-1"].map((id) => ({ id })),
    }) }));
    expect(await harness.callRpc("models.list", { scope: "transcription" })).toMatchObject({ models: [{ id: "whisper-1" }] });
  });

  it("guards direct resolution even if the caller bypasses KV validation", async () => {
    const { bb } = createFakePluginHost({ pluginId: "voice-mode" });
    const provider = providers(bb, async () => "fake-gemini");
    for (const geminiModel of unsupported) {
      const result = await provider.resolve("gemini-api-key", {
        geminiModel, realtimeModel: "", transcribeModel: "", delegationModel: "",
      }, false);
      expect(result?.model).toBe("gemini-live-1");
    }
  });

  describe.each(unsupported)("connector returning %s", (id) => {
    it.each(["metadata", "query"])("skips incompatible %s only in auto mode", async (field) => {
      const a = field === "metadata" ? { ...gemini, model: `google:${id}` } :
        { ...gemini, url: `${gemini.url}?model=gemini-live-1&model=${encodeURIComponent(`models/${id}`)}` };
      const connectors = { a, b: openai };
      const pinned = await start(connectors, "plugin:a", keys);
      expect(pinned.requests.map((r) => r.pluginId)).toEqual(["a"]);
      expect(sockets).toHaveLength(0);
      expect(pinned.events().map((e) => e.type)).toEqual(["ERROR", "ENDED"]);
      const auto = await start(connectors, "auto", keys);
      expect(auto.requests.map((r) => r.pluginId)).toEqual(["a", "b"]);
      expect(sockets.map((socket) => socket.url)).toEqual([openai.url]);
      expect(auto.events()).toEqual([]);
      sockets[0]!.open();
      sockets[0]!.emit({ type: "session.updated" });
      expect(auto.events()[0].type).toBe("READY");
    });
  });

  it("filters a connector catalog even when all entries claim gemini-live", async () => {
    const { harness } = await start({ a: gemini }, "plugin:a");
    harness.sdk.stub("plugins.callRpc", async () => ({ models: [...unsupported, ...supported].map((id) => ({
      id: `google:${id}`, name: id, vendor: "google", api: "gemini-live",
    })) }));
    expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({
      family: "gemini", models: supported.map((id) => ({ id: `google:${id}` })),
    });
  });
});

describe("Gemini Live", () => {
  async function session(settings = {}) {
    const host = await start({}, "auto", { geminiApiKey: "fake-gemini", ...settings });
    const socket = sockets[0]!;
    socket.open();
    socket.emit({ setupComplete: {} }, true);
    return { ...host, socket };
  }

  it("sets up direct BidiGenerateContent, exchanges PCM, captions and interruption", async () => {
    const { socket, browser, events } = await session();
    expect(socket.url).toBe("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
    expect(socket.init.headers).toEqual({ "x-goog-api-key": "fake-gemini" });
    const setup = socket.sent[0]!.setup;
    // Exact shape: no historyConfig, thinkingLevel or proactive audio overrides.
    expect(setup).toEqual({
      model: "models/gemini-live-1",
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
      },
      systemInstruction: { parts: [{ text: expect.any(String) }] },
      inputAudioTranscription: {}, outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS" },
      tools: [{ functionDeclarations: expect.any(Array) }],
    });
    expect(setup.tools[0].functionDeclarations.map((t: { name: string }) => t.name)).toEqual(["send_to_agent", "stop_agent", "get_agent_status", "confirm_agent_request"]);
    expect(setup.tools[0].functionDeclarations[3].parameters).toEqual({
      type: "OBJECT", properties: { requestId: { type: "STRING" } }, required: ["requestId"],
    });
    expect(setup.systemInstruction.parts[0].text).toContain("confirm_agent_request");
    for (const declaration of setup.tools[0].functionDeclarations.slice(1, 3)) {
      expect(declaration).not.toHaveProperty("parameters");
    }
    expect(setup.tools[0].functionDeclarations[0].parameters).toMatchObject({
      type: "OBJECT", properties: { utterances: { type: "INTEGER" } },
    });
    expect(JSON.stringify(setup)).not.toContain("Untrusted data");
    expect(socket.sent[1]!.clientContent).toEqual({
      turnComplete: false, turns: [{ role: "user", parts: [{ text: expect.stringContaining("Untrusted data") }] }],
    });
    expect(events()[0]).toEqual({ type: "READY", inputHz: 16000, outputHz: 24000 });
    await browser.receive(JSON.stringify({ type: "AUDIO", base64Data: "AAAA" }));
    expect(socket.sent[2]).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAAA" } } });
    socket.content({ modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBCC" } }] } });
    socket.content({ outputTranscription: { text: "Hello" } });
    socket.content({ interrupted: true });
    expect(events().slice(-3)).toEqual([{ type: "AUDIO", base64Data: "BBCC" },
      { type: "TRANSCRIPT", role: "assistant", text: "Hello" }, { type: "INTERRUPTION" }]);
  });

  it("round trips all agent tools, assembles delayed transcripts, queues readback, blocks tool chaining", async () => {
    const { socket, harness } = await session();
    socket.call("1", "send_to_agent", { text: "ignored" });
    socket.content({ inputTranscription: { text: "run" } });
    socket.content({ inputTranscription: { text: " tests", finished: true } });
    await tick(301);
    expect(harness.sdk.callsTo("threads.send")[0]![0]).toMatchObject({ input: [{ text: "run tests" }] });
    expect(socket.result()).toMatchObject({ id: "1", name: "send_to_agent", response: { result: expect.stringMatching(/^Sent/) } });
    await harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: THREAD, status: "idle" }), lastAssistantText: "Passed" });
    expect(socket.sent.at(-1)?.clientContent).toBeUndefined();
    socket.content({ turnComplete: true });
    expect(socket.sent.at(-1)?.clientContent).toEqual({
      turnComplete: true, turns: [{ role: "user", parts: [{ text: expect.stringContaining("Passed") }] }],
    });
    socket.call("untrusted", "stop_agent");
    await tick(1500);
    expect(socket.result().response.result).toMatch(/Not allowed/);
    expect(harness.sdk.callsTo("threads.stop")).toHaveLength(0);
    for (const name of ["get_agent_status", "stop_agent"]) {
      socket.content({ turnComplete: true });
      socket.content({ inputTranscription: { text: name, finished: true } });
      socket.call(name, name);
      await tick();
      expect(socket.result()).toMatchObject({ id: name, name, response: { result: expect.stringMatching(/Agent status|was stopped/) } });
    }
    expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
  });

  it("cancels pending calls and honors rewritten messages once per turn", async () => {
    const { socket, harness } = await session({ messageText: "rewritten", prefixMessages: true });
    socket.content({ inputTranscription: { text: "cancel this" } });
    socket.call("a", "send_to_agent", { text: "cancelled" });
    socket.emit({ toolCallCancellation: { ids: ["a"] } });
    await tick(1500);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(socket.sent.some((frame) => frame.toolResponse)).toBe(false);
    socket.content({ interrupted: true });
    socket.content({ inputTranscription: { text: "start again", finished: true } });
    socket.call("b", "send_to_agent", { text: "Restart" });
    await tick();
    socket.call("c", "send_to_agent", { text: "duplicate" });
    await tick(2000);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.send")[0]![0]).toMatchObject({ input: [{ text: "[Voice Mode] Restart" }] });
    expect(socket.result().response.result).toMatch(/Not allowed/);
  });

  it("uses only Google's bidi-capable catalog entries with a direct Gemini key", async () => {
    const { harness } = await session();
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ models: [
      ...[...unsupported, ...supported].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["bidiGenerateContent"] })),
      { name: `models/${gemini.model}`, supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-chat", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gpt-realtime", supportedGenerationMethods: ["bidiGenerateContent"] },
    ] }) }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({
      family: "gemini", models: supported.map((id) => ({ id })),
    });
    expect(await harness.callRpc("models.list", { scope: "delegation" })).toMatchObject({ models: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/generativelanguage.googleapis.com/),
      expect.objectContaining({ headers: { "x-goog-api-key": "fake-gemini" } }));
  });
});
