// @vitest-environment jsdom
// bb's composer markup, as bb 0.52 renders it, against the selectors Voice
// Mode hides and measures it with (dom.ts and app.css).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPACT_FORM_SELECTOR,
  MIC_BUTTON_SELECTOR,
  afterNextPaint,
  compactFormCount,
  subscribeCompactForms,
} from "../dom";

const css = readFileSync(join(import.meta.dirname, "..", "app.css"), "utf8");
/** The selector list of every rule in app.css that hides something. */
const hiding = css
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("}")
  .map((rule) => rule.split("{"))
  .filter(([, body]) => /display:\s*none/.test(body ?? ""))
  .map(([selectors]) => selectors!.trim());
const hidden = (el: Element) => hiding.some((selectors) => el.matches(selectors));

/** bb's mic in each state its VoiceInputButton renders. */
const MIC_STATES = {
  ready: 'aria-label="Start voice input" aria-description="Right-click or press Shift+F10 for voice preferences"',
  "ready, before bb described the button": 'aria-label="Start voice input"',
  "microphone warning":
    'aria-label="Microphone warning: open voice preferences" aria-description="Right-click or press Shift+F10 for voice preferences"',
  "unsupported browser": 'aria-label="Voice input is not supported in this browser" disabled',
  "insecure origin": 'aria-label="Voice input needs an HTTPS connection to this server" disabled',
} as const;
const states = Object.entries(MIC_STATES);

/** The wide composer: the mic in its own wrapper beside the submit group. */
function wideComposer(mic: string, formAttrs = "") {
  document.body.innerHTML = `
    <form data-promptbox ${formAttrs}>
      <span><button type="button" ${mic}></button></span>
      <span class="voice-mode-host"><button type="button" aria-label="Start new voice chat"></button></span>
      <div data-promptbox-submit-group>
        <div data-promptbox-send-menu><button type="submit" data-promptbox-submit-action aria-label="Send"></button></div>
      </div>
    </form>`;
  const form = document.querySelector("form")!;
  return {
    form,
    mic: form.querySelector("span > button")!.parentElement!,
    group: form.querySelector("[data-promptbox-submit-group]")!,
  };
}

