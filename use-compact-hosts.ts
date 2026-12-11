// The compact composers the app overlay hosts a voice button for, kept in step
// with both of bb's sources of truth: its composer list and its DOM.
import { useEffect, useSyncExternalStore } from "react";
import {
  compactThreadComposers,
  planCompactHosts,
  type CompactComposer,
  type CompactHost,
} from "./compact-hosts";
import { COMPACT_FORM_SELECTOR, compactFormCount, subscribeCompactForms } from "./dom";

/**
 * How long a compact composer has to stay without a host before it is worth a
 * warning. bb registers a thread's new composer in a layout effect and
 * unregisters the old one in a later, passive effect, so every compact thread
 * switch passes through "two composers, one form" for a moment, and a form can
 * mount a moment after its composer. Neither is a swapped composer.
 */
export const UNHOSTED_WARN_AFTER_MS = 1000;

/** One warning per distinct lament, so a re-render cannot flood the console. */
const warned = new Set<string>();
function warnOnce(message: string, detail?: unknown) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[voice-mode] ${message}`, detail ?? "");
}

/**
 * Say so when a composer is compact and we can't find its form, which is what a
 * swapped composer looks like from here. Without this the button just doesn't
 * appear, and a silent feature loss is hard to tell from a bug.
 */
function warnUnhostedComposers(compact: number, formCount: number) {
  if (!compact) return;
  if (!formCount) {
    warnOnce(
      `voice mode can't place its button: ${compact} compact thread composer(s) but no ${COMPACT_FORM_SELECTOR}. ` +
        "bb's compact composer has no plugin action slot, so voice mode hosts its own. If you switched composer " +
        "under Settings → Appearance → Composer, this marker may not be there.",
    );
    return;
  }
  if (formCount !== compact || compact > 1) {
    warnOnce(
      `voice mode is standing down: ${compact} compact thread composer(s) vs ${formCount} compact form(s); it hosts only one of each.`,
      { composers: compact, forms: formCount },
    );
  }
}

const subscribeToNothing = () => () => {};

/**
 * The hosts to render for bb's compact thread composers, or null when the
 * pairing cannot be trusted (see planCompactHosts).
 *
 * The form count comes from the DOM through a MutationObserver store, so a form
 * that mounts, unmounts or changes its markers re-renders the caller even when
 * bb's composer list did not change. The observer runs only while a compact
 * thread composer exists.
 *
 * While the two disagree this returns null and nothing more: it does not keep
 * the previous host mounted, and it does not pair the form with the newer
 * composer. During a thread switch the list holds the old and the new thread's
 * composers against one form, and neither bb's list order nor the form says
 * which thread the form belongs to; a button bound to the wrong one would send
 * speech to the wrong agent. Standing down leaves bb's own send and mic in the
 * composer for the moment the overlap lasts, and the next render (bb drops the
 * old composer, or the store reports the form) hosts the right thread.
 *
 * The warning waits in an effect, and for the mismatch to outlive
 * UNHOSTED_WARN_AFTER_MS: a render is the wrong place to log, and that overlap
 * is routine, not a swapped composer.
 */
export function useCompactHosts(composers: readonly CompactComposer[]): CompactHost[] | null {
  const compact = compactThreadComposers(composers).length;
  const formCount = useSyncExternalStore(compact ? subscribeCompactForms : subscribeToNothing, compactFormCount);
  const hosts = planCompactHosts(composers, formCount);
  const unhosted = hosts ? 0 : compact;
  useEffect(() => {
    if (!unhosted) return;
    // The count is read again when the timer fires: the store may not have re-rendered yet.
    const timer = setTimeout(() => {
      const forms = compactFormCount();
      if (unhosted === 1 && forms === 1) return;
      warnUnhostedComposers(unhosted, forms);
    }, UNHOSTED_WARN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [unhosted, formCount]);
  return hosts;
}
