// @vitest-environment jsdom

import { mkdtempSync, rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { VoiceBehaviorSettings, VoiceConnectionSettings, VoiceModeModelSettings } from "../settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bridge = vi.hoisted(() => ({
  channels: new Map<string, Set<() => void>>(),
  rpc: {
    call: async (_method: string, _input: unknown): Promise<unknown> => {
      throw new Error("unwired");
    },
  },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => bridge.rpc,
  useRealtime: (channel: string, handler: () => void) => {
    useEffect(() => {
      const listeners = bridge.channels.get(channel) ?? new Set();
      bridge.channels.set(channel, listeners);
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    }, [channel, handler]);

  },
}));

// A catalog response can trigger more reads in other sections. Drain those
// too rather than estimating filesystem and React latency with a sleep.
const pending = new Set<Promise<unknown>>();
async function flush() {
  do {
    await Promise.allSettled([...pending]);
    await setImmediate();
  } while (pending.size);
}

let dir: string;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vm-repro-"));
  bridge.channels.clear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function mountAllSettings(host: ReturnType<typeof createFakePluginHost>) {
  const { bb, harness } = host;

  const origPublish = bb.realtime.publish.bind(bb.realtime);
  bb.realtime.publish = (channel: string, payload: unknown) => {
    origPublish(channel, payload);
    for (const h of bridge.channels.get(channel) ?? []) {
      h();
    }
  };

  (bb.storage as { experimental_directory?: () => string }).experimental_directory = () => dir;
  await plugin(bb);

  bridge.rpc.call = async (method: string, input: unknown) => {
    const call = harness.callRpc(method, input);
    pending.add(call);
    try { return await call; } finally { pending.delete(call); }
  };

  await act(async () => {
    root.render(
      <div>
        <section data-section="connection">
          <VoiceConnectionSettings />
        </section>
        <section data-section="behavior">
          <VoiceBehaviorSettings />
        </section>
        <section data-section="models">
          <VoiceModeModelSettings />
        </section>
      </div>,
    );
  });
  await act(async () => {
    await flush();
  });
  return harness;
}

