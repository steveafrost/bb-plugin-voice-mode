// A slot of our own at the bottom of bb's sidebar, for the pill shown while a
// voice chat's thread is off screen. bb has no plugin slot there, so this finds
// the sidebar by its markers and keeps a div of ours in it. No React here: the
// hook in app.tsx only mounts it, and the tests drive it against real markup.

/** The flex column inside the sidebar panel (so the icon rail beside it is left alone). */
const BODY_SELECTOR = '[data-testid="app-sidebar-body"]';
/** In bb's List sidebar mode the footer (Settings, Mobile, Report bug) is a child of the body. */
const FOOTER_SELECTOR = ':scope > [data-sidebar="footer"]';
/** A collapsed sidebar stays in the DOM, at full width, under one of these. */
const OFF_SCREEN_SELECTOR = '[data-state="collapsed"], [inert], [hidden]';
/** Narrower than this is the icon rail, or a panel mid-collapse. */
const MIN_WIDTH = 80;

const BODY_ATTRIBUTES = ["data-state", "inert", "style", "hidden", "class"];
/** bb collapses the sidebar by re-marking a wrapper around the body, not the body. */
const ANCESTOR_ATTRIBUTES = ["data-state", "data-collapsible", "inert", "style", "hidden", "class"];
/** Document-wide, so no `class`: that changes on every hover. */
const SEARCH_ATTRIBUTES = ["data-state", "data-collapsible", "inert", "style", "hidden"];

/**
 * Whether a pill placed in this sidebar body would be seen and usable. bb
 * collapses the sidebar without unmounting or narrowing the body: Rail mode
 * makes a wrapper inert and `visibility: hidden`, List mode hides it and slides
 * it off the left edge. A pill placed there is invisible and cannot be clicked,
 * while the session it stands for keeps listening.
 */
export function isUsableSidebarBody(el: HTMLElement): boolean {
  if (el.hidden || el.closest(OFF_SCREEN_SELECTOR)) return false;
  const visibility = getComputedStyle(el).visibility;
  if (visibility === "hidden" || visibility === "collapse") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > MIN_WIDTH && rect.right > 0;
}

/**
 * Put (or keep) the slot at the bottom of the body: just above the footer when
 * the footer lives in the body (List mode), else last. React may add children
 * of its own after ours, so this is called again on every change.
 */
export function placeSidebarSlot(body: HTMLElement, slot: HTMLElement): void {
  const footer = body.querySelector<HTMLElement>(FOOTER_SELECTOR);
  const placed =
    slot.parentElement === body && (footer ? slot.nextElementSibling === footer : body.lastElementChild === slot);
  if (placed) return;
  if (footer) body.insertBefore(slot, footer);
  else body.appendChild(slot);
}

const sameElements = (a: readonly HTMLElement[], b: readonly HTMLElement[]) =>
  a.length === b.length && a.every((el, i) => el === b[i]);

/**
 * Keep a slot in the visible sidebar for as long as this is mounted, and report
 * it: the slot element while there is a sidebar to sit in, null while there is
 * none (collapsed, or the marker is gone), when the caller floats the pill
 * instead. The first placement is synchronous. Returns the unmount.
 */
export function mountSidebarSlot(onSlot: (slot: HTMLElement | null) => void): () => void {
  let frame = 0;
  let current: HTMLElement | null = null;
  let tracked: HTMLElement | null | undefined;
  /** Sidebar bodies that exist but can't be used yet, watched for the moment they can. */
  let waiting: readonly HTMLElement[] = [];
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(place);
  };
  const search = new MutationObserver(schedule);
  const scoped = new MutationObserver(schedule);
  const resize = new ResizeObserver(schedule);
  const track = (body: HTMLElement | null, candidates: readonly HTMLElement[]) => {
    const unusable = body ? [] : candidates;
    if (body === tracked && sameElements(unusable, waiting)) return;
    tracked = body;
    waiting = unusable;
    search.disconnect();
    scoped.disconnect();
    resize.disconnect();
    document.removeEventListener("transitionend", schedule, true);
    if (body) {
      scoped.observe(body, { childList: true, attributes: true, attributeFilter: BODY_ATTRIBUTES });
      // The body, or a panel around it, can be removed outright (a resize
      // observer does not report that everywhere), and bb collapses the sidebar
      // by re-marking a wrapper, which changes nothing on the body itself. So
      // watch each ancestor's children and state (cheap: no subtree).
      for (let up = body.parentElement; up; up = up.parentElement) {
        scoped.observe(up, { childList: true, attributes: true, attributeFilter: ANCESTOR_ATTRIBUTES });
      }
      resize.observe(body);
      return;
    }
    // Watch the whole document only while there is no sidebar to sit in.
    search.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: SEARCH_ATTRIBUTES,
    });
    // A collapsed sidebar opens with a transition: its markers flip first, and
    // its width or position only catches up over the next frames.
    for (const el of unusable) resize.observe(el);
    if (unusable.length) document.addEventListener("transitionend", schedule, true);
  };
  function place() {
    frame = 0;
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(BODY_SELECTOR));
    const body = candidates.find(isUsableSidebarBody) ?? null;
    track(body, candidates);
    if (!body) {
      if (!current) return;
      current.remove();
      current = null;
      onSlot(null);
      return;
    }
    if (current) return placeSidebarSlot(body, current);
    current = document.createElement("div");
    current.setAttribute("data-voice-mode-sidebar-slot", "");
    placeSidebarSlot(body, current);
    onSlot(current);
  }
  place();
  window.addEventListener("resize", schedule);
  return () => {
    search.disconnect();
    scoped.disconnect();
    resize.disconnect();
    document.removeEventListener("transitionend", schedule, true);
    window.removeEventListener("resize", schedule);
    cancelAnimationFrame(frame);
    current?.remove();
    current = null;
    onSlot(null);
  };
}
