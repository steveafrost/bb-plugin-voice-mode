// @vitest-environment jsdom
// The waveform must not animate when nobody can see it move: muted, reduced
// motion, or a hidden tab.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LevelWave, MIN_H } from "../level-wave";
import type { Phase, VoiceSession } from "../session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let pending: Map<number, FrameRequestCallback>;
let nextId: number;
let now: number;
/** Run one animation frame; returns whether anything was waiting for it. */
function frame() {
  const due = [...pending.values()];
  pending.clear();
  now += 16;
  for (const run of due) run(now);
  return due.length > 0;
}
/** Run frames until the loop stops asking for more, up to `limit`. */
function runUntilIdle(limit = 500) {
  let count = 0;
  while (count < limit && frame()) count++;
  return count;
}

let reducedMotion: boolean;
let hidden: boolean;
let level: number;
let root: Root;
let container: HTMLElement;

const session = { level: () => level } as unknown as VoiceSession;
const render = (phase: Phase, muted: boolean) =>
  act(() => root.render(<LevelWave session={session} phase={phase} muted={muted} />));
const heights = () => Array.from(container.querySelectorAll("rect")).map((rect) => Number(rect.getAttribute("height")));
const setHidden = (value: boolean) => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  pending = new Map();
  nextId = 0;
  now = 0;
  reducedMotion = false;
  hidden = false;
  level = 0.1;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    pending.set(++nextId, run);
    return nextId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reducedMotion && query.includes("reduce") }));
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("LevelWave", () => {
  it("animates with the audio level while listening", () => {
    render("listening", false);
    expect(pending.size).toBe(1);
    for (let i = 0; i < 30; i++) frame();
    expect(pending.size).toBe(1);
    expect(Math.max(...heights())).toBeGreaterThan(MIN_H + 2);
  });

  it("stops asking for frames once the bars settle flat while muted", () => {
    render("listening", false);
    for (let i = 0; i < 30; i++) frame();
    render("listening", true);
    // The bars ease down from where they were, not snap.
    frame();
    expect(Math.max(...heights())).toBeGreaterThan(MIN_H);
    const frames = runUntilIdle();
    expect(frames).toBeLessThan(60);
    expect(pending.size).toBe(0);
    expect(heights()).toEqual(Array(7).fill(MIN_H));
  });

  it("starts again on unmute", () => {
    render("listening", true);
    runUntilIdle();
    expect(pending.size).toBe(0);
    render("listening", false);
    expect(pending.size).toBe(1);
    for (let i = 0; i < 10; i++) frame();
    expect(Math.max(...heights())).toBeGreaterThan(MIN_H);
  });

  it("draws one still shape under reduced motion and never asks for a frame", () => {
    reducedMotion = true;
    render("listening", false);
    expect(pending.size).toBe(0);
    const still = heights();
    expect(still[3]).toBeGreaterThan(still[0]!);
    expect(still[0]).toBeGreaterThan(MIN_H);
    expect(still).toEqual([...still].reverse());

    render("speaking", true);
    expect(pending.size).toBe(0);
    expect(heights()).toEqual(Array(7).fill(MIN_H));
    render("connecting", false);
    expect(pending.size).toBe(0);
    expect(Math.max(...heights())).toBeGreaterThan(MIN_H);
  });

  it("pauses while the tab is hidden and resumes when it is back", () => {
    render("speaking", false);
    frame();
    act(() => setHidden(true));
    expect(pending.size).toBe(0);
    expect(frame()).toBe(false);

    act(() => setHidden(false));
    expect(pending.size).toBe(1);
    frame();
    expect(pending.size).toBe(1);
  });

  it("does not start in a hidden tab, and does not double up on repeated visibility events", () => {
    hidden = true;
    render("listening", false);
    expect(pending.size).toBe(0);
    act(() => setHidden(false));
    act(() => setHidden(false));
    expect(pending.size).toBe(1);
  });

  it("settles again within a frame when a muted, flat wave's tab is shown again", () => {
    render("listening", true);
    runUntilIdle();
    act(() => setHidden(true));
    act(() => setHidden(false));
    expect(runUntilIdle()).toBeLessThanOrEqual(1);
    expect(pending.size).toBe(0);
  });

  it("cancels its frame and its listener on unmount", () => {
    const remove = vi.spyOn(document, "removeEventListener");
    render("listening", false);
    act(() => root.unmount());
    expect(pending.size).toBe(0);
    expect(remove).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    act(() => setHidden(false));
    expect(pending.size).toBe(0);
    root = createRoot(container);
  });
});
