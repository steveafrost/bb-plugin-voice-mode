import { z } from "zod";
import type { ServerToBrowser } from "./server";

export const GEMINI_INPUT_HZ = 16000;
export function geminiAudio(data: string) {
  return { realtimeInput: { audio: { mimeType: `audio/pcm;rate=${GEMINI_INPUT_HZ}`, data } } };
}

type Parameters = { type: string; properties: Record<string, { type: string }> };

export function geminiSetup(
  model: string,
  voiceName: string,
  instructions: string,
  tools: Array<{ name: string; description: string; parameters: Parameters }>,
) {
  // Google's Schema uses protobuf enum names. Don't forward OpenAI's
  // function discriminator or its lowercase JSON Schema types.
  const functionDeclarations = tools.map(({ name, description, parameters }) => {
    const entries = Object.entries(parameters.properties);
    if (!entries.length) return { name, description };
    return {
      name, description,
      parameters: {
        ...parameters,
        type: "OBJECT",
        properties: Object.fromEntries(entries.map(([key, property]) =>
          [key, { ...property, type: property.type.toUpperCase() }],
        )),
      },
    };
  });
  return {
    setup: {
      model: model.includes("/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
      },
      systemInstruction: { parts: [{ text: instructions }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: { disabled: false },
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      },
      tools: [{ functionDeclarations }],
    },
  };
}

export function geminiText(text: string, turnComplete: boolean) {
  return { clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete } };
}

const transcript = z.object({ text: z.string().optional(), finished: z.boolean().optional() });
const Call = z.object({ id: z.string(), name: z.string(), args: z.record(z.string(), z.unknown()).optional() });
const Event = z.object({
  serverContent: z.object({
    interrupted: z.boolean().optional(), turnComplete: z.boolean().optional(),
    inputTranscription: transcript.optional(), outputTranscription: transcript.optional(),
    modelTurn: z.object({ parts: z.array(z.object({
      inlineData: z.object({ mimeType: z.string(), data: z.string() }).optional(),
    })).default([]) }).optional(),
  }).optional(),
  toolCall: z.object({ functionCalls: z.array(Call).default([]) }).optional(),
  toolCallCancellation: z.object({ ids: z.array(z.string()).default([]) }).optional(),
});

type Bridge = {
  send(message: unknown): void;
  browser(message: ServerToBrowser): void;
  active(value: boolean): void;
  speech(id: string, text: string): void;
  tool(name: string, args: Record<string, unknown>, valid: () => boolean): Promise<string>;
};

/** BidiGenerateContent streams ASR independently of model turns and tool calls.
 * Give late words a short quiet window, and never authorize a tool from injected
 * text, an earlier turn, a cancelled call or a tool result. */
export class GeminiSession {
  private turn = 0;
  private input = "";
  private caption = "";
  // ASR can start the next request before the interruption marker arrives.
  private outputStart: number | undefined;
  private turnCalls = new Set<string>();
  private inFlight = new Set<string>();
  private waitingToIdle = false;
  private finished = false;
  private consumed = false;
  private closed = false;
  private pending = new Map<string, z.infer<typeof Call>>();
  private cancelled = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;

