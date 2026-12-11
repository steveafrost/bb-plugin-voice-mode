// Codex-style waveform: seven rounded bars, tallest in the middle, driven by
// the live audio level (mic while listening, the model's voice while speaking).
import { useEffect, useRef } from "react";
import type { Phase, VoiceSession } from "./session";

const PROFILE = [0.35, 0.6, 0.85, 1, 0.85, 0.6, 0.35];
const BAR_W = 2.5;
const GAP = 1.5;
const H = 16;
export const MIN_H = 2.5;
/** Muted bars this close to flat are flat: stop animating. */
const SETTLED_PX = 0.05;

export function LevelWave({ session, phase, muted }: { session: VoiceSession; phase: Phase; muted: boolean }) {
  const bars = useRef<(SVGRectElement | null)[]>([]);
  // Kept across effect runs, so muting eases the bars down from where they are.
  const heights = useRef(PROFILE.map(() => MIN_H));
  useEffect(() => {
    const current = heights.current;
    const paint = (i: number, height: number) => {
      current[i] = height;
      const rect = bars.current[i];
      if (!rect) return;
      rect.setAttribute("height", height.toFixed(2));
      rect.setAttribute("y", ((H - height) / 2).toFixed(2));
    };
    const heightFor = (i: number, amount: number) => MIN_H + (H - MIN_H) * PROFILE[i] * amount;

    // Reduced motion: one still shape per state, and no animation loop at all.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const amount = muted ? 0 : phase === "connecting" ? 0.4 : 0.5;
      PROFILE.forEach((_, i) => paint(i, heightFor(i, amount)));
      return;
    }

    let frame = 0;
    const tick = (now: number) => {
      frame = 0;
      const level = session.level();
      const gain = phase === "speaking" ? 5 : 7;
      let flat = true;
      PROFILE.forEach((_, i) => {
        let amount: number;
        if (muted) amount = 0;
        else if (phase === "connecting") amount = 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(now / 220 - i * 0.7));
        else {
          const wobble = 0.12 + 0.06 * Math.sin(now / 160 + i * 1.3);
          amount = Math.min(1, wobble + level * gain * (0.75 + 0.25 * Math.sin(now / 90 + i * 2.1)));
        }
        const next = current[i] + (heightFor(i, amount) - current[i]) * 0.35;
        if (Math.abs(next - MIN_H) > SETTLED_PX) flat = false;
        paint(i, next);
      });
      // Muted, nothing moves once the bars are down: stop until the effect runs
      // again (unmute, a phase change) rather than redraw a still picture.
      if (muted && flat) {
        PROFILE.forEach((_, i) => paint(i, MIN_H));
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    const start = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(tick);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    // Nobody sees a hidden tab's waveform; pick it up again when the tab is back.
    const onVisibility = () => (document.hidden ? stop() : start());
    document.addEventListener("visibilitychange", onVisibility);
    start();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [session, phase, muted]);

  const width = PROFILE.length * BAR_W + (PROFILE.length - 1) * GAP;
  return (
    <svg viewBox={`0 0 ${width} ${H}`} width={width} height={H} fill="currentColor" aria-hidden className="shrink-0">
      {PROFILE.map((_, i) => (
        <rect
          key={i}
          ref={(el) => {
            bars.current[i] = el;
          }}
          x={i * (BAR_W + GAP)}
          y={(H - MIN_H) / 2}
          width={BAR_W}
          height={MIN_H}
          rx={BAR_W / 2}
        />
      ))}
    </svg>
  );
}
