/** Shared with the settings bundle without importing Zod. */
export const GEMINI_VOICES = ["Kore", "Puck", "Aoede", "Charon", "Fenrir", "Leda", "Orus", "Zephyr"] as const;
export const DEFAULT_GEMINI_MODEL = "gemini-live-1";
export const SETUP_STEP = "Add an OpenAI or Gemini API key in Voice Mode settings.";
export const isGeminiModel = (id: string) => /(?:^|[/:])gemini(?:[-.]|$)/i.test(id);

/** A Live label or bidi catalog flag alone doesn't guarantee conversational tools.
 * Duplex uses Live Interactions; translation and ASR are dedicated endpoints. */
export function isGeminiLiveModel(id: string): boolean {
  const name = id.slice(Math.max(id.lastIndexOf("/"), id.lastIndexOf(":")) + 1);
  return /^gemini-(?:[a-z0-9.]+-)*(?:live|native-audio)(?:-[a-z0-9.]+)*$/i.test(name)
    && !/duplex|translate|transcribe/i.test(name);
}

/** Stale choices use the connection default; explicit writes must reject them. */
export function geminiLiveChoice(value = ""): string {
  const id = value.trim();
  return isGeminiLiveModel(id) ? id : "";
}
