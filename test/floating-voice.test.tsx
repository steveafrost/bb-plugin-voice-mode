// @vitest-environment jsdom
// The pill shown while a voice chat's thread is off screen takes its style
// from the plugin's own settings: read over rpc, kept current by the settings
// channel, and never drawn in one style only to flip to the other.
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Deferred = { resolve(value: unknown): void; reject(error: unknown): void };

const host = vi.hoisted(() => ({
  channels: new Map<string, () => void>(),
  call: null as unknown as (method: string, input: unknown) => Promise<unknown>,
  rpc: { call: (method: string, input: unknown) => host.call(method, input) },
  overlays: new Map<string, unknown>(),
  sections: [] as Array<{ id: string; title: string; description?: string }>,
  session: null as unknown,
  listeners: new Set<() => void>(),
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: (app: unknown) => void) => {
    // Every other registration (composer, commands, content scripts) is accepted and ignored.
    const ignore: unknown = new Proxy(() => {}, { get: () => ignore });
    setup(
      new Proxy(
        {
          slots: new Proxy(
            {
              settingsSection: (section: { id: string; title: string; description?: string }) =>
                host.sections.push(section),
              experimental_appOverlay: (overlay: { id: string; component: unknown }) =>
                host.overlays.set(overlay.id, overlay.component),
            } as Record<string, unknown>,
            { get: (slots, key: string) => slots[key] ?? ignore },
          ),
        } as Record<string, unknown>,
        { get: (app, key: string) => app[key] ?? ignore },
      ),
    );
    return {};
  },
  ThreadTitle: ({ threadId }: { threadId: string }) => `Thread ${threadId}`,
  useBbNavigate: () => ({ toThread: () => {} }),
  useComposer: () => null,
  useComposers: () => [],
  useRpc: () => host.rpc,
  useRealtime: (channel: string, handler: () => void) => {
    host.channels.set(channel, handler);
  },
}));

vi.mock("../session", () => ({
  isLive: (phase: string) => phase === "connecting" || phase === "listening" || phase === "speaking",
  sessionFor: () => host.session,
  stopAllSessions: async () => {},
  subscribeAll: (listener: () => void) => {
    host.listeners.add(listener);
    return () => void host.listeners.delete(listener);
  },
  undockedSession: () => host.session,
  confirmationSession: () => host.session,
}));

vi.mock("../level-wave", () => ({ LevelWave: () => null }));
// No sidebar to sit in: the pill floats.
vi.mock("../sidebar-slot", () => ({ mountSidebarSlot: () => () => {} }));

const STATE = { phase: "listening", muted: false, caption: "", agentStatus: null };
const SESSION = {
  threadId: "thr_1",
  state: STATE,
  getState: () => STATE,
  subscribe: () => () => {},
  setMuted: () => {},
  stop: async () => {},
  dismissError: () => {},
};

let calls: Array<{ method: string; input: unknown } & Deferred>;
let root: Root;
let container: HTMLElement;
let FloatingVoice: ComponentType;

const pill = () => container.querySelector<HTMLElement>("[data-voice-mode-floating]");
const answer = (n: number, widgetStyle: string) => act(async () => calls[n]!.resolve({ widgetStyle }));
const fail = (n: number) => act(async () => calls[n]!.reject(new Error("bb server is restarting.")));
const signal = () => act(async () => host.channels.get("voice-mode:settings")!());
const setSession = (session: unknown) =>
  act(async () => {
    host.session = session;
    for (const listener of host.listeners) listener();
  });

