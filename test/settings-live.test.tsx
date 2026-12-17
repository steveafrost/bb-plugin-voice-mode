// @vitest-environment jsdom
// The model pickers against a live page: a connection that changes under them,
// RPCs that fail, and answers that come back out of order.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceModeModelSettings } from "../settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Deferred = { resolve(value: unknown): void; reject(error: unknown): void };

const host = vi.hoisted(() => ({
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
const render = () =>
  act(async () => {
    root.render(<VoiceModeModelSettings />);
  });
const signal = (channel: string) => act(async () => host.channels.get(channel)!());
/** What the backend sends when the connection mode or the API key changes. */
const connectionChanged = () => signal("voice-mode:connection-settings");
const realtimeOptions = () =>
  Array.from(container.querySelectorAll<HTMLOptionElement>("#vm-realtime-model option")).map((option) => option.value);
const selects = () => Array.from(container.querySelectorAll("select"));
/** The page's own errors; each picker can also complain, below its select, about a model it cannot list. */
const errors = () => Array.from(container.querySelectorAll(".vm-settings-message--error")).map((el) => el.textContent);
const refreshButton = () => container.querySelector<HTMLButtonElement>(".vm-settings-toolbar button")!;
const caption = () => container.querySelector(".vm-settings-toolbar__caption")!.textContent;
const advanced = () =>
  Array.from(container.querySelectorAll<HTMLButtonElement>(".vm-settings-disclosure")).find((button) =>
    button.textContent!.includes("Advanced model overrides"),
  )!;
const advancedOpen = () => advanced().getAttribute("aria-expanded") === "true";
const notes = () => Array.from(container.querySelectorAll(".vm-settings-note")).map((el) => el.textContent);
const clickRefresh = () => act(async () => refreshButton().click());

beforeEach(() => {
  calls = [];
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
  it("defaults to the connector model and explains when overrides apply", async () => {
    await render();
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    const select = container.querySelector<HTMLSelectElement>("#vm-realtime-model")!;
    expect(select.selectedOptions[0]?.textContent).toBe("Connection default");
    expect(container.textContent).toContain("Overrides the connection plugin default when supported.");
  });

  it("keeps default advanced overrides folded after loading", async () => {
    await render();
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    expect(advancedOpen()).toBe(false);
    expect(container.querySelector("#vm-delegation-model")).toBeNull();
    expect(container.querySelector("#vm-transcribe-model")).toBeNull();
  });
  it("loads once on mount, and not again when the page re-renders", async () => {
    await render();
    expect(callsTo("modelSettings.get")).toHaveLength(1);
    expect(listCalls().map((call) => call.input)).toEqual([
      { scope: "realtime", refresh: false },
      { scope: "transcription", refresh: false },
      { scope: "delegation", refresh: false },
    ]);
    await render();
    expect(listCalls()).toHaveLength(3);
    expect(callsTo("modelSettings.get")).toHaveLength(1);
  });

  it("reloads the lists, without forcing a refresh, when the connection mode or the API key changes", async () => {
    await render();
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    await connectionChanged();
    expect(listCalls()).toHaveLength(6);
    expect(load(1).every((call) => call.input.refresh === false)).toBe(true);
    // The saved choices did load: no need to read them again.
    expect(callsTo("modelSettings.get")).toHaveLength(1);
  });

  it("does not listen for changes to the settings that leave the lists alone", async () => {
    await render();
    expect([...host.channels.keys()].sort()).toEqual(["voice-mode:connection-settings", "voice-mode:model-settings"]);
  });

  it("replaces a stale error and an empty list once the connection is fixed", async () => {
    await render();
    await answerSelection(0);
    await failLoad(0, "No connection plugin installed.");
    await act(async () => callsTo("settings.get")[0]!.resolve({ connection: "openai-api-key", hasOpenaiApiKey: true }));
    expect(errors()).toEqual(["No connection plugin installed."]);
    expect(realtimeOptions()).toEqual([""]);
    expect(advancedOpen()).toBe(false);
    expect(caption()).toBe("Could not load all model lists.");
    await act(async () => advanced().click());
    expect(container.textContent).not.toMatch(/not in (the )?live catalog/);

    await connectionChanged();
    expect(errors()).toEqual([]);
    expect(caption()).toBe("Loading live models...");
    expect(refreshButton().disabled).toBe(true);
    await answerLoad(1, "gpt-realtime");
    expect(errors()).toEqual([]);
    expect(realtimeOptions()).toEqual(["", "gpt-realtime"]);
    expect(caption()).toBe("Live models from your connection.");
    expect(refreshButton().textContent).toBe("Refresh");
    expect(refreshButton().disabled).toBe(false);
  });

  it("checks only the lists that loaded, then validates the saved model on retry", async () => {
    await render();
    await answerSelection(0, { ...SELECTION, realtimeModel: "saved-voice" });
    await act(async () => {
      const [voice, transcription, delegation] = load(0);
      voice!.resolve(catalog());
      transcription!.reject(new Error("Timeout"));
      delegation!.resolve(catalog());
    });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain("saved-voice");
    expect(advancedOpen()).toBe(false);
    await clickRefresh();
    await act(async () => {
      for (const call of load(1)) call.resolve(catalog("saved-voice"));
    });
    expect(advancedOpen()).toBe(true);
    expect(notes()[0]).toContain(SELECTION.transcribeModel);
  });

  it("drops an older load that answers after a newer one", async () => {
    await render();
    await answerSelection(0);
    await connectionChanged();

    await answerLoad(1, "from-api-key");
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
    expect(refreshButton().disabled).toBe(false);

    // The first load, for the connection the user has since left.
    await answerLoad(0, "from-old-plugin");
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
    expect(errors()).toEqual([]);
  });

  it("drops an older load that fails after a newer one succeeded, and keeps loading until the newer one lands", async () => {
    await render();
    await answerSelection(0);
    await connectionChanged();

    await failLoad(0, "Missing proxy token");
    expect(errors()).toEqual([]);
    expect(refreshButton().disabled).toBe(true);
    await answerLoad(1, "from-api-key");
    expect(errors()).toEqual([]);
    expect(realtimeOptions()).toEqual(["", "from-api-key"]);
  });
});

describe("a failed read of the saved choices", () => {
  it("stays on screen, with the pickers locked, after the lists load fine", async () => {
    await render();
    await failSelection(0, "bb server is restarting.");
    await answerLoad(0, "gpt-realtime");
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatch(/Could not load your model choices.*bb server is restarting\..*Refresh to try again/);
    expect(selects().every((select) => select.disabled)).toBe(true);
  });

  it("shows beside a list error instead of replacing it or being replaced", async () => {
    await render();
    await failLoad(0, "OpenAI rejected the API key.");
    await act(async () => callsTo("settings.get")[0]!.reject(new Error("Unavailable")));
    await failSelection(0, "bb server is restarting.");
    expect(errors()).toHaveLength(2);
    expect(errors()[0]).toMatch(/bb server is restarting/);
    expect(errors()[1]).toBe("OpenAI rejected the API key.");
  });

  it("is retried by Refresh, which unlocks the pickers", async () => {
    await render();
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
    await render();
    await failSelection(0, "bb server is restarting.");
    await connectionChanged();
    expect(callsTo("modelSettings.get")).toHaveLength(2);
  });

  it("is not read again by Refresh once it has loaded", async () => {
    await render();
    await answerSelection(0);
    await answerLoad(0, "gpt-realtime");
    await clickRefresh();
    expect(callsTo("modelSettings.get")).toHaveLength(1);
    expect(listCalls()).toHaveLength(6);
  });

  it("does not overwrite a newer read with an older one that fails late", async () => {
    await render();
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
    await render();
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

describe("advanced model overrides", () => {
  const choose = (id: string, value: string) =>
    act(async () => {
      const select = container.querySelector<HTMLSelectElement>(`#${id}`)!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const loadWith = async (selection: typeof SELECTION, transcription: string[] = [SELECTION.transcribeModel]) => {
    await render();
    await answerSelection(0, selection);
    await act(async () => {
      for (const call of load(0)) {
        const scope = call.input.scope as string;
        call.resolve(
          scope === "realtime"
            ? catalog("gpt-realtime-2", "gpt-live-1")
            : scope === "transcription"
              ? catalog(...transcription)
              : catalog("gpt-5-mini"),
        );
      }
    });
  };

  it("keeps the realtime picker up front and the overrides closed on their defaults", async () => {
    await loadWith(SELECTION);
    expect(container.querySelector("#vm-realtime-model")).not.toBeNull();
    expect(advancedOpen()).toBe(false);
    expect(advanced().textContent).toContain("Using defaults");
    expect(container.querySelector("#vm-transcribe-model")).toBeNull();
    expect(container.querySelector("#vm-delegation-model")).toBeNull();
  });

  it("opens on a click, and closes again", async () => {
    await loadWith(SELECTION);
    await act(async () => advanced().click());
    expect(advancedOpen()).toBe(true);
    expect(container.querySelector("#vm-transcribe-model")).not.toBeNull();
    expect(container.querySelector("#vm-delegation-model")).not.toBeNull();
    expect(advanced().getAttribute("aria-controls")).toBe(container.querySelector(".vm-settings-group")!.id);
    await act(async () => advanced().click());
    expect(advancedOpen()).toBe(false);
  });

  it.each([
    ["the transcription model", { ...SELECTION, transcribeModel: "gpt-transcribe" }, "Transcription: gpt-transcribe"],
    ["the delegation model", { ...SELECTION, delegationModel: "gpt-5-mini" }, "Delegation: gpt-5-mini"],
  ])("opens by itself when %s is customized, and can still be closed", async (_name, selection, summary) => {
    await loadWith(selection, ["gpt-4o-mini-transcribe", "gpt-transcribe"]);
    expect(advancedOpen()).toBe(true);
    await act(async () => advanced().click());
    expect(advancedOpen()).toBe(false);
    // Closed, it still says what is set inside.
    expect(advanced().textContent).toContain(summary);
  });

  it("opens by itself when a saved model is missing from the catalog", async () => {
    // The stock transcriber, which the connection does not offer.
    await loadWith(SELECTION, ["gpt-transcribe"]);
    expect(advancedOpen()).toBe(true);
    expect(container.querySelector(".vm-settings-note--error")!.textContent).toMatch(/not in the live catalog/);
  });

  it("stays closed while the lists are still loading", async () => {
    await render();
    await answerSelection(0);
    expect(advanced()).toBeUndefined();
  });

  it("says which override the chosen realtime model ignores", async () => {
    await loadWith({ ...SELECTION, realtimeModel: "gpt-live-1" });
    await act(async () => advanced().click());
    expect(notes()).toEqual(["Ignored by GPT-Live models."]);

    await choose("vm-realtime-model", "gpt-realtime-2");
    await act(async () =>
      callsTo("modelSettings.set")[0]!.resolve({ ...SELECTION, realtimeModel: "gpt-realtime-2" }),
    );
    expect(notes()).toEqual(["Only used by GPT-Live models."]);

    await choose("vm-realtime-model", "");
    await act(async () => callsTo("modelSettings.set")[1]!.resolve(SELECTION));
    expect(notes()).toEqual([]);
  });

  it("saves an override picked inside", async () => {
    await loadWith(SELECTION);
    await act(async () => advanced().click());
    await choose("vm-delegation-model", "gpt-5-mini");
    expect(callsTo("modelSettings.set").map((call) => call.input)).toEqual([{ delegationModel: "gpt-5-mini" }]);
  });
});

it("isolates the Gemini picker and drops stale OpenAI overrides on a provider change", async () => {
  await render();
  await answerSelection(0, { ...SELECTION, realtimeModel: "gpt-realtime", delegationModel: "gpt-5-mini" });
  await answerLoad(0, "gpt-realtime");
  await connectionChanged();
  const id = "gemini-3.1-flash-live-preview";
  await act(async () => {
    for (const call of load(1)) call.resolve({ family: "gemini", models: call.input.scope === "realtime"
      ? [{ id, name: id, vendor: "google", api: "gemini-live" }] : [] });
  });
  expect(container.textContent).not.toMatch(/gpt-|Advanced model overrides/);
  const picker = container.querySelector<HTMLSelectElement>("#vm-gemini-model")!;
  await act(async () => {
    picker.value = id;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(callsTo("modelSettings.set")[0]?.input).toEqual({ geminiModel: id });
});

it("never re-adds incompatible Gemini models from a stale catalog or selection", async () => {
  await render();
  const ids = ["gemini-live-duplex-1", "gemini-4-live-translate", "gemini-transcribe-live-1", "gemini-4-live"];
  await answerSelection(0, { ...SELECTION, geminiModel: ids[0] });
  await act(async () => {
    for (const call of load(0)) call.resolve({ family: "gemini", models: call.input.scope === "realtime"
      ? ids.map((id) => ({ id, name: id, vendor: "google", api: "gemini-live" })) : [] });
  });
  const picker = container.querySelector<HTMLSelectElement>("#vm-gemini-model")!;
  expect(Array.from(picker.options, (option) => option.value)).toEqual(["", "gemini-4-live"]);
  expect(picker.value).toBe("");
  expect(callsTo("modelSettings.set")).toHaveLength(0);
});
