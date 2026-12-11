// @vitest-environment jsdom
// The model pickers against a live page: settings that change under them, RPCs
// that fail, and answers that come back out of order.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceModeModelSettings } from "../settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Values = Record<string, string | number | boolean> | undefined;
type Deferred = { resolve(value: unknown): void; reject(error: unknown): void };

const host = vi.hoisted(() => ({
  values: undefined as Record<string, string | number | boolean> | undefined,
  channels: new Map<string, () => void>(),
  call: null as unknown as (method: string, input: unknown) => Promise<unknown>,
  rpc: { call: (method: string, input: unknown) => host.call(method, input) },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  // bb hands back the same client on every render; the page's effects depend on it.
  useRpc: () => host.rpc,
  useRealtime: (channel: string, handler: () => void) => {
    host.channels.set(channel, handler);
  },
  useSettings: () => ({ values: host.values, isLoading: host.values === undefined }),
}));

const SELECTION = { realtimeModel: "", transcribeModel: "gpt-4o-mini-transcribe", delegationModel: "" };
const model = (id: string) => ({ id, name: id, vendor: "openai" });
const catalog = (...ids: string[]) => ({ models: ids.map(model) });

/** Every RPC the page made, in order, each waiting for the test to answer it. */
let calls: Array<{ method: string; input: any } & Deferred>;
const callsTo = (method: string) => calls.filter((call) => call.method === method);
const listCalls = () => callsTo("models.list");
/** The three models.list calls of the `n`th load (0-based). */
const load = (n: number) => listCalls().slice(n * 3, n * 3 + 3);
const answerLoad = (n: number, realtime: string) =>
  act(async () => {
    for (const call of load(n)) {
      const scope = call.input.scope as string;
      // The saved transcription model is listed, so no picker has a complaint of its own.
      call.resolve(
        scope === "realtime" ? catalog(realtime) : scope === "transcription" ? catalog(SELECTION.transcribeModel) : catalog("gpt-5-mini"),
      );
    }
  });
const failLoad = (n: number, message: string) =>
  act(async () => {
    for (const call of load(n)) call.reject(new Error(message));
  });
const answerSelection = (n: number, value: unknown = SELECTION) => act(async () => callsTo("modelSettings.get")[n]!.resolve(value));
const failSelection = (n: number, message: string) =>
  act(async () => callsTo("modelSettings.get")[n]!.reject(new Error(message)));

let root: Root;
let container: HTMLElement;
const render = (values: Values) =>
  act(async () => {
    host.values = values;
    root.render(<VoiceModeModelSettings />);
  });
const signal = (channel: string) => act(async () => host.channels.get(channel)!());
const realtimeOptions = () =>
  Array.from(container.querySelectorAll<HTMLOptionElement>("#vm-realtime-model option")).map((option) => option.value);
const selects = () => Array.from(container.querySelectorAll("select"));
/** The page's own errors; each picker can also complain, below its select, about a model it cannot list. */
const errors = () => Array.from(container.querySelectorAll(".space-y-4 > p.text-destructive")).map((el) => el.textContent);
const refreshButton = () => container.querySelector("button")!;
const clickRefresh = () => act(async () => refreshButton().click());