beforeEach(async () => {
  calls = [];
  host.channels.clear();
  host.session = null;
  host.call = (method, input) =>
    new Promise((resolve, reject) => {
      calls.push({ method, input, resolve, reject });
    });
  if (!FloatingVoice) {
    await import("../app");
    FloatingVoice = host.overlays.get("voice-mode-floating") as ComponentType;
  }
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<FloatingVoice />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("confirmation overlay", () => {
  it.each([
    ["send_to_agent", "Send to agent", "Complete request"],
    ["stop_agent", "Stop agent", "Spoken words"],
    ["get_agent_status", "Check agent status", "Spoken words"],
  ])("shows the exact %s action and sends only the current revision", async (name, action, detail) => {
    const Overlay = host.overlays.get("voice-mode-confirmation") as ComponentType;
    await act(async () => root.render(<Overlay />));
    const decide = vi.fn();
    const show = (id: string) => {
      const state = { ...STATE, confirmation: { id, name, heard: "Spoken words", message: "Complete request" } };
      return setSession({ ...SESSION, state, getState: () => state, decide });
    };
    await show("one");
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain(action);
    expect(status?.textContent).toContain(detail);
    const buttons = () => Array.from(container.querySelectorAll("button"));
    expect(buttons().map((b) => b.textContent)).toEqual(["Cancel", "Confirm"]);
    buttons()[0]!.click();
    await show("two");
    buttons()[1]!.click();
    expect(decide.mock.calls).toEqual([["CANCEL", "one"], ["CONFIRM", "two"]]);
    await setSession(null);
    expect(buttons()).toEqual([]);
  });
});

describe("the settings page", () => {
  it("is three sections, in order, with no separate connection plugins section", () => {
    expect(host.sections.map(({ id, title }) => ({ id, title }))).toEqual([
      {
        id: "voice-connection",
        title: "Connection",
      },
      {
        id: "voice-behavior",
        title: "Voice & behavior",
      },
      { id: "voice-models", title: "Models" },
    ]);
  });
});

describe("the floating pill's style", () => {
  it("reads the widget style once, when bb starts, long before a pill shows", () => {
    expect(calls.map(({ method, input }) => ({ method, input }))).toEqual([{ method: "settings.get", input: null }]);
    expect(pill()).toBeNull();
  });

  it.each(["compact", "detailed"])("draws a %s pill straight away once the style is known", async (style) => {
    await answer(0, style);
    await setSession(SESSION);
    expect(pill()!.dataset.style).toBe(style);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["listening", "Sent to agent: private request", null, "Sent to agent"],
    ["listening", "Agent: Could not send to the agent.", null, "Send failed. Try again"],
    ["listening", "", "waiting for you", "Answer in bb"],
    ["listening", "", "error", "Agent failed"],
    ["error", "Add an OpenAI or Gemini API key in Voice Mode settings.", null, "Add a key in Voice Mode settings"],
  ])("shows actionable status without exposing the transcript: %s %s %s", async (phase, caption, agentStatus, label) => {
    const notice = caption?.startsWith("Sent") ? "send_to_agent" : caption?.startsWith("Agent:") ? "send_failed" : null;
    const state = { ...STATE, phase, caption, agentStatus, notice };
    await answer(0, "compact");
    await setSession({ ...SESSION, state, getState: () => state });
    expect(pill()?.textContent).toContain(label);
    expect(pill()?.textContent).not.toContain("private request");
  });

  it("draws nothing while the style is still loading, then the right one, never the other first", async () => {
    await setSession(SESSION);
    expect(pill()).toBeNull();
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const style = pill()?.dataset.style;
      if (style) seen.push(style);
    });
    observer.observe(container, { childList: true, subtree: true, attributes: true });
    await answer(0, "compact");
    await Promise.resolve();
    observer.disconnect();
    expect(pill()!.dataset.style).toBe("compact");
    expect(new Set(seen)).toEqual(new Set(["compact"]));
  });

  it("falls back to detailed when the style cannot be read", async () => {
    await setSession(SESSION);
    await fail(0);
    expect(pill()!.dataset.style).toBe("detailed");
  });

  it("follows a change made in Settings while a pill is up", async () => {
    await answer(0, "detailed");
    await setSession(SESSION);
    await signal();
    expect(calls).toHaveLength(2);
    // Still the old style until the new one arrives: no blank frame.
    expect(pill()!.dataset.style).toBe("detailed");
    await answer(1, "compact");
    expect(pill()!.dataset.style).toBe("compact");
  });

  it("keeps the style it has when a later read fails", async () => {
    await answer(0, "compact");
    await setSession(SESSION);
    await signal();
    await fail(1);
    expect(pill()!.dataset.style).toBe("compact");
  });

  it("drops an older read that answers after a newer one", async () => {
    await setSession(SESSION);
    await signal();
    await answer(1, "compact");
    await answer(0, "detailed");
    expect(pill()!.dataset.style).toBe("compact");
  });

  it("goes away with the session", async () => {
    await answer(0, "compact");
    await setSession(SESSION);
    await setSession(null);
    expect(pill()).toBeNull();
  });
});