/** A touch device with an empty composer: bb's mic takes the send button's place in the submit group. */
function touchComposer(mic: string, formAttrs = "") {
  document.body.innerHTML = `
    <form data-promptbox data-promptbox-compact ${formAttrs}>
      <div data-promptbox-submit-group>
        <button type="button" data-promptbox-submit-action ${mic}></button>
      </div>
    </form>`;
  return { group: document.querySelector("[data-promptbox-submit-group]")! };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("bb's mic button", () => {
  it("app.css repeats the selector from dom.ts, in both rules that use it", () => {
    expect(css.split(MIC_BUTTON_SELECTOR)).toHaveLength(3);
    expect(css).not.toContain('button[aria-label="Start voice input"]');
  });

  it.each(states)("is found when %s", (_state, mic) => {
    const { form } = wideComposer(mic);
    expect(form.querySelectorAll(MIC_BUTTON_SELECTOR)).toHaveLength(1);
    expect(form.querySelector(MIC_BUTTON_SELECTOR)!.parentElement!.tagName).toBe("SPAN");
  });

  it("never matches Voice Mode's own buttons or bb's send and stop", () => {
    document.body.innerHTML = [
      "Start new voice chat",
      "Mute microphone",
      "Unmute microphone",
      "End voice mode",
      "Dismiss voice mode error",
      "Back to the voice chat's thread",
      "Send",
      "Stop run",
    ]
      .map((label) => `<button aria-label="${label}"></button>`)
      .join("");
    expect(document.querySelectorAll(MIC_BUTTON_SELECTOR)).toHaveLength(0);
  });

  it.each(states)("is hidden while a voice chat is live, when %s", (_state, mic) => {
    const idle = wideComposer(mic);
    expect(hidden(idle.mic)).toBe(false);
    const live = wideComposer(mic, "data-voice-mode-live");
    expect(hidden(live.mic)).toBe(true);
  });

  it.each(states)("keeps its submit group on a touch device while the waveform stands in for send, when %s", (_state, mic) => {
    const { group } = touchComposer(mic, "data-voice-mode-send");
    expect(hidden(group)).toBe(false);
  });

  it("goes with its submit group on a touch device once the voice chat is live", () => {
    const { group } = touchComposer(MIC_STATES["microphone warning"], "data-voice-mode-send data-voice-mode-live");
    expect(hidden(group)).toBe(true);
  });
});

describe("bb's send button", () => {
  it("is hidden while the waveform stands in for it, and only then", () => {
    expect(hidden(wideComposer(MIC_STATES.ready).group)).toBe(false);
    expect(hidden(wideComposer(MIC_STATES.ready, "data-voice-mode-send").group)).toBe(true);
  });

  it("stays while it is busy sending or uploading, so its spinner is not swapped for the waveform", () => {
    const { group } = wideComposer(MIC_STATES.ready, "data-voice-mode-send");
    const send = group.querySelector("[data-promptbox-submit-action]")!;
    send.setAttribute("aria-busy", "true");
    expect(hidden(group)).toBe(false);
    send.setAttribute("aria-busy", "false");
    expect(hidden(group)).toBe(true);
  });
});

describe("the compact form store", () => {
  const compactForm = () => {
    const form = document.createElement("form");
    form.setAttribute("data-promptbox", "");
    form.setAttribute("data-promptbox-compact", "");
    return form;
  };
  /** MutationObserver callbacks run in a microtask. */
  const mutations = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("counts the compact composer forms on screen, live", () => {
    expect(compactFormCount()).toBe(0);
    document.body.append(compactForm(), document.createElement("form"));
    expect(compactFormCount()).toBe(1);
    expect(document.querySelectorAll(COMPACT_FORM_SELECTOR)).toHaveLength(1);
  });

  it("tells its listeners when a compact form mounts, unmounts or changes its markers", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCompactForms(listener);
    try {
      // Nested, the way bb mounts a whole thread pane at once.
      const pane = document.createElement("div");
      const form = pane.appendChild(compactForm());
      document.body.append(pane);
      await mutations();
      expect(listener).toHaveBeenCalledTimes(1);

      // A resize turns the same form wide, and back.
      form.removeAttribute("data-promptbox-compact");
      await mutations();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(compactFormCount()).toBe(0);
      form.setAttribute("data-promptbox-compact", "");
      await mutations();
      expect(listener).toHaveBeenCalledTimes(3);

      pane.remove();
      await mutations();
      expect(listener).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });

  it("stays quiet for mutations that touch no compact form (a streaming chat)", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCompactForms(listener);
    try {
      const message = document.body.appendChild(document.createElement("p"));
      message.textContent = "streaming";
      message.appendChild(document.createElement("span")).setAttribute("data-promptbox", "");
      document.body.appendChild(document.createElement("form"));
      message.remove();
      await mutations();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("shares one observer between listeners and disconnects it with the last one", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    try {
      const first = vi.fn();
      const second = vi.fn();
      const stopFirst = subscribeCompactForms(first);
      const stopSecond = subscribeCompactForms(second);
      expect(observe).toHaveBeenCalledTimes(1);
      stopFirst();
      expect(disconnect).not.toHaveBeenCalled();
      document.body.append(compactForm());
      await mutations();
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
      stopSecond();
      expect(disconnect).toHaveBeenCalledTimes(1);
      document.body.append(compactForm());
      await mutations();
      expect(second).toHaveBeenCalledTimes(1);
    } finally {
      observe.mockRestore();
      disconnect.mockRestore();
    }
  });
});

describe("afterNextPaint", () => {
  let frames: Array<{ id: number; run: FrameRequestCallback }>;
  /** One browser frame: run what was asked for before it began, not what it asks for. */
  const frame = () => {
    for (const { run } of frames.splice(0)) run(0);
  };
  beforeEach(() => {
    frames = [];
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
      frames.push({ id: ++next, run });
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames = frames.filter((entry) => entry.id !== id);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits out the frame it was asked in, which runs before that frame's paint", () => {
    const settled = vi.fn();
    afterNextPaint(settled);
    frame(); // the frame the effect's commit paints in
    expect(settled).not.toHaveBeenCalled();
    frame();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(0);
  });

  it("cancels in either frame", () => {
    const early = vi.fn();
    afterNextPaint(early)();
    expect(frames).toHaveLength(0);

    const late = vi.fn();
    const cancel = afterNextPaint(late);
    frame();
    cancel();
    expect(frames).toHaveLength(0);
    frame();
    expect(early).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
  });
});
