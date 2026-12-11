// @vitest-environment jsdom
// The compact composer hosts, against the order bb 0.52 changes things in: a
// thread's new composer registers in a layout effect, the old one unregisters
// in a later passive effect, and the form mounts on its own schedule.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompactComposer } from "../compact-hosts";
import { UNHOSTED_WARN_AFTER_MS, useCompactHosts } from "../use-compact-hosts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const composer = (key: string, threadId: string, over: Partial<CompactComposer> = {}): CompactComposer => ({
  key,
  scope: { kind: "thread", threadId },
  layout: "compact",
  isEmpty: true,
  isRunning: false,
  ...over,
});

function compactForm() {
  const form = document.createElement("form");
  form.setAttribute("data-promptbox", "");
  form.setAttribute("data-promptbox-compact", "");
  return form;
}

let root: Root;
let container: HTMLElement;
/** What each render returned, and whether it logged while rendering. */
let renders: Array<{ threads: string[] | null; warnedInRender: boolean }>;
let warn: ReturnType<typeof vi.spyOn>;

function Probe({ composers }: { composers: readonly CompactComposer[] }): ReactNode {
  const before = warn.mock.calls.length;
  const hosts = useCompactHosts(composers);
  renders.push({
    threads: hosts ? hosts.map((host) => host.threadId) : null,
    warnedInRender: warn.mock.calls.length !== before,
  });
  return hosts ? hosts.map((host) => <span key={host.threadId} data-host={host.threadId} />) : null;
}
const render = (composers: readonly CompactComposer[]) => act(() => root.render(<Probe composers={composers} />));
const hosted = () => Array.from(container.querySelectorAll("[data-host]")).map((el) => el.getAttribute("data-host"));
/** Let the MutationObserver report, inside act so the re-render is flushed. */
const mutations = () => act(() => vi.advanceTimersByTimeAsync(0));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  renders = [];
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useCompactHosts", () => {
  it("hosts the one compact composer once its form is on screen", async () => {
    document.body.append(compactForm());
    render([composer("c1", "thr_a")]);
    expect(hosted()).toEqual(["thr_a"]);
  });

  it("re-renders when the form mounts after the composer registered, with no change to bb's list", async () => {
    const composers = [composer("c1", "thr_a")];
    render(composers);
    expect(hosted()).toEqual([]);
    const count = renders.length;

    document.body.append(compactForm());
    await mutations();
    expect(renders.length).toBeGreaterThan(count);
    expect(hosted()).toEqual(["thr_a"]);
  });

  it("re-renders when the form stops being compact (a resize) or leaves, with no change to bb's list", async () => {
    const form = compactForm();
    document.body.append(form);
    render([composer("c1", "thr_a")]);
    expect(hosted()).toEqual(["thr_a"]);

    form.removeAttribute("data-promptbox-compact");
    await mutations();
    expect(hosted()).toEqual([]);

    form.setAttribute("data-promptbox-compact", "");
    await mutations();
    expect(hosted()).toEqual(["thr_a"]);

    form.remove();
    await mutations();
    expect(hosted()).toEqual([]);
  });

  it("stands down, silently, for the moment a thread switch shows two composers and one form", async () => {
    document.body.append(compactForm());
    const old = composer("c1", "thr_a");
    const next = composer("c2", "thr_b");
    render([old]);
    expect(hosted()).toEqual(["thr_a"]);

    // bb's layout effect has registered the new thread's composer; the old
    // one unregisters in a passive effect, a moment later.
    render([old, next]);
    expect(hosted()).toEqual([]);
    await wait(50);
    render([next]);
    expect(hosted()).toEqual(["thr_b"]);

    await wait(UNHOSTED_WARN_AFTER_MS * 2);
    expect(warn).not.toHaveBeenCalled();
    // Never the outgoing thread's button on the incoming thread's form.
    expect(renders.map((entry) => entry.threads)).not.toContainEqual(["thr_a", "thr_b"]);
    expect(renders.at(-1)!.threads).toEqual(["thr_b"]);
  });

  it("never logs while rendering", async () => {
    render([composer("c1", "thr_a"), composer("c2", "thr_b")]);
    await wait(UNHOSTED_WARN_AFTER_MS);
    render([composer("c1", "thr_a"), composer("c2", "thr_b")]);
    expect(warn).toHaveBeenCalled();
    expect(renders.some((entry) => entry.warnedInRender)).toBe(false);
  });

  it("never guesses when two real compact composers share the screen, and says so once it lasts", async () => {
    document.body.append(compactForm(), compactForm());
    render([composer("c1", "thr_a"), composer("c2", "thr_b")]);
    expect(hosted()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    await wait(UNHOSTED_WARN_AFTER_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/standing down: 2 compact thread composer\(s\) vs 2 compact form\(s\)/);
  });

  it("says a compact composer has no form to host in, once that lasts (a swapped composer)", async () => {
    render([composer("c9", "thr_z")]);
    await wait(UNHOSTED_WARN_AFTER_MS - 1);
    expect(warn).not.toHaveBeenCalled();
    await wait(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/can't place its button: 1 compact thread composer\(s\) but no form/);
  });

  it("does not warn about a form that arrived just before the timer, even if the render is still to come", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(() => {});
    try {
      render([composer("c8", "thr_y")]);
      await wait(UNHOSTED_WARN_AFTER_MS - 1);
      // The store never reports this one (observer muted): only the timer's own read can see it.
      document.body.append(compactForm());
      await wait(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      observe.mockRestore();
    }
  });

  it("watches the DOM only while a compact thread composer exists", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    render([composer("c1", "thr_a", { layout: "expanded" }), composer("c2", "", { scope: { kind: "new-thread" } })]);
    expect(observe).not.toHaveBeenCalled();

    render([composer("c1", "thr_a")]);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    render([]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("holds the waveform back while the composer is sending or uploading", () => {
    document.body.append(compactForm());
    let last: boolean | undefined;
    function CanStart({ composers }: { composers: readonly CompactComposer[] }) {
      last = useCompactHosts(composers)?.[0]?.canStart;
      return null;
    }
    const check = (over: Partial<CompactComposer>) => {
      act(() => root.render(<CanStart composers={[composer("c1", "thr_a", over)]} />));
      return last;
    };
    expect(check({})).toBe(true);
    expect(check({ isSubmitting: true })).toBe(false);
    expect(check({ isAttaching: true })).toBe(false);
    expect(check({ isSubmitting: false, isAttaching: false })).toBe(true);
    expect(check({ isEmpty: false })).toBe(false);
    expect(check({ isRunning: true })).toBe(false);
  });
});
