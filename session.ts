// One voice session per thread, held outside React so it outlives the composer:
// navigating away (Settings, another thread) keeps it talking, and the app
// overlay shows a floating pill until you're back. Only one session runs at a
// time: starting a second ends the first.
import type { BrowserToServer, Confirmation, ServerToBrowser } from "./server";
import { BARGE_IN_CHUNKS, BARGE_IN_RMS, Player, startMic } from "./audio";

const PLUGIN_ID = "voice-mode";
const BARGE_IN_QUIET_CHUNKS = 2;
/** How long an error stays up before it clears itself. */
export const ERROR_DISMISS_MS = 6000;

export type Phase = "off" | "connecting" | "listening" | "speaking" | "error";

export interface VoiceState {
  phase: Phase;
  muted: boolean;
  caption: string;
  agentStatus: string | null;
  confirmation: Confirmation | null;
  notice?: "send_failed" | "send_to_agent" | "stop_agent" | null;
}

const OFF: VoiceState = { phase: "off", muted: false, caption: "", agentStatus: null, confirmation: null, notice: null };

export const isLive = (phase: Phase) => phase === "connecting" || phase === "listening" || phase === "speaking";

function sessionUrl(threadId: string): string {
  const url = new URL(`/api/v1/plugins/${PLUGIN_ID}/http/session`, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("threadId", threadId);
  return url.toString();
}

// getUserMedia cannot be aborted. Stop can finish while permission is
// pending, but a later READY must let the stale stream drain first.
let openingMic: Promise<void> | null = null;

export class VoiceSession {
  state: VoiceState = OFF;
  private readonly listeners = new Set<() => void>();
  private teardown: (() => Promise<void>) | null = null;
  /**
   * The teardown in flight (mic stopping, AudioContext closing), however it
   * began: stop(), a server ENDED or ERROR, the socket closing. stop() and the
   * next start() wait for it, so two runs never hold the mic at once. Never rejects.
   */
  private stopping: Promise<void> | null = null;
  private sendDecision?: (message: BrowserToServer) => void;
  private player: Player | null = null;
  private micLevel = 0;
  private mounts = 0;
  /** Counts start() calls, to tell one run from the next. */
  private runs = 0;
  /** The run that holds the session, from the first line of start() until it ends; 0 when none. */
  private owner = 0;
  // Held here, not in the pill: an error must time out even when no pill for
  // this thread is mounted, or it shows stale on the next visit.
  private errorTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly threadId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getState = () => this.state;

  decide(type: "CONFIRM" | "CANCEL", requestId: string) {
    if (this.state.confirmation?.id === requestId) this.sendDecision?.({ type, requestId });
  }

  private set(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    notifyAll();
  }

  /** Whether a composer for this thread is on screen to host the pill. */
  get docked() {
    return this.mounts > 0;
  }

  /** Audible level, 0..1: the model's voice while speaking, else the mic. */
  level(): number {
    if (this.state.phase === "speaking") return this.player?.level() ?? 0;
    return this.state.muted ? 0 : this.micLevel;
  }

  setMuted(muted: boolean) {
    this.set({ muted });
  }

  /**
   * Called by each mounted composer for this thread. Unmounting never ends the
   * session (only the end button, the shortcut, the backend's idle limit, or
   * closing the window do); it hands the pill to the app overlay.
   */
  retain() {
    this.mounts++;
    notifyAll();
    return () => {
      this.mounts--;
      notifyAll();
    };
  }

  dismissError() {
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = null;
    if (this.state.phase === "error") this.set({ phase: "off", caption: "" });
  }

  async stop() {
    // Also abandons a start() that is still waiting for another session to end.
    this.owner = 0;
    const run = this.teardown;
    this.teardown = null;
    // A teardown already under way (another stop(), or the server ended the
    // session) has taken `teardown`; wait for that one instead of returning early.
    try {
      if (run) await run();
      else await this.stopping;
    } finally {
      if (!this.owner) this.dismissError();
    }
  }

  async start() {
    // Claim the session before the first await: a second start() (double
    // click, click plus shortcut) must not open a second socket, and a stop()
    // during the wait must cancel this one.
    if (this.owner) return;
    const run = ++this.runs;
    this.owner = run;
    let ws: WebSocket;
    try {
      for (const other of sessions.values()) {
        if (this.owner !== run) return;
        if (other !== this) await other.stop();
      }
      await this.stopping;
      if (this.owner !== run) return;
      this.dismissError();
      this.set({ ...OFF, phase: "connecting" });
      ws = new WebSocket(sessionUrl(this.threadId));
    } catch {
      if (this.owner === run) {
        this.owner = 0;
        this.set({ ...OFF, phase: "error", caption: "Could not start Voice Mode. Try again." });
        this.errorTimer = setTimeout(() => this.dismissError(), ERROR_DISMISS_MS);
      }
      return;
    }
    let stopMic: (() => Promise<void>) | null = null;
    let player: Player | null = null;
    let ended = false;
    let readyReceived = false;
    let errorFallback: ReturnType<typeof setTimeout> | undefined;
    let bargeInActive = false;
    let quietChunks = 0;
    const send = (message: BrowserToServer) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    this.sendDecision = send;
    let ending: Promise<void> | null = null;
    const cleanup = (next: Phase = "off"): Promise<void> => {
      // A second caller waits for the teardown already running.
      if (ending) return ending;
      if (ended) return Promise.resolve();
      const work = release(next);
      const settled = work.then(
        () => {},
        () => {},
      );
      ending = settled;
      this.stopping = settled;
      void settled.then(() => {
        if (this.stopping === settled) this.stopping = null;
      });
      return work;
    };
    const release = async (next: Phase) => {
      ended = true;
      clearTimeout(errorFallback);
      bargeInActive = false;
      quietChunks = 0;
      // Give up only what this run owns; a newer run may hold the session by now.
      if (this.sendDecision === send) {
        this.sendDecision = undefined;
        if (this.state.confirmation) this.set({ confirmation: null });
      }
      if (this.owner === run) this.owner = 0;
      if (this.teardown === teardown) this.teardown = null;
      try {
        try { send({ type: "END" }); } finally { ws.close(); }
      } finally {
        if (this.player === player) this.player = null;
        try {
          const results = await Promise.allSettled([stopMic?.(), player?.close()]);
          for (const result of results) if (result.status === "rejected") throw result.reason;
        } finally {
          if (!this.owner) {
            this.micLevel = 0;
            this.set(next === "off" ? OFF : { phase: next, muted: false });
            if (next === "error") this.errorTimer = setTimeout(() => this.dismissError(), ERROR_DISMISS_MS);
          }
        }
      }
    };
    const teardown = () => cleanup("off");
    this.teardown = teardown;

    const receive = async (message: ServerToBrowser) => {
      switch (message.type) {
        case "READY": {
          if (readyReceived) break;
          readyReceived = true;
          let unavailable = "Audio playback unavailable";
          try {
            const output = new Player(message.outputHz);
            player = output;
            this.player = output;
            // Keep local barge-in latency similar for 16 and 24 kHz mic chunks.
            const speechChunks = Math.max(1, Math.round(BARGE_IN_CHUNKS * message.inputHz / 24000));
            let loudChunks = 0;
            const bargeIn = () => {
              // interrupt() reports idle synchronously; suppress new audio first.
              bargeInActive = true;
              output.interrupt();
            };
            output.onActive = () => {
              if (ended) return;
              // Speech may have started while output was still buffering.
              if (bargeInActive || loudChunks >= speechChunks) bargeIn();
              else if (this.state.phase === "listening") this.set({ phase: "speaking" });
            };
            output.onIdle = () => {
              if (!ended && this.state.phase === "speaking") this.set({ phase: "listening" });
            };
            await output.ready;
            if (ended) break;

            unavailable = "Microphone unavailable";
            while (openingMic) await openingMic;
            if (ended) break;
            const acquire = async () => {
              const stop = await startMic(message.inputHz, () => this.state.muted, (base64Data, rms) => {
                if (ended) return;
                send({ type: "AUDIO", base64Data });
                this.micLevel = rms;
                if (rms > BARGE_IN_RMS) {
                  loudChunks += 1;
                  quietChunks = 0;
                  if (loudChunks >= speechChunks && (output.playing || output.hasQueuedSpeech)) bargeIn();
                } else {
                  loudChunks = 0;
                  if (bargeInActive && ++quietChunks >= BARGE_IN_QUIET_CHUNKS) {
                    bargeInActive = false;
                  }
                }
              });
              if (ended) await stop();
              else stopMic = stop;
            };
            const pending = acquire();
            openingMic = pending.catch(() => {});
            try { await pending; } finally { openingMic = null; }
            if (ended) break;
            this.set({ phase: output.playing ? "speaking" : "listening" });
          } catch (error) {
            if (ended) break;
            this.set({ caption: `${unavailable}: ${error instanceof Error ? error.message : String(error)}` });
            await cleanup("error");
          }
          break;
        }
        case "AUDIO":
          if (bargeInActive) break;
          player?.enqueue(message.base64Data, message.pts);
          break;
        case "INTERRUPTION":
          bargeInActive = false;
          quietChunks = 0;
          player?.interrupt();
          break;
        case "TRANSCRIPT":
          // Captions never release the barge-in latch: GPT-Live streams the
          // interrupted reply's transcript deltas while the user still talks.
          // INTERRUPTION and quiet mic chunks release it.
          this.set({
            caption: `${message.role === "user" ? "You" : "Voice"}: ${message.text}`,
            ...(message.role === "user" || this.state.notice !== "send_failed" ? { notice: null } : {}),
          });
          break;
        case "CONFIRMATION":
          this.set({ confirmation: message.request });
          break;
        case "TOOL":
          this.set({
            notice: message.name === "send_failed" || message.name === "send_to_agent" || message.name === "stop_agent"
              ? message.name : null,
            caption: message.name === "send_to_agent" ? `Sent to agent: ${message.detail}` : `Agent: ${message.detail}`,
          });
          break;
        case "AGENT_STATUS":
          this.set({ agentStatus: message.status });
          break;
        case "ERROR":
          this.set({ caption: message.message });
          await cleanup("error");
          break;
        case "ENDED":
          await cleanup("off");
          break;
      }
    };
    ws.onmessage = async (event) => {
      if (ended) return;
      try {
        const message = JSON.parse(String(event.data)) as ServerToBrowser;
        if (typeof message.type !== "string") throw new Error("Missing message type");
        await receive(message);
      } catch {
        if (ended) return;
        this.set({ caption: "Invalid voice data. Start a new voice chat." });
        await cleanup("error");
      }
    };
    // Browsers dispatch error before close. Only close has the reason.
    ws.onerror = () => {
      if (ended) return;
      errorFallback ??= setTimeout(() => {
        this.set({ caption: readyReceived ? "Voice connection lost" : "Could not reach the Voice Mode backend" });
        void cleanup("error").catch(() => {});
      }, 100);
    };
    ws.onclose = (event) => {
      if (ended) return;
      if (!readyReceived || (event?.code && event.code !== 1000 && event.code !== 1001)) {
        const reason = event?.reason?.trim();
        const detail = event?.code && event.code !== 1000
          ? ` (code ${event.code}${reason ? ": " + reason : ""})`
          : reason ? ` (${reason})` : "";
        const summary = readyReceived ? "Voice connection lost" : "Could not reach the Voice Mode backend";
        this.set({ caption: summary + detail });
        void cleanup("error").catch(() => {});
        return;
      }
      void cleanup("off");
    };
  }
}

const sessions = new Map<string, VoiceSession>();

// App-wide change feed for the overlay: any session's state or mounts changed.
const allListeners = new Set<() => void>();
function notifyAll() {
  for (const listener of allListeners) listener();
}
export function subscribeAll(listener: () => void) {
  allListeners.add(listener);
  return () => void allListeners.delete(listener);
}

/**
 * The session to show in the floating pill: live, or just failed, with no
 * composer of its thread on screen. A live one wins over another thread's error.
 */
export function undockedSession(): VoiceSession | null {
  let failed: VoiceSession | null = null;
  for (const session of sessions.values()) {
    if (session.docked) continue;
    if (isLive(session.state.phase)) return session;
    if (session.state.phase === "error") failed ??= session;
  }
  return failed;
}

export function confirmationSession(): VoiceSession | null {
  for (const session of sessions.values()) {
    if (isLive(session.state.phase) && session.state.confirmation) return session;
  }
  return null;
}

export function sessionFor(threadId: string): VoiceSession {
  let session = sessions.get(threadId);
  if (!session) {
    session = new VoiceSession(threadId);
    sessions.set(threadId, session);
  }
  return session;
}

export async function stopAllSessions() {
  await Promise.all([...sessions.values()].map((session) => session.stop()));
}
