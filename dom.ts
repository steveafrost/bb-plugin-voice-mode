// What Voice Mode knows about bb's DOM, kept apart from React so it can be
// tested against real markup. bb's composer is a plugin (`builtin:composer`),
// swappable under Settings → Appearance → Composer, so these markers belong to
// that plugin rather than to a stable bb API.

/**
 * bb's dictation mic button, under every label bb gives it. The label changes
 * with its state: "Start voice input" normally, "Microphone warning: open voice
 * preferences" while bb has a microphone warning to show, and the reason
 * ("Voice input is not supported in this browser", "Voice input needs an HTTPS
 * connection…") when dictation is unavailable. bb 0.52 also describes the
 * button ("…for voice preferences") in every state. app.css repeats this
 * selector; a test keeps the two in step.
 */
export const MIC_BUTTON_SELECTOR =
  'button:is([aria-label="Start voice input"], [aria-label^="Microphone warning"], [aria-label^="Voice input "], [aria-description*="voice preferences"])';

/**
 * A different composer can leave a composer compact with no marker to find;
 * the count check in planCompactHosts already refuses to guess there, and
 * useCompactHosts says so out loud instead of the button quietly not appearing.
 */
export const COMPACT_FORM_SELECTOR = "form[data-promptbox][data-promptbox-compact]";

/**
 * The composers on screen that bb is drawing compact: collapsed or phone
 * width, the case where its action row leaves our composer action out.
 */
export function compactComposerForms(): HTMLFormElement[] {
  return Array.from(document.querySelectorAll<HTMLFormElement>(COMPACT_FORM_SELECTOR));
}

/** How many compact composer forms are on screen now. Read live, so a render never sees a stale count. */
export function compactFormCount(): number {
  return document.querySelectorAll(COMPACT_FORM_SELECTOR).length;
}

const formListeners = new Set<() => void>();
let formObserver: MutationObserver | null = null;

const holdsCompactForm = (node: Node) =>
  node.nodeType === 1 &&
  ((node as Element).matches(COMPACT_FORM_SELECTOR) || (node as Element).querySelector(COMPACT_FORM_SELECTOR) !== null);

/** Whether a mutation added, removed or re-marked a compact composer form. */
function touchesCompactForm(record: MutationRecord): boolean {
  if (record.type === "attributes") return (record.target as Element).localName === "form";
  return Array.from(record.addedNodes).some(holdsCompactForm) || Array.from(record.removedNodes).some(holdsCompactForm);
}

/**
 * Tell `listener` when a compact composer form appears, goes, or changes its
 * markers. bb's composer list and its DOM change at different moments (a form
 * can mount after its composer registers, or lose its compact marker on a
 * resize with no change to the list), so the form count is a store of its own.
 * One observer serves every listener and goes away with the last of them; it
 * looks only inside the nodes a mutation added or removed, so a streaming chat
 * costs it next to nothing.
 */
export function subscribeCompactForms(listener: () => void): () => void {
  formListeners.add(listener);
  if (!formObserver) {
    formObserver = new MutationObserver((records) => {
      if (!records.some(touchesCompactForm)) return;
      for (const notify of [...formListeners]) notify();
    });
    formObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-promptbox", "data-promptbox-compact"],
    });
  }
  return () => {
    formListeners.delete(listener);
    if (formListeners.size) return;
    formObserver?.disconnect();
    formObserver = null;
  };
}

/**
 * Run `fn` once the frame after the next one starts, which is after the next
 * paint. A single requestAnimationFrame is not enough: asked for from an effect
 * that runs before its commit has painted, the callback runs in that same
 * frame, ahead of the paint. Returns a cancel that covers both frames.
 */
export function afterNextPaint(fn: () => void): () => void {
  let second = 0;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(fn);
  });
  return () => {
    cancelAnimationFrame(first);
    cancelAnimationFrame(second);
  };
}
