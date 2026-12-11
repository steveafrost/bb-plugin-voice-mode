// @vitest-environment jsdom
// The away-from-thread pill's slot in bb's sidebar, against the sidebar markup
// bb 0.52 renders in each mode: open, Rail-collapsed and List-collapsed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isUsableSidebarBody, mountSidebarSlot, placeSidebarSlot } from "../sidebar-slot";

const BODY = '[data-testid="app-sidebar-body"]';
const SLOT = "[data-voice-mode-sidebar-slot]";

/** jsdom lays nothing out: give elements the box bb's CSS would. */
const boxes = new WeakMap<Element, { left: number; width: number }>();
const setBox = (el: Element, left: number, width: number) => boxes.set(el, { left, width });

let frames: FrameRequestCallback[];
/** Run the frame the slot asked for, after letting its observers report. */
async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (const run of frames.splice(0)) run(0);
}

/**
 * Settle until nothing is waiting. Placing the slot is itself a mutation of the
 * body, which asks for one more frame; a test of what a later change triggers
 * has to start from quiet, or that leftover frame does the work.
 */
async function drain() {
  do await settle();
  while (frames.length);
  await settle();
  expect(frames).toHaveLength(0);
}

let resizeTargets: Element[];

beforeEach(() => {
  frames = [];
  resizeTargets = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(el: Element) {
        resizeTargets.push(el);
      }
      disconnect() {
        resizeTargets = [];
      }
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { left, width } = boxes.get(this) ?? { left: 0, width: 0 };
    return { left, width, right: left + width, top: 0, bottom: 600, height: 600, x: left, y: 0, toJSON: () => ({}) };
  });
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Rail mode: an icon rail beside a panel; the panel's body holds the thread
 * list, and the footer sits outside the body. Collapsing makes the wrapper
 * inert and invisible; the body keeps its full width.
 */
function railSidebar() {
  document.body.innerHTML = `
    <div data-testid="sidebar" data-state="expanded">
      <div data-testid="rail"></div>
      <div data-testid="panel">
        <div data-testid="app-sidebar-body"><nav>threads</nav></div>
        <div data-sidebar="footer">Settings</div>
      </div>
    </div>
    <main></main>`;
  const wrapper = document.querySelector<HTMLElement>('[data-testid="panel"]')!;
  const body = document.querySelector<HTMLElement>(BODY)!;
  setBox(body, 48, 260);
  return {
    wrapper,
    body,
    collapse() {
      wrapper.setAttribute("inert", "");
      wrapper.style.visibility = "hidden";
    },
    expand() {
      wrapper.removeAttribute("inert");
      wrapper.style.visibility = "";
    },
  };
}

/**
 * List mode: the footer is a direct child of the body. Collapsing hides the
 * sidebar and slides it off the left edge, again at full width.
 */
function listSidebar() {
  document.body.innerHTML = `
    <div data-testid="sidebar" data-state="expanded" data-collapsible="">
      <div data-testid="app-sidebar-body">
        <nav>threads</nav>
        <div data-sidebar="footer">Settings · Mobile · Report bug</div>
      </div>
    </div>
    <main></main>`;
  const wrapper = document.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
  const body = document.querySelector<HTMLElement>(BODY)!;
  setBox(body, 0, 280);
  return {
    wrapper,
    body,
    footer: body.querySelector<HTMLElement>('[data-sidebar="footer"]')!,
    collapse() {
      wrapper.setAttribute("data-state", "collapsed");
      wrapper.setAttribute("data-collapsible", "offcanvas");
      wrapper.style.visibility = "hidden";
      setBox(body, -280, 280);
    },
    expand() {
      wrapper.setAttribute("data-state", "expanded");
      wrapper.setAttribute("data-collapsible", "");
      wrapper.style.visibility = "";
      setBox(body, 0, 280);
    },
  };
}

describe("isUsableSidebarBody", () => {
  it("accepts an open sidebar in either mode", () => {
    expect(isUsableSidebarBody(railSidebar().body)).toBe(true);
    expect(isUsableSidebarBody(listSidebar().body)).toBe(true);
  });

  it("rejects a Rail-collapsed sidebar, which is inert and invisible at full width", () => {
    const sidebar = railSidebar();
    sidebar.collapse();
    expect(sidebar.body.getBoundingClientRect().width).toBeGreaterThan(80);
    expect(isUsableSidebarBody(sidebar.body)).toBe(false);
  });

  it("rejects a List-collapsed sidebar, which is off screen at full width", () => {
    const sidebar = listSidebar();
    sidebar.collapse();
    expect(sidebar.body.getBoundingClientRect().width).toBeGreaterThan(80);
    expect(isUsableSidebarBody(sidebar.body)).toBe(false);
  });

  it.each([
    ["an inert ancestor", (wrapper: HTMLElement) => wrapper.setAttribute("inert", "")],
    ["a collapsed ancestor", (wrapper: HTMLElement) => wrapper.setAttribute("data-state", "collapsed")],
    ["a hidden ancestor", (wrapper: HTMLElement) => (wrapper.hidden = true)],
    ["an invisible ancestor", (wrapper: HTMLElement) => (wrapper.style.visibility = "hidden")],
  ])("rejects a body under %s on its own", (_what, apply) => {
    const { wrapper, body } = railSidebar();
    apply(wrapper);
    expect(isUsableSidebarBody(body)).toBe(false);
  });

  it("rejects a body that is hidden, off the left edge, or as narrow as the icon rail", () => {
    const { body } = railSidebar();
    setBox(body, -260, 260);
    expect(isUsableSidebarBody(body)).toBe(false);
    setBox(body, 0, 48);
    expect(isUsableSidebarBody(body)).toBe(false);
    setBox(body, 48, 260);
    body.hidden = true;
    expect(isUsableSidebarBody(body)).toBe(false);
  });
});

