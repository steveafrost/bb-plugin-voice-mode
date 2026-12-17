// @vitest-environment jsdom
// The Voice & behavior and Connection sections against a live page: what each
// connection mode shows and hides, and what each control saves.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MULTIPLE_PLUGINS_NOTE, PLUGINS } from "../connection-plugins";
import type { VoiceSettingsSnapshot } from "../contract";
import { VoiceBehaviorSettings, VoiceConnectionSettings, apiKeyDisclosure, connectionStatus } from "../settings";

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

const snapshot = (overrides: Partial<VoiceSettingsSnapshot> = {}): VoiceSettingsSnapshot => ({
  connection: "auto",
  voice: "marin",
  widgetStyle: "detailed",
  messageText: "verbatim",
  prefixMessages: false,
  hasOpenaiApiKey: false,
  hasGeminiApiKey: false,
  secretStorageMode: "file",
  detectedPlugins: [],
  ...overrides,
});
const PROXY = [{ pluginId: "proxy-ai" }];

/** Every RPC the page made, in order, each waiting for the test to answer it. */
let calls: Array<{ method: string; input: any } & Deferred>;
const callsTo = (method: string) => calls.filter((call) => call.method === method);
const answer = (method: string, n: number, value: unknown) => act(async () => callsTo(method)[n]!.resolve(value));
const fail = (method: string, n: number, message: string) =>
  act(async () => callsTo(method)[n]!.reject(new Error(message)));

let root: Root;
let container: HTMLElement;
const signal = (channel: string) => act(async () => host.channels.get(channel)!());
const text = () => container.textContent ?? "";
const select = (id: string) => container.querySelector<HTMLSelectElement>(`#${id}`)!;
const choose = (id: string, value: string) =>
  act(async () => {
    select(id).value = value;
    select(id).dispatchEvent(new Event("change", { bubbles: true }));
  });
const button = (name: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent!.trim() === name);
const click = (el: HTMLElement) => act(async () => el.click());
const errors = () => Array.from(container.querySelectorAll(".vm-settings-message--error")).map((el) => el.textContent);
const labels = () => Array.from(container.querySelectorAll(".vm-settings-label")).map((el) => el.textContent);
const disclosure = (name: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>(".vm-settings-disclosure")).find((el) =>
    el.textContent!.includes(name),
  );
