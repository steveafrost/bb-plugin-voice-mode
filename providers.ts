import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ConnectionMode, DEFAULT_REALTIME_MODEL, VoiceModelOptionSchema,
  type VoiceModelOption, type VoiceModelSelection, type VoiceSettings,
} from "./contract";
import { OPENAI_LIVE_URL, isLiveModel, isOpenAiDelegationModel } from "./live";
import { DEFAULT_GEMINI_MODEL, SETUP_STEP, geminiLiveChoice, isGeminiLiveModel, isGeminiModel } from "./voice-options";
import type { KeyName } from "./key-store";

const GEMINI_HOST = "generativelanguage.googleapis.com";
const GEMINI_URL = `wss://${GEMINI_HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
const CONNECTION_RPC = "realtimeConnection";
type Mode = VoiceSettings["connection"];
export type Candidate = Exclude<Mode, "auto" | "plugin">;
type Family = "openai" | "gemini";
type Scope = "realtime" | "transcription" | "delegation";
type Catalog = { models: VoiceModelOption[]; latestModelsOnly?: boolean; family?: Family };
const ProviderModelsOutput = z.object({ latestModelsOnly: z.boolean().optional(), models: z.array(VoiceModelOptionSchema) });
const protocols = ["openai-realtime", "openai-live", "gemini-live"] as const;
const familyOf = (protocol: string): Family => protocol === "gemini-live" ? "gemini" : "openai";
const RealtimeConnection = z.object({
  protocol: z.enum(protocols),
  url: z.url().refine((url) => url.startsWith("wss://")),
  headers: z.record(z.string(), z.string()).default({}),
  model: z.string().trim().optional(),
}).refine(({ protocol, model, url }) => {
  if (protocol === "openai-live" && !model) return false;
  const parsed = URL.parse(url);
  if (!parsed) return false;
  const ids = [model, ...parsed.searchParams.getAll("model")];
  return ids.every((id) => {
    if (!id) return true;
    if (protocol === "gemini-live") return isGeminiLiveModel(id.trim());
    return !isGeminiModel(id.trim()) && isLiveModel(id.trim()) === (protocol === "openai-live");
  });
});
export type Connection = z.infer<typeof RealtimeConnection> & { source: Candidate };

/** Bound both discovery and a connector that never answers; late results cannot open sockets. */
export async function bounded<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Voice provider timed out"));
      }, 10000);
      timer.unref?.();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function rejectsOverride(error: unknown) {
  if (!(error instanceof Error)) return false;
  if ("code" in error) return error.code === "invalid_input";
  return /\b(?:unrecognized|unknown|unexpected) keys?\b[^\n]*\bmodel\b/i.test(error.message);
}

function catalogFamily(model: VoiceModelOption): Family | undefined {
  const vendor = model.vendor.toLowerCase();
  if (isGeminiModel(model.id)) {
    if (vendor === "openai" || (model.api && model.api !== "gemini-live")) return;
    return isGeminiLiveModel(model.id) ? "gemini" : undefined;
  }
  if (vendor === "google" || vendor === "gemini" || /transcribe|whisper|translate/i.test(model.id)) return;
  if (model.api && model.api !== (isLiveModel(model.id) ? "openai-live" : "openai-realtime")) return;
  if (/realtime/i.test(model.id) || isLiveModel(model.id) || model.api) return "openai";
}

export function candidates(mode: Mode, plugins: { pluginId: string }[]): Candidate[] {
  const discovered = plugins.map(({ pluginId }) => `plugin:${pluginId}` as const);
  if (mode === "auto") return [...discovered, "openai-api-key", "gemini-api-key"];
  if (mode === "plugin") return discovered.slice(0, 1);
  if (mode.startsWith("plugin:") && !discovered.includes(mode as `plugin:${string}`)) return [];
  return [mode];
}

export type StoredModels = VoiceModelSelection & { preferredFamily?: Family };

export function providers(bb: BbPluginApi, readKey: (name: KeyName) => Promise<string>, changed: () => void = () => {}) {
  // A connector's capabilities and the protocol used for one session differ.
  const known = new Map<string, Family | "multi">();
  const observed = new Map<string, Family>();
  const remember = (id: string, value: Family | "multi") => {
    if (known.get(id) === value) return;
    known.set(id, value);
    changed();
  };
  async function discover() {
    const ids = new Set<string>();
    try {
      const methods = await bounded((signal) => bb.sdk.plugins.experimental_discoverRpc({ method: CONNECTION_RPC, signal }));
      for (const entry of methods) {
        const { pluginId, method, outputSchema } = entry;
        if (method !== CONNECTION_RPC || pluginId === "voice-mode" || !ConnectionMode.safeParse(`plugin:${pluginId}`).success) continue;
        type Schema = { properties?: { protocol?: { const?: string; enum?: string[] } }; oneOf?: Schema[]; anyOf?: Schema[] };
        const spec = outputSchema as Schema | undefined;
        const variants = spec?.oneOf ?? spec?.anyOf ?? [spec];
        const declarations = variants.map((v) => {
          const protocol = v?.properties?.protocol;
          return protocol?.const ? [protocol.const] : protocol?.enum;
        });
        if (declarations.length && declarations.every(Array.isArray)) {
          const supported = protocols.filter((p) => declarations.flat().includes(p));
          if (!supported.length) continue;
          known.set(pluginId, new Set(supported.map(familyOf)).size === 1 ? familyOf(supported[0]!) : "multi");
        }
        ids.add(pluginId);
      }
    } catch { bb.log.debug("Voice Mode could not discover realtime connectors."); }
    return [...ids].sort().map((pluginId) => ({ pluginId }));
  }

  function family(source: Candidate | undefined) {
    if (source === "openai-api-key") return "openai";
    if (source === "gemini-api-key") return "gemini";
    const id = source?.slice(7);
    const hint = id ? known.get(id) ?? observed.get(id) : undefined;
    return hint === "multi" ? undefined : hint;
  }

  async function resolve(source: Candidate, picks: StoredModels, refresh: boolean, signal = new AbortController().signal): Promise<Connection | null> {
    if (source === "gemini-api-key") {
      const key = await readKey("geminiApiKey");
      if (!key) return null;
      return { protocol: "gemini-live", source, url: GEMINI_URL, headers: { "x-goog-api-key": key },
        model: geminiLiveChoice(picks.geminiModel) || DEFAULT_GEMINI_MODEL };
    }
    if (source === "openai-api-key") {
      const key = await readKey("openaiApiKey");
      if (!key) return null;
      const model = picks.realtimeModel || DEFAULT_REALTIME_MODEL;
      const live = isLiveModel(model);
      return { source, model, protocol: live ? "openai-live" : "openai-realtime",
        url: live ? OPENAI_LIVE_URL : `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`,
        headers: { authorization: `Bearer ${key}` } };
    }
    const pluginId = source.slice(7);
    const request = async (model?: string) => RealtimeConnection.parse(await bb.sdk.plugins.callRpc({
      pluginId, method: CONNECTION_RPC, outputSchema: RealtimeConnection, signal,
      input: { ...(refresh ? { refresh: true } : {}), ...(model ? { model } : {}) },
    }));
    // Discovery doesn't guarantee a protocol. Never probe a connector with a guessed model.
    let connection = await request();
    signal.throwIfAborted();
    const initial = familyOf(connection.protocol);
    const gemini = geminiLiveChoice(picks.geminiModel);
    const preferred = gemini && picks.realtimeModel ? picks.preferredFamily :
      gemini ? "gemini" : picks.realtimeModel ? "openai" : undefined;
    // A saved pick can predate discovery (e.g. after a restart). Confirm
    // cross-family support on this connector before sending that model.
    if (preferred && preferred !== initial && !known.has(pluginId)) {
      try { await catalog(source, "realtime", false, signal); }
      catch { signal.throwIfAborted(); }
    }
    if (refresh && family(source) && family(source) !== initial) {
      throw new Error("Connector changed providers during refresh");
    }
    const provider = known.get(pluginId) === "multi" && preferred ? preferred : initial;
    const override = provider === "gemini" ? gemini : picks.realtimeModel;
    if (override && override !== connection.model) {
      try {
        connection = await request(override);
        signal.throwIfAborted();
        if (familyOf(connection.protocol) !== provider) throw new Error("Connector changed providers");
      } catch (error) {
        if (!rejectsOverride(error)) throw error;
        bb.log.debug("Voice connector rejected the model override; using its default.");
      }
    }
    signal.throwIfAborted();
    if (!known.has(pluginId) && observed.get(pluginId) !== initial) {
      observed.set(pluginId, initial);
      changed();
    }
    if (connection.protocol === "gemini-live") connection.model ||= gemini || DEFAULT_GEMINI_MODEL;
    return { ...connection, source };
  }

  async function catalog(source: Candidate, scope: Scope, refresh: boolean, signal: AbortSignal): Promise<Catalog | null> {
    if (source === "openai-api-key") {
      const key = await readKey("openaiApiKey");
      if (!key) return null;
      signal.throwIfAborted();
      const response = await fetch("https://api.openai.com/v1/models", {
        method: "GET", headers: { authorization: `Bearer ${key}` }, redirect: "error", signal,
      });
      if (!response.ok) throw new Error("OpenAI model list unavailable");
      const payload = await response.json() as { data?: Array<{ id: string; created?: number }> };
      const models = (payload.data ?? []).filter(({ id }) => {
        if (isGeminiModel(id)) return false;
        if (scope === "realtime") return /^gpt-(?:realtime|live)/i.test(id) && !/whisper|translate|transcribe/i.test(id);
        if (scope === "delegation") return isOpenAiDelegationModel(id);
        return /(?:^whisper-|-transcribe(?:$|-)|^gpt-transcribe(?:$|-))/i.test(id) && !/live-transcribe|realtime/i.test(id);
      }).sort((a, b) => scope === "delegation" ? (b.created ?? 0) - (a.created ?? 0) || b.id.localeCompare(a.id) : a.id.localeCompare(b.id));
      return { models: models.map(({ id }) => ({ id, name: id, vendor: "openai",
        ...(scope === "realtime" ? { api: isLiveModel(id) ? "openai-live" : "openai-realtime" } : {}) })) };
    }
    if (source === "gemini-api-key") {
      const key = await readKey("geminiApiKey");
      if (!key) return null;
      if (scope !== "realtime") return { family: "gemini", models: [] };
      signal.throwIfAborted();
      const response = await fetch(`https://${GEMINI_HOST}/v1beta/models?pageSize=1000`, {
        headers: { "x-goog-api-key": key }, redirect: "error", signal,
      });
      if (!response.ok) throw new Error("Gemini model list unavailable");
      const payload = await response.json() as {
        models?: Array<{ name: string; displayName?: string; supportedGenerationMethods?: string[] }>;
      };
      return { family: "gemini", models: (payload.models ?? [])
        .filter((m) => isGeminiLiveModel(m.name) && m.supportedGenerationMethods?.some((method) => /^bidiGenerateContent$/i.test(method)))
        .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName || m.name, vendor: "google", api: "gemini-live" })) };
    }
    const pluginId = source.slice(7);
    if (scope !== "realtime" && family(source) === "gemini") return { family: "gemini", models: [] };
    const methods = await bb.sdk.plugins.experimental_discoverRpc({ method: "models.list", signal });
    signal.throwIfAborted();
    if (!methods.some((entry) => entry.pluginId === pluginId && entry.method === "models.list")) return null;
    const result = await bb.sdk.plugins.callRpc({
      pluginId, method: "models.list", outputSchema: ProviderModelsOutput, signal,
      input: { scope: scope === "delegation" ? "chat" : scope,
        ...(scope !== "realtime" ? { vendor: "openai" } : {}), ...(refresh ? { refresh: true } : {}) },
    });
    signal.throwIfAborted();
    const declared = known.get(pluginId);
    const models = result.models.filter((m) => {
      if (scope === "realtime") {
        const kind = catalogFamily(m);
        return kind && (!declared || declared === "multi" || declared === kind);
      }
      if (m.vendor.toLowerCase() !== "openai" || isGeminiModel(m.id)) return false;
      return scope !== "delegation" || (isOpenAiDelegationModel(m.id) &&
        (!m.api || m.api === "openai-responses" || m.api === "openai-completions"));
    });
    if (scope === "realtime" && models.length && !known.has(pluginId)) {
      const families = new Set(models.map(catalogFamily));
      remember(pluginId, families.size === 1 ? catalogFamily(models[0]!)! : "multi");
    }
    return { ...result, models, ...(family(source) === "gemini" ? { family: "gemini" as const } : {}) };
  }

  async function list(mode: Mode, scope: Scope, refresh = false): Promise<Catalog> {
    const plugins = mode === "openai-api-key" || mode === "gemini-api-key" ? [] : await discover();
    const sources = candidates(mode, plugins);
    // Only skip absent keys. A missing or failed catalog is not permission
    // to send a request with a different provider's credentials.
    for (const source of sources) {
      try {
        const result = await bounded((signal) => catalog(source, scope, refresh, signal));
        if (result) return result;
        if (source.startsWith("plugin:")) break;
      } catch {
        throw new Error("Could not list voice models. Check your connection in Voice Mode settings.");
      }
    }
    if (plugins.length && sources.length) throw new Error("This connector has no model list. Leave the connection default selected.");
    throw new Error(mode.startsWith("plugin") ? "Enable your selected voice connector." :
      mode === "gemini-api-key" ? "Add a Gemini API key in Voice Mode settings." : SETUP_STEP);
  }
  return { discover, family, resolve, list };
}