beforeEach(() => {
  calls = [];
  host.values = undefined;
  host.channels.clear();
  host.call = (method, input) =>
    new Promise((resolve, reject) => {
      calls.push({ method, input, resolve, reject });
    });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("model lists follow the connection settings", () => {
  it("loads once on mount, not again when the settings arrive", async () => {
    await render(undefined);
    expect(callsTo("modelSettings.get")).toHaveLength(1);
    expect(listCalls().map((call) => call.input)).toEqual([
      { scope: "realtime", refresh: false },
      { scope: "transcription", refresh: false },
      { scope: "delegation", refresh: false },
    ]);
    await render({ connection: "auto", voice: "marin" });
    expect(listCalls()).toHaveLength(3);
    expect(callsTo("modelSettings.get")).toHaveLength(1);
  });

  it("does not load twice when the settings are already there on mount", async () => {
    await render({ connection: "auto" });
    expect(listCalls()).toHaveLength(3);
  });

  it.each([
    ["connection", { connection: "plugin" }],
    ["openaiApiKey", { connection: "auto", openaiApiKey: "set" }],
    ["realtimeUrl", { connection: "auto", realtimeUrl: "wss://example.test/v1/realtime" }],
  ])("reloads the lists, without forcing a refresh, when %s changes", async (_key, next) => {
    await render({ connection: "auto" });
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    await render(next);
    expect(listCalls()).toHaveLength(6);
    expect(load(1).every((call) => call.input.refresh === false)).toBe(true);
    // The saved choices did load: no need to read them again.
    expect(callsTo("modelSettings.get")).toHaveLength(1);
  });

  it("leaves the lists alone when an unrelated setting changes, or the page re-renders", async () => {
    await render({ connection: "auto", voice: "marin" });
    await render({ connection: "auto", voice: "cedar", widgetStyle: "compact" });
    await render({ connection: "auto", voice: "cedar", widgetStyle: "compact" });
    expect(listCalls()).toHaveLength(3);
  });

  it("reloads when the backend says the API key changed, which the page cannot read", async () => {
    await render({ connection: "auto" });
    await signal("voice-mode:connection-settings");
    expect(listCalls()).toHaveLength(6);
    expect(load(1).every((call) => call.input.refresh === false)).toBe(true);
  });

  it("replaces a stale error and an empty list once the connection is fixed", async () => {
    await render({ connection: "plugin" });
    await answerSelection(0);
    await failLoad(0, "No connection plugin installed.");
    expect(errors()).toEqual(["No connection plugin installed."]);
    expect(realtimeOptions()).toEqual([""]);

    await render({ connection: "apiKey" });
    expect(errors()).toEqual([]);
    expect(refreshButton().textContent).toBe("Loading...");
    await answerLoad(1, "gpt-realtime");
    expect(errors()).toEqual([]);
    expect(realtimeOptions()).toEqual(["", "gpt-realtime"]);
    expect(refreshButton().textContent).toBe("Refresh models");
  });

  it("drops an older load that answers after a newer one", async () => {
    await render({ connection: "plugin" });
    await answerSelection(0);
    await render({ connection: "apiKey" });

    await answerLoad(1, "from-api-key");
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
    expect(refreshButton().disabled).toBe(false);

    // The first load, for the connection the user has since left.
    await answerLoad(0, "from-old-plugin");
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
    expect(errors()).toEqual([]);
  });

  it("drops an older load that fails after a newer one succeeded, and keeps loading until the newer one lands", async () => {
    await render({ connection: "plugin" });
    await answerSelection(0);
    await render({ connection: "apiKey" });

    await failLoad(0, "Missing proxy token");
    expect(errors()).toEqual([]);
    expect(refreshButton().textContent).toBe("Loading...");
    await answerLoad(1, "from-api-key");
    expect(errors()).toEqual([]);
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
  });
});

describe("a failed read of the saved choices", () => {
  it("stays on screen, with the pickers locked, after the lists load fine", async () => {
    await render({ connection: "auto" });
    await failSelection(0, "bb server is restarting.");
    await answerLoad(0, "gpt-realtime");
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatch(/Could not load your model choices.*bb server is restarting\..*Refresh models to try again/);
    expect(selects().every((select) => select.disabled)).toBe(true);
  });

  it("shows beside a list error instead of replacing it or being replaced", async () => {
    await render({ connection: "auto" });
    await failLoad(0, "OpenAI rejected the API key.");
    await failSelection(0, "bb server is restarting.");
    expect(errors()).toHaveLength(2);
    expect(errors()[0]).toMatch(/bb server is restarting/);
    expect(errors()[1]).toBe("OpenAI rejected the API key.");
  });

  it("is retried by Refresh models, which unlocks the pickers", async () => {
    await render({ connection: "auto" });
    await failSelection(0, "bb server is restarting.");
    await answerLoad(0, "gpt-realtime");

    await clickRefresh();
    expect(callsTo("modelSettings.get")).toHaveLength(2);
    expect(load(1).every((call) => call.input.refresh === true)).toBe(true);
    // A refresh of the lists does not wipe the reason the pickers are locked.
    expect(errors()).toHaveLength(1);

    await answerSelection(1, { ...SELECTION, realtimeModel: "gpt-realtime" });
    await answerLoad(1, "gpt-realtime");
    expect(errors()).toEqual([]);
    expect(selects().every((select) => !select.disabled)).toBe(true);
    expect(container.querySelector<HTMLSelectElement>("#vm-realtime-model")!.value).toBe("gpt-realtime");
  });

  it("is retried when the connection changes, too", async () => {
    await render({ connection: "auto" });
    await failSelection(0, "bb server is restarting.");
    await render({ connection: "apiKey" });
    expect(callsTo("modelSettings.get")).toHaveLength(2);
  });

  it("is not read again by Refresh models once it has loaded", async () => {
    await render({ connection: "auto" });
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    await clickRefresh();
    expect(callsTo("modelSettings.get")).toHaveLength(1);
    expect(listCalls()).toHaveLength(6);
  });

  it("does not overwrite a newer read with an older one that fails late", async () => {
    await render({ connection: "auto" });
    await signal("voice-mode:model-settings");
    expect(callsTo("modelSettings.get")).toHaveLength(2);
    await answerSelection(1, { ...SELECTION, realtimeModel: "gpt-realtime-mini" });
    await failSelection(0, "timed out");
    await answerLoad(0, "gpt-realtime-mini");
    expect(errors()).toEqual([]);
    expect(selects().every((select) => !select.disabled)).toBe(true);
  });
});

describe("saving a choice", () => {
  it("reports a failed save without locking the pickers or hiding the lists", async () => {
    await render({ connection: "auto" });
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    const select = container.querySelector<HTMLSelectElement>("#vm-realtime-model")!;
    await act(async () => {
      select.value = "gpt-realtime";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(callsTo("modelSettings.set").map((call) => call.input)).toEqual([{ realtimeModel: "gpt-realtime" }]);
    await act(async () => callsTo("modelSettings.set")[0]!.reject(new Error("Could not save.")));
    expect(errors()).toEqual(["Could not save."]);
    expect(selects().every((s) => !s.disabled)).toBe(true);
    expect(realtimeOptions()).toEqual(["", "gpt-realtime"]);
  });
});
