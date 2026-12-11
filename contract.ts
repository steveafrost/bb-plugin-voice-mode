import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const VoiceModelOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  vendor: z.string(),
  groupLabel: z.string().optional(),
  api: z.string().optional(),
  reasoning: z
    .object({ supported: z.boolean(), canDisable: z.boolean().optional(), efforts: z.array(z.string()) })
    .optional(),
});
export type VoiceModelOption = z.infer<typeof VoiceModelOptionSchema>;

export const VoiceModelSelectionSchema = z.object({
  realtimeModel: z.string(),
  transcribeModel: z.string(),
  delegationModel: z.string(),
});
export type VoiceModelSelection = z.infer<typeof VoiceModelSelectionSchema>;

export const VOICES = ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"] as const;
export const CONNECTIONS = ["auto", "plugin", "openai-api-key"] as const;
export const WIDGET_STYLES = ["detailed", "compact"] as const;
export const MESSAGE_TEXTS = ["verbatim", "rewritten"] as const;
/** Where the OpenAI API key lives: a 0600 file of the plugin's own, or bb's secret setting on hosts without one. */
export const SECRET_STORAGE_MODES = ["file", "legacy-settings"] as const;

/** Everything in Voice Mode's settings except the API key and the model picks. */
export const VoiceSettingsSchema = z.object({
  connection: z.enum(CONNECTIONS),
  voice: z.enum(VOICES),
  widgetStyle: z.enum(WIDGET_STYLES),
  messageText: z.enum(MESSAGE_TEXTS),
  prefixMessages: z.boolean(),
});
export type VoiceSettings = z.infer<typeof VoiceSettingsSchema>;

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  connection: "auto",
  voice: "marin",
  widgetStyle: "detailed",
  messageText: "verbatim",
  prefixMessages: false,
};

/** What the settings page reads. The API key itself never leaves the backend. */
export const VoiceSettingsSnapshotSchema = VoiceSettingsSchema.extend({
  hasOpenaiApiKey: z.boolean(),
  secretStorageMode: z.enum(SECRET_STORAGE_MODES),
  /** Installed plugins that publish a `realtimeConnection` rpc, in discovery order; the first serves sessions. */
  detectedPlugins: z.array(z.object({ pluginId: z.string() })),
});
export type VoiceSettingsSnapshot = z.infer<typeof VoiceSettingsSnapshotSchema>;

export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2";
export const DEFAULT_TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";

export const MODEL_SETTINGS_CHANNEL = "voice-mode:model-settings";
/** Fires when any setting below changes, with a timestamp and never a value. */
export const SETTINGS_CHANNEL = "voice-mode:settings";
/** Fires when the connection mode or the API key changes; the model lists depend on both. */
export const CONNECTION_SETTINGS_CHANNEL = "voice-mode:connection-settings";

export const voiceModeRpcContract = defineRpcContract({
  "models.list": {
    input: z
      .object({
        scope: z.enum(["realtime", "transcription", "delegation"]),
        refresh: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      models: z.array(VoiceModelOptionSchema),
      latestModelsOnly: z.boolean().optional(),
    }),
  },
  "modelSettings.get": {
    input: z.null(),
    output: VoiceModelSelectionSchema,
  },
  "modelSettings.set": {
    input: VoiceModelSelectionSchema.partial().strict(),
    output: VoiceModelSelectionSchema,
  },
  "settings.get": {
    input: z.null(),
    output: VoiceSettingsSnapshotSchema,
  },
  "settings.set": {
    input: VoiceSettingsSchema.partial().strict(),
    output: VoiceSettingsSnapshotSchema,
  },
  "apiKey.set": {
    input: z.object({ apiKey: z.string().nullable() }).strict(),
    output: z.object({ hasOpenaiApiKey: z.boolean() }),
  },
});