const keyInput = () => container.querySelector<HTMLInputElement>("#vm-openai-api-key");
const type = (value: string) =>
  act(async () => {
    const input = keyInput()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Voice & behavior", () => {
  const mount = async (values = snapshot()) => {
    await act(async () => root.render(<VoiceBehaviorSettings />));
    await answer("settings.get", 0, values);
  };
  const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;

  it("shows the saved values in four plainly labelled rows", async () => {
    await mount(snapshot({ voice: "cedar", widgetStyle: "compact", messageText: "rewritten", prefixMessages: true }));
    expect(labels()).toEqual(["Voice", "Sidebar widget", "Messages to agent", "Tag spoken messages"]);
    expect(select("vm-voice").value).toBe("cedar");
    expect(select("vm-widget-style").value).toBe("compact");
    expect(select("vm-message-text").value).toBe("rewritten");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(Array.from(select("vm-voice").options).map((option) => option.textContent)).toEqual([
      "Marin",
      "Cedar",
      "Alloy",
      "Ash",
      "Ballad",
      "Coral",
      "Echo",
      "Sage",
      "Shimmer",
      "Verse",
    ]);
    expect(text()).toContain("Reads replies aloud.");
    expect(text()).toContain("Detailed shows the thread name. Compact hides it.");
    expect(text()).toContain("Send the transcript or let the voice model rewrite it.");
    expect(text()).toContain("Add [Voice Mode] to the start of each spoken message.");
    // No rule in brackets on any label or option.
    expect(text()).not.toMatch(/\((default|empty)/i);
  });

  it("locks the controls until the saved values arrive", async () => {
    await act(async () => root.render(<VoiceBehaviorSettings />));
    expect(Array.from(container.querySelectorAll("select")).every((el) => el.disabled)).toBe(true);
    expect(toggle().disabled).toBe(true);
    await answer("settings.get", 0, snapshot());
    expect(Array.from(container.querySelectorAll("select")).every((el) => !el.disabled)).toBe(true);
    expect(toggle().disabled).toBe(false);
  });

  it.each([
    ["vm-voice", "ash", { voice: "ash" }],
    ["vm-widget-style", "compact", { widgetStyle: "compact" }],
    ["vm-message-text", "rewritten", { messageText: "rewritten" }],
  ])("saves a choice from %s, and shows it before the answer", async (id, value, patch) => {
    await mount();
    await choose(id, value);
    expect(callsTo("settings.set").map((call) => call.input)).toEqual([patch]);
    expect(select(id).value).toBe(value);
    await answer("settings.set", 0, snapshot(patch as Partial<VoiceSettingsSnapshot>));
    expect(select(id).value).toBe(value);
    expect(errors()).toEqual([]);
  });

  it("names the switch by its label and saves a flip", async () => {
    await mount();
    const labelledBy = toggle().getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelledBy)!.textContent).toBe("Tag spoken messages");
    expect(toggle().type).toBe("button");
    for (const control of [...Array.from(container.querySelectorAll("select")), toggle()]) {
      const description = document.getElementById(control.getAttribute("aria-describedby")!);
      expect(description).toBe(control.closest(".vm-settings-row")!.querySelector(".vm-settings-desc"));
    }
    await click(toggle());
    expect(callsTo("settings.set").map((call) => call.input)).toEqual([{ prefixMessages: true }]);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("puts back the saved value, with the reason, when a save fails", async () => {
    await mount();
    await choose("vm-voice", "echo");
    await fail("settings.set", 0, "bb server is restarting.");
    expect(errors()).toEqual(["bb server is restarting."]);
    await answer("settings.get", 1, snapshot());
    expect(select("vm-voice").value).toBe("marin");
  });

  it("follows a change made somewhere else", async () => {
    await mount();
    await signal("voice-mode:settings");
    await answer("settings.get", 1, snapshot({ voice: "sage" }));
    expect(select("vm-voice").value).toBe("sage");
  });

  it("offers to try again when the values cannot be read", async () => {
    await act(async () => root.render(<VoiceBehaviorSettings />));
    await fail("settings.get", 0, "timed out");
    expect(errors()[0]).toMatch(/Could not load your settings: timed out/);
    await click(button("Try again")!);
    await answer("settings.get", 1, snapshot({ voice: "verse" }));
    expect(errors()).toEqual([]);
    expect(select("vm-voice").value).toBe("verse");
  });

  it("drops an older read that answers after a newer one", async () => {
    await act(async () => root.render(<VoiceBehaviorSettings />));
    await signal("voice-mode:settings");
    await answer("settings.get", 1, snapshot({ voice: "coral" }));
    await answer("settings.get", 0, snapshot({ voice: "alloy" }));
    expect(select("vm-voice").value).toBe("coral");
  });
});

describe("Connection", () => {
  const mount = async (values: VoiceSettingsSnapshot) => {
    await act(async () => root.render(<VoiceConnectionSettings />));
    await answer("settings.get", 0, values);
  };
  const status = () => container.querySelector<HTMLElement>(".vm-settings-status")!;
  const pluginList = () => container.querySelector(".vm-settings-plugins");

  describe("status", () => {
    it.each([
      ["a plugin in automatic mode", snapshot({ detectedPlugins: PROXY }), "ok", "Plugin detected: proxy-ai", ""],
      [
        "a plugin, even with a key saved",
        snapshot({ detectedPlugins: PROXY, hasOpenaiApiKey: true }),
        "ok",
        "Plugin detected: proxy-ai",
        "",
      ],
      [
        "the first of several plugins",
        snapshot({ connection: "auto", detectedPlugins: [...PROXY, { pluginId: "realtime-gateway" }] }),
        "ok",
        "Plugin detected: proxy-ai",
        MULTIPLE_PLUGINS_NOTE,
      ],
      [
        "the key as the automatic fallback",
        snapshot({ hasOpenaiApiKey: true }),
        "ok",
        "OpenAI API key configured",
        "Audio goes directly to OpenAI.",
      ],
      [
        "the key when plugins are ignored",
        snapshot({ connection: "openai-api-key", hasOpenaiApiKey: true, detectedPlugins: PROXY }),
        "ok",
        "OpenAI API key configured",
        "Audio goes directly to OpenAI.",
      ],
      [
        "nothing in automatic mode",
        snapshot(),
        "warn",
        "Not configured",
        "Add an OpenAI or Gemini API key in Voice Mode settings.",
      ],
      [
        "no plugin in plugin-only mode, key or not",
        snapshot({ connection: "plugin", hasOpenaiApiKey: true }),
        "warn",
        "Not configured",
        "Enable a realtime connection plugin in bb settings.",
      ],
      [
        "no key in key-only mode, plugin or not",
        snapshot({ connection: "openai-api-key", detectedPlugins: PROXY }),
        "warn",
        "Not configured",
        "Add an OpenAI API key in Voice Mode settings.",
      ],
    ])("reports %s", async (_name, values, tone, label, detail) => {
      expect(connectionStatus(values)).toEqual({ tone, label, detail });
      await mount(values);
      expect(status().dataset.tone).toBe(tone);
      expect(status().querySelector(".vm-settings-status__label")!.textContent).toBe(label);
      expect(status().querySelector(".vm-settings-status__detail")?.textContent ?? "").toBe(detail);
    });
  });

  describe("connection mode", () => {
    it("offers every mode and connector in plain words, with a line about the one chosen", async () => {
      await mount(snapshot({ detectedPlugins: PROXY }));
      expect(Array.from(select("vm-connection").options).map((option) => [option.value, option.textContent])).toEqual([
        ["auto", "Automatic"],
        ["plugin", "Connection plugin only"],
        ["openai-api-key", "OpenAI API key"],
        ["gemini-api-key", "Gemini API key"],
        ["plugin:proxy-ai", "proxy-ai"],
      ]);
      const hint = document.getElementById(select("vm-connection").getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toBe("Tries plugins in order, then saved OpenAI and Gemini keys. Only switches before audio starts.");

      await choose("vm-connection", "plugin");
      expect(callsTo("settings.set").map((call) => call.input)).toEqual([{ connection: "plugin" }]);
      expect(hint.textContent).toBe("Uses only the first detected plugin. Never uses saved keys.");

      await answer("settings.set", 0, snapshot({ connection: "plugin", detectedPlugins: PROXY }));
      await choose("vm-connection", "openai-api-key");
      expect(document.getElementById(select("vm-connection").getAttribute("aria-describedby")!)!.textContent).toBe(
        "Ignores connection plugins.",
      );
    });
  });

  describe("automatic, with a connection plugin installed", () => {
    const values = snapshot({ detectedPlugins: PROXY });

    it("tucks the API key and the plugin list behind two quiet rows", async () => {
      expect(apiKeyDisclosure(values)).toBe("collapsed");
      await mount(values);
      expect(labels()).toEqual(["Connection mode"]);
      expect(keyInput()).toBeNull();
      expect(pluginList()).toBeNull();
      expect(disclosure("Add fallback OpenAI API key")!.getAttribute("aria-expanded")).toBe("false");
      expect(disclosure("Browse connection plugins")!.getAttribute("aria-expanded")).toBe("false");
    });

    it("opens the API key row on a click, and closes it again", async () => {
      await mount(values);
      await click(disclosure("Add fallback OpenAI API key")!);
      expect(keyInput()).not.toBeNull();
      expect(disclosure("Add fallback OpenAI API key")!.getAttribute("aria-expanded")).toBe("true");
      expect(disclosure("Add fallback OpenAI API key")!.getAttribute("aria-controls")).toBe(
        keyInput()!.closest(".vm-settings-group")!.id,
      );
      await click(disclosure("Add fallback OpenAI API key")!);
      expect(keyInput()).toBeNull();
    });

    it("opens the plugin list on a click, and closes it again", async () => {
      await mount(values);
      await click(disclosure("Browse connection plugins")!);
      expect(pluginList()).not.toBeNull();
      expect(disclosure("Browse connection plugins")!.getAttribute("aria-controls")).toBe(pluginList()!.id);
      await click(disclosure("Browse connection plugins")!);
      expect(pluginList()).toBeNull();
    });

    it("identifies a saved fallback and offers to replace it without revealing it", async () => {
      const withKey = snapshot({ detectedPlugins: PROXY, hasOpenaiApiKey: true });
      expect(apiKeyDisclosure(withKey)).toBe("open");
      await mount(withKey);
      expect(disclosure("Add fallback OpenAI API key")).toBeUndefined();
      expect(keyInput()!.value).toBe("");
      expect(keyInput()!.placeholder).toBe("New key");
      expect(button("Replace")!.disabled).toBe(true);
      expect(text()).toContain("Fallback only.");
      expect(text()).toContain("Saved on host");
    });
  });

  describe("automatic, with no connection plugin", () => {
    it("offers both setup paths without expanding install instructions", async () => {
      expect(apiKeyDisclosure(snapshot())).toBe("open");
      await mount(snapshot());
      expect(disclosure("Add fallback OpenAI API key")).toBeUndefined();
      expect(keyInput()).not.toBeNull();
      expect(disclosure("Browse connection plugins")!.getAttribute("aria-expanded")).toBe("false");
      expect(pluginList()).toBeNull();
      expect(text()).not.toContain("Saved on host");
      expect(button("Remove")).toBeUndefined();
    });

    it("can open and fold the plugin list", async () => {
      await mount(snapshot());
      await click(disclosure("Browse connection plugins")!);
      expect(pluginList()).not.toBeNull();
      await click(disclosure("Browse connection plugins")!);
      expect(pluginList()).toBeNull();
    });
  });

  describe("connection plugin only", () => {
    it("hides the API key completely when none is saved", async () => {
      const values = snapshot({ connection: "plugin", detectedPlugins: PROXY });
      expect(apiKeyDisclosure(values)).toBe("hidden");
      await mount(values);
      expect(labels()).toEqual(["Connection mode"]);
      expect(keyInput()).toBeNull();
      expect(disclosure("Add fallback OpenAI API key")).toBeUndefined();
      expect(disclosure("Browse connection plugins")).toBeDefined();
    });

    it("shows a saved key as unused, with a way to remove it", async () => {
      const values = snapshot({ connection: "plugin", detectedPlugins: PROXY, hasOpenaiApiKey: true });
      expect(apiKeyDisclosure(values)).toBe("unused");
      await mount(values);
      expect(labels()).toEqual(["Connection mode", "Saved OpenAI API key"]);
      expect(text()).toContain("Unused in plugin-only mode.");
      expect(keyInput()).toBeNull();

      await click(button("Remove")!);
      expect(callsTo("apiKey.set").map((call) => call.input)).toEqual([{ apiKey: null }]);
      await answer("apiKey.set", 0, { hasOpenaiApiKey: false });
      expect(labels()).toEqual(["Connection mode"]);
    });

    it("opens the plugin list when no plugin is installed", async () => {
      await mount(snapshot({ connection: "plugin" }));
      expect(pluginList()).not.toBeNull();
    });
  });

  describe("OpenAI API key", () => {
    it("shows the key and hides everything about connection plugins", async () => {
      const values = snapshot({ connection: "openai-api-key", detectedPlugins: PROXY });
      expect(apiKeyDisclosure(values)).toBe("open");
      await mount(values);
      expect(labels()).toEqual(["Connection mode", "OpenAI API key"]);
      expect(keyInput()).not.toBeNull();
      expect(disclosure("Browse connection plugins")).toBeUndefined();
      expect(pluginList()).toBeNull();
      expect(text()).not.toContain("Realtime Gateway");
    });

    it("takes the key in a password field that browsers do not fill or remember", async () => {
      await mount(snapshot({ connection: "openai-api-key" }));
      const input = keyInput()!;
      expect(input.type).toBe("password");
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.placeholder).toBe("sk-...");
      expect(container.querySelector('label[for="vm-openai-api-key"]')!.textContent).toBe("OpenAI API key");
      expect(button("Save")!.disabled).toBe(true);
    });

    it("saves a trimmed key, then clears the field and says it is saved", async () => {
      await mount(snapshot({ connection: "openai-api-key" }));
      await type("  sk-typed-key  ");
      expect(button("Save")!.disabled).toBe(false);
      await click(button("Save")!);
      expect(callsTo("apiKey.set").map((call) => call.input)).toEqual([{ apiKey: "sk-typed-key" }]);
      await answer("apiKey.set", 0, { hasOpenaiApiKey: true });
      expect(keyInput()!.value).toBe("");
      expect(text()).toContain("Saved on host");
      expect(button("Remove")).toBeDefined();
      expect(status().textContent).toContain("OpenAI API key configured");
      // The key was sent once and is nowhere on the page.
      expect(container.innerHTML).not.toContain("sk-typed-key");
    });

    it("saves on Enter, too", async () => {
      await mount(snapshot({ connection: "openai-api-key" }));
      await type("sk-entered");
      await act(async () => {
        container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(callsTo("apiKey.set").map((call) => call.input)).toEqual([{ apiKey: "sk-entered" }]);
    });

    it("keeps what was typed, with the reason, when the save fails", async () => {
      await mount(snapshot({ connection: "openai-api-key" }));
      await type("sk-typed-key");
      await click(button("Save")!);
      await fail("apiKey.set", 0, "Could not write the key file.");
      expect(errors()).toEqual(["Could not write the key file."]);
      expect(keyInput()!.value).toBe("sk-typed-key");
      expect(text()).not.toContain("Saved on host");
    });

    it("removes a saved key", async () => {
      await mount(snapshot({ connection: "openai-api-key", hasOpenaiApiKey: true }));
      expect(text()).toContain("Saved on host");
      await click(button("Remove")!);
      expect(callsTo("apiKey.set").map((call) => call.input)).toEqual([{ apiKey: null }]);
      await answer("apiKey.set", 0, { hasOpenaiApiKey: false });
      expect(text()).not.toContain("Saved on host");
      expect(button("Remove")).toBeUndefined();
      expect(status().textContent).toContain("Not configured");
    });

    it("points at bb's own field on a host that keeps the key there", async () => {
      await mount(snapshot({ connection: "openai-api-key", hasOpenaiApiKey: true, secretStorageMode: "legacy-settings" }));
      expect(labels()).toEqual(["Connection mode", "OpenAI API key"]);
      expect(text()).toContain("Set or clear the key in Configuration above.");
      expect(text()).toContain("Saved on host");
      expect(keyInput()).toBeNull();
      expect(button("Save")).toBeUndefined();
      expect(button("Remove")).toBeUndefined();
    });

    it("offers no Remove for an unused key on such a host", async () => {
      await mount(snapshot({ connection: "plugin", hasOpenaiApiKey: true, secretStorageMode: "legacy-settings" }));
      expect(text()).toContain("Unused in plugin-only mode.");
      expect(button("Remove")).toBeUndefined();
    });
  });

  describe("a change of state", () => {
    it("moves between the layouts as the mode changes", async () => {
      await mount(snapshot({ detectedPlugins: PROXY }));
      await choose("vm-connection", "openai-api-key");
      expect(keyInput()).not.toBeNull();
      expect(disclosure("Browse connection plugins")).toBeUndefined();
      await answer("settings.set", 0, snapshot({ connection: "openai-api-key", detectedPlugins: PROXY }));
      await choose("vm-connection", "plugin");
      expect(keyInput()).toBeNull();
      expect(disclosure("Browse connection plugins")).toBeDefined();
    });

    it("follows a plugin installed while the page is open", async () => {
      await mount(snapshot());
      expect(status().textContent).toContain("Not configured");
      await signal("voice-mode:settings");
      await answer("settings.get", 1, snapshot({ detectedPlugins: PROXY }));
      expect(status().textContent).toContain("Plugin detected: proxy-ai");
      expect(pluginList()).toBeNull();
      expect(keyInput()).toBeNull();
    });
  });

  describe("the plugin list", () => {
    const open = async () => {
      await mount(snapshot());
      await click(disclosure("Browse connection plugins")!);
      return Array.from(container.querySelectorAll<HTMLElement>(".vm-settings-plugin"));
    };

    it("gives each plugin a name, a summary, its commands, a docs link and any caveat", async () => {
      const items = await open();
      expect(items).toHaveLength(PLUGINS.length);
      PLUGINS.forEach((plugin, index) => {
        const item = items[index]!;
        expect(item.querySelector(".vm-settings-label")!.textContent).toBe(plugin.name);
        expect(item.querySelector(".vm-settings-plugin__note")?.textContent).toBe(plugin.note);
        expect(item.textContent).toContain(plugin.summary);
        expect(Array.from(item.querySelectorAll("code")).map((el) => el.textContent)).toEqual([...plugin.commands]);
        const link = item.querySelector<HTMLAnchorElement>("a")!;
        expect(link.href).toBe(plugin.docsUrl);
        expect(link.target).toBe("_blank");
        expect(link.rel).toBe("noopener noreferrer");
        if (plugin.caveat) expect(item.textContent).toContain(plugin.caveat);
        if (plugin.commandsNote) expect(item.textContent).toContain(plugin.commandsNote);
      });
      expect(text()).not.toContain(MULTIPLE_PLUGINS_NOTE);
    });

    it("copies a command and says so for a moment", async () => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      vi.useFakeTimers();
      const items = await open();
      const copy = items[0]!.querySelector<HTMLButtonElement>(".vm-settings-command button")!;
      expect(copy.textContent).toBe("Copy");
      expect(copy.getAttribute("aria-label")).toBe(`Copy command: ${PLUGINS[0]!.commands[0]}`);
      await click(copy);
      expect(writeText).toHaveBeenCalledWith(PLUGINS[0]!.commands[0]);
      expect(copy.textContent).toBe("Copied");
      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(copy.textContent).toBe("Copy");
    });

    it.each([
      ["has no clipboard", {}],
      ["refuses the write", { clipboard: { writeText: async () => Promise.reject(new Error("denied")) } }],
    ])("claims nothing when the browser %s", async (_name, navigator) => {
      vi.stubGlobal("navigator", navigator);
      const items = await open();
      const copy = items[0]!.querySelector<HTMLButtonElement>(".vm-settings-command button")!;
      await click(copy);
      expect(copy.textContent).toBe("Copy");
    });
  });
});

describe("Gemini and pinned connections", () => {
  it("saves a Gemini key only to its own password RPC", async () => {
    await act(async () => root.render(<VoiceConnectionSettings />));
    await answer("settings.get", 0, snapshot({ connection: "gemini-api-key", family: "gemini" }));
    expect(keyInput()).toBeNull();
    const input = container.querySelector<HTMLInputElement>("#vm-gemini-api-key")!;
    expect(input.type).toBe("password");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test-value");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Save")!);
    expect(callsTo("geminiApiKey.set")[0]?.input).toEqual({ apiKey: "test-value" });
    expect(callsTo("apiKey.set")).toHaveLength(0);
    await answer("geminiApiKey.set", 0, { hasGeminiApiKey: true });
    expect(input.value).toBe("");
    expect(text()).toContain("Gemini API key configured");
    await click(button("Remove")!);
    expect(callsTo("geminiApiKey.set")[1]?.input).toEqual({ apiKey: null });
  });

  it("shows only a Gemini voice on a known Gemini connector", async () => {
    await act(async () => root.render(<VoiceBehaviorSettings />));
    await answer("settings.get", 0, snapshot({ connection: "plugin:proxy-ai", family: "gemini", detectedPlugins: PROXY }));
    expect(select("vm-voice")).toBeNull();
    expect(select("vm-gemini-voice").value).toBe("Kore");
    await choose("vm-gemini-voice", "Aoede");
    expect(callsTo("settings.set")[0]?.input).toEqual({ geminiVoice: "Aoede" });
  });

  it("keeps an unavailable selection visible and shows server failure guidance instead of a green badge", async () => {
    await act(async () => root.render(<VoiceConnectionSettings />));
    const nextStep = "Enable other in bb settings.";
    await answer("settings.get", 0, snapshot({ connection: "plugin:other", detectedPlugins: PROXY, nextStep }));
    expect(select("vm-connection").value).toBe("plugin:other");
    expect(text()).toContain(nextStep);
    await choose("vm-connection", "plugin:proxy-ai");
    expect(callsTo("settings.set")[0]?.input).toEqual({ connection: "plugin:proxy-ai" });
    await answer("settings.set", 0, snapshot({ connection: "plugin:proxy-ai", detectedPlugins: PROXY, nextStep: "Choose another connection." }));
    expect(container.querySelector('[role="status"]')!.textContent).toContain("Choose another connection.");
    expect(text()).not.toContain("Plugin detected");
  });
});