  constructor(private bridge: Bridge) {}

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending.clear();
  }

  private reset() {
    this.turn++;
    this.outputStart = undefined;
    this.turnCalls.clear();
    this.input = this.caption = "";
    this.finished = this.consumed = false;
    this.deadline = 0;
    this.pending.clear();
    clearTimeout(this.timer);
  }

  receive(raw: unknown) {
    const { serverContent: content, toolCall, toolCallCancellation } = Event.parse(raw);
    for (const id of toolCallCancellation?.ids ?? []) {
      this.cancelled.add(id);
      this.pending.delete(id);
      this.turnCalls.delete(id);
      this.inFlight.delete(id);
    }
    // Filler audio or captions can precede the final cancellation without
    // a turnComplete. An interruption below handles its own speech boundary.
    if (toolCallCancellation?.ids.length && !this.turnCalls.size && !content?.interrupted &&
        (this.waitingToIdle || this.deadline)) {
      this.reset();
      this.finishResponse();
    }
    if (content?.interrupted) {
      const next = this.input.slice(this.outputStart ?? 0);
      const finished = this.finished;
      if (this.pending.size) void this.flush(false);
      this.reset();
      this.input = next;
      this.finished = Boolean(next) && finished;
      this.bridge.browser({ type: "INTERRUPTION" });
      this.waitingToIdle = false;
      this.bridge.active(Boolean(next));
    }
    const input = content?.inputTranscription;
    if (input) {
      if (input.text) {
        this.input += input.text;
        this.finished = false;
        this.waitingToIdle = false;
        this.bridge.active(true);
        this.bridge.browser({ type: "TRANSCRIPT", role: "user", text: this.input });
      }
      if (input.finished) this.finished = true;
    }
    if (!content?.interrupted) {
      if (content?.outputTranscription?.text) {
        this.waitingToIdle = false;
        this.outputStart ??= this.input.length;
        this.caption += content.outputTranscription.text;
        this.bridge.browser({ type: "TRANSCRIPT", role: "assistant", text: this.caption });
      }
      for (const { inlineData } of content?.modelTurn?.parts ?? []) {
        if (!inlineData?.mimeType.startsWith("audio/pcm")) continue;
        this.waitingToIdle = false;
        this.outputStart ??= this.input.length;
        this.bridge.active(true);
        this.bridge.browser({ type: "AUDIO", base64Data: inlineData.data });
      }
    }
    for (const call of toolCall?.functionCalls ?? []) {
      if (this.cancelled.has(call.id) || this.turnCalls.has(call.id)) continue;
      this.turnCalls.add(call.id);
      this.pending.set(call.id, call);
    }
    if (this.pending.size && (toolCall || input)) {
      this.waitingToIdle = false;
      this.bridge.active(true);
      clearTimeout(this.timer);
      this.deadline ||= Date.now() + 1500;
      if (this.finished || this.consumed) void this.flush();
      else this.timer = setTimeout(() => void this.flush(), Math.min(this.input ? 300 : 1500, this.deadline - Date.now()));
    }
    if (content?.turnComplete) {
      if (this.pending.size) void this.flush();
      else if (this.input.trim() && !this.consumed) this.bridge.speech(`gemini-${this.turn}`, this.input);
      this.reset();
      this.finishResponse();
    }
  }

  private finishResponse() {
    // A thread can settle inside bridge.tool(). Let Gemini receive its
    // answer before flushing queued readbacks for that same action.
    this.waitingToIdle = this.inFlight.size > 0;
    if (!this.waitingToIdle) this.bridge.active(false);
  }

  private async flush(authorize = true) {
    const calls = [...this.pending.values()];
    this.pending.clear();
    const allowed = authorize && !this.consumed && Boolean(this.input.trim());
    if (allowed) this.bridge.speech(`gemini-${this.turn}`, this.input);
    // Reserve the action synchronously, even for a batch. A turn boundary
    // ends speech collection, not the lifetime of an accepted call.
    const responses = await Promise.all(calls.map(async ({ id, name, args }) => {
      const valid = () => !this.closed && !this.cancelled.has(id);
      let result = "Not allowed: wait for the user to speak.";
      if (allowed && !this.consumed && valid()) {
        if (name === "send_to_agent" || name === "stop_agent") {
          // The action can precede Gemini's first audio or caption.
          this.outputStart ??= this.input.length;
          this.consumed = true;
        }
        this.inFlight.add(id);
        try { result = await this.bridge.tool(name, args ?? {}, valid); }
        catch { result = "The agent tool failed."; }
      }
      return { id, name, response: { result } };
    }));
    const functionResponses = responses.filter(({ id }) => !this.cancelled.has(id));
    for (const call of calls) this.inFlight.delete(call.id);
    if (!this.closed && functionResponses.length) this.bridge.send({ toolResponse: { functionResponses } });
    if (!this.closed && this.waitingToIdle) this.finishResponse();
  }
}
