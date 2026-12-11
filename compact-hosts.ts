/**
 * Where the voice button goes in bb's compact composer.
 *
 * bb draws a compact composer (collapsed, or phone width with a coarse
 * pointer) without a plugin action slot, so the app overlay has to host the
 * button and portal it in. Forms carry no thread id and bb's composer list is
 * in registration order, not DOM order (a composer re-registers, and moves to
 * the end, when its state changes), so a host can only be paired to a form
 * when there is exactly one of each.
 */

/** What a compact host needs to know about one of bb's composers. */
export interface CompactComposer {
  readonly key: string;
  readonly scope: { readonly kind: string; readonly threadId?: string };
  readonly layout: "compact" | "expanded";
  readonly isEmpty: boolean;
  readonly isRunning: boolean;
  /** Missing on bb versions (and test stubs) that predate the field. */
  readonly isSubmitting?: boolean;
  readonly isAttaching?: boolean;
}

/**
 * Whether the waveform may stand in for bb's send button: the composer is
 * empty and nothing is in flight. A message being sent, or a file being
 * uploaded, leaves the draft empty for a moment while bb's send button shows
 * its busy spinner; taking its place then flashes the waveform over it.
 */
export function composerCanStart(
  composer: Pick<CompactComposer, "isEmpty" | "isRunning" | "isSubmitting" | "isAttaching">,
): boolean {
  return composer.isEmpty && !composer.isRunning && !composer.isSubmitting && !composer.isAttaching;
}

/** One voice button and the compact form it belongs in, by index. */
export interface CompactHost {
  readonly key: string;
  readonly threadId: string;
  readonly canStart: boolean;
  readonly compactIndex: number;
  readonly compactCount: number;
}

/** A compact composer whose scope is a thread, so its id is present. */
export interface CompactThreadComposer extends CompactComposer {
  readonly scope: { readonly kind: "thread"; readonly threadId: string };
}

/** The composers on screen that bb is drawing compact, and that we can host. */
export function compactThreadComposers(
  composers: readonly CompactComposer[],
): CompactThreadComposer[] {
  return composers.filter(
    (composer): composer is CompactThreadComposer =>
      composer.layout === "compact" && composer.scope.kind === "thread" && !!composer.scope.threadId,
  );
}

/**
 * Pair the thread composer bb is drawing compact with its compact form.
 *
 * Returns null when the pairing cannot be trusted: no compact thread composer
 * on screen, more than one (which form is whose is a guess), or a form count
 * that disagrees with ours (a composer we don't host is in the way). Rendering
 * nothing in that case leaves bb's own mic and send working, which is better
 * than a button in the wrong composer, where speech goes to the wrong agent.
 */
export function planCompactHosts(
  composers: readonly CompactComposer[],
  formCount: number,
): CompactHost[] | null {
  const compact = compactThreadComposers(composers);
  if (compact.length !== 1 || formCount !== 1) return null;
  return compact.map((composer, index) => ({
    key: composer.key,
    threadId: composer.scope.threadId,
    canStart: composerCanStart(composer),
    compactIndex: index,
    compactCount: compact.length,
  }));
}
