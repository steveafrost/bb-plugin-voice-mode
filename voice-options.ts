/** Shared with the settings bundle without importing Zod. */
export const GEMINI_VOICES = ["Kore", "Puck", "Aoede", "Charon", "Fenrir", "Leda", "Orus", "Zephyr"] as const;
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025";
export const SETUP_STEP = "Add an OpenAI or Gemini API key in Voice Mode settings.";
export const isGeminiModel = (id: string) => /(?:^|[/:])gemini(?:[-.]|$)/i.test(id);
export const isGeminiLiveModel = (id: string) => /(?:^|[/:])gemini-[a-z0-9.-]*(?:live|native-audio)(?:-|$)/i.test(id);