describe("placeSidebarSlot", () => {
  const slot = () => document.createElement("div");

  it("goes last in the body when the footer lives outside it (Rail mode)", () => {
    const { body } = railSidebar();
    const el = slot();
    placeSidebarSlot(body, el);
    expect(body.lastElementChild).toBe(el);
  });

  it("goes just above the footer when the footer is in the body (List mode)", () => {
    const { body, footer } = listSidebar();
    const el = slot();
    placeSidebarSlot(body, el);
    expect(el.nextElementSibling).toBe(footer);
    expect(body.lastElementChild).toBe(footer);
    expect(el.previousElementSibling?.tagName).toBe("NAV");
  });

  it("ignores a footer that is not a direct child of the body", () => {
    const { body } = railSidebar();
    body.querySelector("nav")!.innerHTML = '<div data-sidebar="footer">nested</div>';
    const el = slot();
    placeSidebarSlot(body, el);
    expect(body.lastElementChild).toBe(el);
  });

  it("moves back when bb adds a child after it, and leaves the DOM alone when already placed", () => {
    const { body, footer } = listSidebar();
    const el = slot();
    placeSidebarSlot(body, el);
    body.insertBefore(document.createElement("section"), footer);
    placeSidebarSlot(body, el);
    expect(el.nextElementSibling).toBe(footer);

    const insert = vi.spyOn(body, "insertBefore");
    const append = vi.spyOn(body, "appendChild");
    placeSidebarSlot(body, el);
    expect(insert).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe("mountSidebarSlot", () => {
  it("places the slot at once and removes it on unmount", () => {
    const { body } = railSidebar();
    const onSlot = vi.fn();
    const unmount = mountSidebarSlot(onSlot);
    const slot = body.querySelector(SLOT);
    expect(slot).not.toBeNull();
    expect(onSlot).toHaveBeenLastCalledWith(slot);
    unmount();
    expect(document.querySelector(SLOT)).toBeNull();
    expect(onSlot).toHaveBeenLastCalledWith(null);
  });

  it.each([
    ["Rail", railSidebar],
    ["List", listSidebar],
  ])("gives the slot up when the %s sidebar collapses, and takes it back when it opens", async (_mode, build) => {
    const sidebar = build();
    const onSlot = vi.fn();
    const unmount = mountSidebarSlot(onSlot);
    expect(onSlot).toHaveBeenCalledTimes(1);
    await drain();

    // bb re-marks a wrapper; nothing on the body itself changes, so only a
    // watch on the body's ancestors can see this.
    sidebar.collapse();
    await settle();
    expect(document.querySelector(SLOT)).toBeNull();
    expect(onSlot).toHaveBeenLastCalledWith(null);

    sidebar.expand();
    await settle();
    const slot = sidebar.body.querySelector(SLOT);
    expect(slot).not.toBeNull();
    expect(onSlot).toHaveBeenLastCalledWith(slot);
    unmount();
  });

  it("reports no slot when it mounts with the sidebar already collapsed, then finds it once it opens", async () => {
    const sidebar = railSidebar();
    sidebar.collapse();
    const onSlot = vi.fn();
    const unmount = mountSidebarSlot(onSlot);
    expect(onSlot).not.toHaveBeenCalled();
    expect(document.querySelector(SLOT)).toBeNull();

    sidebar.expand();
    await settle();
    expect(sidebar.body.querySelector(SLOT)).not.toBeNull();
    expect(onSlot).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("watches a collapsed sidebar's box, so a slide back in is seen after its markers have flipped", async () => {
    const sidebar = listSidebar();
    sidebar.collapse();
    const unmount = mountSidebarSlot(vi.fn());
    expect(resizeTargets).toContain(sidebar.body);

    // Mid-transition: markers say open, the panel is still off the left edge.
    sidebar.expand();
    setBox(sidebar.body, -280, 280);
    await settle();
    expect(document.querySelector(SLOT)).toBeNull();

    setBox(sidebar.body, 0, 280);
    sidebar.wrapper.dispatchEvent(new Event("transitionend", { bubbles: true }));
    await settle();
    expect(sidebar.body.querySelector(SLOT)).not.toBeNull();
    unmount();
  });

  it("keeps the slot above the footer when bb re-renders the sidebar's children", async () => {
    const { body, footer } = listSidebar();
    const unmount = mountSidebarSlot(vi.fn());
    const slot = body.querySelector(SLOT)!;
    expect(slot.nextElementSibling).toBe(footer);
    await drain();

    body.insertBefore(document.createElement("section"), footer);
    await settle();
    expect(slot.nextElementSibling).toBe(footer);
    expect(body.lastElementChild).toBe(footer);
    unmount();
  });

  it("gives the slot up when the sidebar leaves the DOM", async () => {
    const { wrapper } = listSidebar();
    const onSlot = vi.fn();
    const unmount = mountSidebarSlot(onSlot);
    await drain();
    wrapper.remove();
    await settle();
    expect(onSlot).toHaveBeenLastCalledWith(null);
    unmount();
  });

  it("stops watching on unmount", async () => {
    const sidebar = railSidebar();
    const onSlot = vi.fn();
    mountSidebarSlot(onSlot)();
    onSlot.mockClear();
    sidebar.collapse();
    sidebar.expand();
    window.dispatchEvent(new Event("resize"));
    await settle();
    expect(onSlot).not.toHaveBeenCalled();
    expect(document.querySelector(SLOT)).toBeNull();
  });
});