describe("Provider settings integration", () => {
  it("keeps fallback keys unused when a connector has no catalog", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const host = createFakePluginHost({
      sdk: {
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) => {
            if (method === "realtimeConnection") {
              return [{ pluginId: "realtime-gateway", method: "realtimeConnection" }];
            }
            return []; // No models.list RPC!
          },
        },
      } as never,
    });

    const harness = await mountAllSettings(host);

    await act(async () => {
      await harness.callRpc("geminiApiKey.set", { apiKey: "AIza-fallback-key" });
      await flush();
    });

    const connText = container.querySelector('[data-section="connection"]')!.textContent ?? "";
    const modelsEl = container.querySelector('[data-section="models"]')!;
    expect(connText).toContain("Plugin detected: realtime-gateway");
    expect(fetch).not.toHaveBeenCalled();
    expect(modelsEl.textContent).toContain("no model list");
    expect(modelsEl.querySelector("#vm-gemini-model")).toBeNull();
    expect(modelsEl.querySelector("#vm-realtime-model")).toBeNull();
  });

  it("shows only the primary family when its catalog fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401 })));

    const host = createFakePluginHost({
      sdk: { plugins: { experimental_discoverRpc: async () => [] } } as never,
    });
    const harness = await mountAllSettings(host);

    await act(async () => {
      await harness.callRpc("apiKey.set", { apiKey: "sk-expired" });
      await harness.callRpc("geminiApiKey.set", { apiKey: "AIza-valid" });
      await flush();
    });

    const connText = container.querySelector('[data-section="connection"]')!.textContent ?? "";
    const behaviorEl = container.querySelector('[data-section="behavior"]')!;
    const modelsEl = container.querySelector('[data-section="models"]')!;
    expect(fetch).toHaveBeenCalled();
    for (const [url] of vi.mocked(fetch).mock.calls) expect(url).toBe("https://api.openai.com/v1/models");
    expect(connText).toContain("OpenAI API key configured");
    expect(behaviorEl.querySelector("#vm-voice")).not.toBeNull();
    expect(behaviorEl.querySelector("#vm-gemini-voice")).toBeNull();
    expect(modelsEl.querySelector("#vm-gemini-model")).toBeNull();
    expect(modelsEl.querySelector("#vm-realtime-model")).not.toBeNull();
  });

  it("updates both sections after learning the connector family", async () => {
    const host = createFakePluginHost({
      sdk: {
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) => {
            if (method === "realtimeConnection") {
              return [{ pluginId: "gemini-proxy", method: "realtimeConnection" }];
            }
            if (method === "models.list") {
              return [{ pluginId: "gemini-proxy", method: "models.list" }];
            }
            return [];
          },
          callRpc: async ({ method, input }: { method: string; input: { scope?: string } }) => {
            if (method === "models.list") {
              await Promise.resolve();
              return {
                models:
                  input.scope === "realtime"
                    ? [{ id: "gemini-live-1", name: "Gemini Live 1", vendor: "google", api: "gemini-live" }]
                    : [],
              };
            }
            throw new Error(`Unexpected rpc: ${method}`);
          },
        },
      } as never,
    });

    await mountAllSettings(host);
    await act(flush);

    const behaviorEl = container.querySelector('[data-section="behavior"]')!;
    const modelsEl = container.querySelector('[data-section="models"]')!;
    expect(modelsEl.querySelector("#vm-gemini-model")).not.toBeNull();
    expect(modelsEl.querySelector("#vm-realtime-model")).toBeNull();
    expect(behaviorEl.querySelector("#vm-gemini-voice")).not.toBeNull();
    expect(behaviorEl.querySelector("#vm-voice")).toBeNull();
  });

  it("honors a Gemini override and keeps both model lists", async () => {
    class FakeUpstream {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify(url.endsWith("gemini") ? { setupComplete: {} } : { type: "session.updated" }) });
        });
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", Object.assign(FakeUpstream, { OPEN: 1 }));

    const requestedModels: Array<string | undefined> = [];
    const host = createFakePluginHost({
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ id: "thr_multi1" }),
          output: async () => ({ output: null }),
          interactions: { list: async () => [] },
        },
        plugins: {
          experimental_discoverRpc: async ({ method }: { method: string }) => {
            if (method === "realtimeConnection") {
              return [
                {
                  pluginId: "multi-proxy",
                  method: "realtimeConnection",
                  outputSchema: {
                    properties: { protocol: { enum: ["openai-realtime", "gemini-live"] } },
                  },
                },
              ];
            }
            if (method === "models.list") {
              return [{ pluginId: "multi-proxy", method: "models.list" }];
            }
            return [];
          },
          callRpc: async ({ method, input }: { method: string; input: { scope?: string; model?: string } }) => {
            if (method === "models.list") {
              if (input.scope === "realtime") {
                return {
                  models: [
                    { id: "gpt-realtime-2", name: "GPT Realtime 2", vendor: "openai", api: "openai-realtime" },
                    { id: "gemini-live-1", name: "Gemini Live 1", vendor: "google", api: "gemini-live" },
                  ],
                };
              }
              return { models: [{ id: "gpt-4o-mini-transcribe", name: "gpt-4o-mini-transcribe", vendor: "openai" }] };
            }
            if (method === "realtimeConnection") {
              requestedModels.push(input.model);
              if (input.model === "gemini-live-1") {
                return {
                  protocol: "gemini-live",
                  url: "wss://example.invalid/gemini",
                  headers: {},
                  model: "gemini-live-1",
                };
              }
              return {
                protocol: "openai-realtime",
                url: "wss://example.invalid/openai?model=gpt-realtime-2",
                headers: {},
                model: "gpt-realtime-2",
              };
            }
            throw new Error(`Unexpected rpc: ${method}`);
          },
        },
      } as never,
    });

    const harness = await mountAllSettings(host);

    const modelsEl = container.querySelector('[data-section="models"]')!;
    expect(modelsEl.querySelector("#vm-gemini-model")).not.toBeNull();
    expect(modelsEl.querySelector("#vm-realtime-model")).not.toBeNull();

    await act(async () => {
      await harness.callRpc("modelSettings.set", { realtimeModel: "gpt-realtime-mini" });
      await harness.callRpc("modelSettings.set", { geminiModel: "gemini-live-1" });
      await flush();
    });

    const ws = await harness.experimental_openWebSocket("/session?threadId=thr_multi1");
    await vi.waitFor(() => expect(requestedModels).toEqual([undefined, "gemini-live-1"]));
    await ws.close();

    await act(async () => {
      await harness.callRpc("modelSettings.set", { realtimeModel: "gpt-realtime-mini" });
      await flush();
    });
    const next = await harness.experimental_openWebSocket("/session?threadId=thr_multi1");
    await vi.waitFor(() => expect(requestedModels.slice(2)).toEqual([undefined, "gpt-realtime-mini"]));
    await next.close();

    const refreshBtn = modelsEl.querySelector<HTMLButtonElement>(".vm-settings-toolbar button")!;
    await act(async () => {
      refreshBtn.click();
      await flush();
    });
    expect(modelsEl.querySelector("#vm-gemini-model")).not.toBeNull();

    const freshSnap = (await harness.callRpc("settings.get", null)) as { family?: string };
    expect(freshSnap.family).toBeUndefined();
  });
});
