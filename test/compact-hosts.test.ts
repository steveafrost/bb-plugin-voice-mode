import { describe, expect, it } from "vitest";
import { composerCanStart, compactThreadComposers, planCompactHosts, type CompactComposer } from "../compact-hosts";

const thread = (key: string, over: Partial<CompactComposer> = {}): CompactComposer => ({
  key,
  scope: { kind: "thread", threadId: `thr_${key}` },
  layout: "compact",
  isEmpty: true,
  isRunning: false,
  ...over,
});

describe("planCompactHosts", () => {
  it("pairs the one compact thread composer with the one compact form", () => {
    expect(planCompactHosts([thread("a")], 1)).toEqual([
      { key: "a", threadId: "thr_a", canStart: true, compactIndex: 0, compactCount: 1 },
    ]);
  });

  it("renders nothing for two compact thread composers: list order is not DOM order", () => {
    expect(planCompactHosts([thread("a"), thread("b")], 2)).toBeNull();
    expect(planCompactHosts([thread("b"), thread("a")], 2)).toBeNull();
  });

  it("renders nothing when no composer is compact", () => {
    expect(planCompactHosts([thread("a", { layout: "expanded" })], 0)).toBeNull();
  });

  it("renders nothing when there are no composers at all", () => {
    expect(planCompactHosts([], 0)).toBeNull();
  });

  it("renders nothing when a compact form has no composer behind it", () => {
    // The mismatch case: a form we would pair with by position belongs to a
    // composer this overlay does not host, so every position is suspect.
    expect(planCompactHosts([thread("a")], 2)).toBeNull();
  });

  it("renders nothing when a composer has no compact form yet", () => {
    // Mid-render: the composer exists before bb's form does.
    expect(planCompactHosts([thread("a"), thread("b")], 1)).toBeNull();
  });

  it("ignores new-thread and other non-thread composers", () => {
    expect(planCompactHosts([thread("a", { scope: { kind: "new-thread" } })], 0)).toBeNull();
    const hosts = planCompactHosts(
      [thread("a"), thread("nt", { scope: { kind: "new-thread" } })],
      1,
    );
    expect(hosts?.map((host) => host.key)).toEqual(["a"]);
    expect(hosts?.[0]?.compactCount).toBe(1);
  });

  it("skips expanded composers without shifting the remaining indices", () => {
    const hosts = planCompactHosts([thread("a", { layout: "expanded" }), thread("b")], 1);
    expect(hosts).toEqual([
      { key: "b", threadId: "thr_b", canStart: true, compactIndex: 0, compactCount: 1 },
    ]);
  });

  it("drops a thread composer with no thread id", () => {
    expect(planCompactHosts([thread("a", { scope: { kind: "thread" } })], 0)).toBeNull();
  });

  it("canStart needs an empty composer that is not running", () => {
    const canStart = (over: Partial<CompactComposer>) => planCompactHosts([thread("a", over)], 1)?.[0]?.canStart;
    expect(canStart({})).toBe(true);
    expect(canStart({ isEmpty: false })).toBe(false);
    expect(canStart({ isRunning: true })).toBe(false);
  });

  it("canStart waits while bb is sending the message or uploading a file, when the draft is already empty", () => {
    const canStart = (over: Partial<CompactComposer>) => planCompactHosts([thread("a", over)], 1)?.[0]?.canStart;
    expect(canStart({ isSubmitting: true })).toBe(false);
    expect(canStart({ isAttaching: true })).toBe(false);
    expect(canStart({ isSubmitting: false, isAttaching: false })).toBe(true);
  });
});

describe("composerCanStart", () => {
  const idle = { isEmpty: true, isRunning: false };

  it("treats a composer from a bb that predates isSubmitting and isAttaching as not busy", () => {
    expect(composerCanStart(idle)).toBe(true);
    expect(composerCanStart({ ...idle, isSubmitting: undefined, isAttaching: undefined })).toBe(true);
  });

  it.each([
    ["has text", { isEmpty: false }],
    ["is running", { isRunning: true }],
    ["is sending", { isSubmitting: true }],
    ["is uploading", { isAttaching: true }],
  ])("is false while the composer %s", (_what, over) => {
    expect(composerCanStart({ ...idle, ...over })).toBe(false);
  });
});

describe("compactThreadComposers", () => {
  it("keeps only compact thread composers that carry a thread id", () => {
    const kept = compactThreadComposers([
      thread("a"),
      thread("b", { layout: "expanded" }),
      thread("c", { scope: { kind: "new-thread" } }),
      thread("d", { scope: { kind: "thread" } }),
    ]);
    expect(kept.map((composer) => composer.key)).toEqual(["a"]);
  });
});
