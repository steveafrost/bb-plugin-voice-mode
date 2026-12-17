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
  const functionDeclarations = tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters: {
      ...parameters,
      type: "OBJECT",
      properties: Object.fromEntries(Object.entries(parameters.properties).map(([key, property]) =>
        [key, { ...property, type: property.type.toUpperCase() }],
      )),
    },
  }));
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
    })) }).optional(),
  }).optional(),
  toolCall: z.object({ functionCalls: z.array(Call) }).optional(),
  toolCallCancellation: z.object({ ids: z.array(z.string()) }).optional(),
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
    }
    if (content?.interrupted) {
      this.reset();
      this.bridge.browser({ type: "INTERRUPTION" });
      this.bridge.active(false);
    }
    const input = content?.inputTranscription;
    if (input) {
      if (input.text) {
        this.input += input.text;
        this.bridge.active(true);
        this.bridge.browser({ type: "TRANSCRIPT", role: "user", text: this.input });
      }
      if (input.finished) this.finished = true;
    }
    if (!content?.interrupted) {
      if (content?.outputTranscription?.text) {
        this.caption += content.outputTranscription.text;
        this.bridge.browser({ type: "TRANSCRIPT", role: "assistant", text: this.caption });
      }
      for (const { inlineData } of content?.modelTurn?.parts ?? []) {
        if (!inlineData?.mimeType.startsWith("audio/pcm")) continue;
        this.bridge.active(true);
        this.bridge.browser({ type: "AUDIO", base64Data: inlineData.data });
      }
    }
    for (const call of toolCall?.functionCalls ?? []) {
      if (!this.cancelled.has(call.id)) this.pending.set(call.id, call);
    }
    if (this.pending.size && (toolCall || input)) {
      this.bridge.active(true);
      clearTimeout(this.timer);
      this.deadline ||= Date.now() + 1500;
      if (this.finished || this.consumed) void this.flush();
      else this.timer = setTimeout(() => void this.flush(), Math.min(this.input ? 300 : 1500, this.deadline - Date.now()));
    }
    if (content?.turnComplete) {
      if (this.input.trim() && !this.consumed) this.bridge.speech(`gemini-${this.turn}`, this.input);
      this.reset();
      this.bridge.active(false);
    }
  }

  private async flush() {
    const turn = this.turn;
    const calls = [...this.pending.values()];
    this.pending.clear();
    const allowed = !this.consumed && Boolean(this.input.trim());
    this.consumed = true;
    if (allowed) this.bridge.speech(`gemini-${turn}`, this.input);
    const responses = [];
    for (const { id, name, args } of calls) {
      const valid = () => !this.closed && this.turn === turn && !this.cancelled.has(id);
      if (!valid()) continue;
      let result = "Not allowed: wait for the user to speak.";
      if (allowed) {
        try { result = await this.bridge.tool(name, args ?? {}, valid); }
        catch { result = "The agent tool failed."; }
      }
      if (valid()) responses.push({ id, name, response: { result } });
    }
    const functionResponses = responses.filter(({ id }) => !this.cancelled.has(id));
    if (!this.closed && turn === this.turn && functionResponses.length) {
      this.bridge.send({ toolResponse: { functionResponses } });
    }
  }
}
