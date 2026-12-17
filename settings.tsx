// Voice Mode's settings page: three sections bb draws below the plugin's
// header (app.slots.settingsSection). bb renders each section's title;
// everything inside the card is ours, styled by the
// `.vm-settings-*` rules in app.css with bb's theme variables.
//
// The values live in the plugin's backend (see server.ts), so the page reads
// and writes them over rpc. Each API key only ever goes one way: the
// page can save or remove it, and learns just whether one is set.
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { type PluginSettingsSectionProps, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { ConnectionPluginList, MULTIPLE_PLUGINS_NOTE } from "./connection-plugins";
import { GEMINI_VOICES, SETUP_STEP, geminiLiveChoice, isGeminiLiveModel, isGeminiModel } from "./voice-options";
import type {
  VoiceModelOption,
  VoiceModelSelection,
  VoiceSettings,
  VoiceSettingsSnapshot,
  voiceModeRpcContract,
} from "./contract";

// The contract module is imported for its types only: it pulls in the schema
// library, which the page has no use for. test/settings.test.tsx checks these
// against the contract's own values.
export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2";
export const DEFAULT_TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";
export const MODEL_SETTINGS_CHANNEL = "voice-mode:model-settings";
export const CONNECTION_SETTINGS_CHANNEL = "voice-mode:connection-settings";
export const SETTINGS_CHANNEL = "voice-mode:settings";

type Option<T extends string> = { readonly value: T; readonly label: string };

export const VOICE_OPTIONS: ReadonlyArray<Option<VoiceSettings["voice"]>> = [
  { value: "marin", label: "Marin" },
  { value: "cedar", label: "Cedar" },
  { value: "alloy", label: "Alloy" },
  { value: "ash", label: "Ash" },
  { value: "ballad", label: "Ballad" },
  { value: "coral", label: "Coral" },
  { value: "echo", label: "Echo" },
  { value: "sage", label: "Sage" },
  { value: "shimmer", label: "Shimmer" },
  { value: "verse", label: "Verse" },
];

export const WIDGET_STYLE_OPTIONS: ReadonlyArray<Option<VoiceSettings["widgetStyle"]>> = [
  { value: "detailed", label: "Detailed" },
  { value: "compact", label: "Compact" },
];

export const MESSAGE_TEXT_OPTIONS: ReadonlyArray<Option<VoiceSettings["messageText"]>> = [
  { value: "verbatim", label: "Verbatim" },
  { value: "rewritten", label: "Rewritten" },
];

export const CONNECTION_OPTIONS: ReadonlyArray<Option<VoiceSettings["connection"]>> = [
  { value: "auto", label: "Automatic" },
  { value: "plugin", label: "Connection plugin only" },
  { value: "openai-api-key", label: "OpenAI API key" },
  { value: "gemini-api-key", label: "Gemini API key" },
];

const CONNECTION_DESCRIPTIONS: Record<VoiceSettings["connection"], string> = {
  auto: "Tries plugins in order, then saved OpenAI and Gemini keys. Only switches before audio starts.",
  plugin: "Uses only the first detected plugin. Never uses saved keys.",
  "openai-api-key": "Ignores connection plugins.",
  "gemini-api-key": "Audio goes directly to Google.",
};

const DEFAULT_SETTINGS: VoiceSettings = {
  connection: "auto",
  voice: "marin",
  widgetStyle: "detailed",
  messageText: "verbatim",
  prefixMessages: false,
};

const VENDOR_LABELS: Record<string, string> = {
  alibaba: "Qwen",
  amazon: "Amazon",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  google: "Google",
  groq: "Groq",
  meta: "Meta",
  minimax: "MiniMax",
  moonshot: "Moonshot",
  openai: "OpenAI",
  "openai-oss": "OpenAI OSS",
  qwen: "Qwen",
  xai: "xAI",
  zai: "Z.ai",
};

function vendorLabel(vendor: string): string {
  const known = VENDOR_LABELS[vendor.toLowerCase()];
  if (known) return known;
  return vendor ? vendor.charAt(0).toUpperCase() + vendor.slice(1) : "Other";
}

function modelLabel(model: VoiceModelOption): string {
  return model.name !== model.id ? `${model.name} (${model.id})` : model.id;
}

function groupByProvider(
  models: ReadonlyArray<VoiceModelOption>,
): Array<{ label: string; models: VoiceModelOption[] }> {
  const groups = new Map<string, VoiceModelOption[]>();
  for (const model of models) {
    const label = model.groupLabel?.trim() || vendorLabel(model.vendor);
    const bucket = groups.get(label);
    if (bucket) {
      bucket.push(model);
    } else {
      groups.set(label, [model]);
    }
  }
  return [...groups.entries()].map(([label, list]) => ({ label, models: list }));
}

function retainedLabel(model: string, loading: boolean, catalog: ScopeCatalogState): string {
  if (loading) return `${model} (loading catalog...)`;
  if (catalog.failed) return model;
  return catalog.latestModelsOnly ? `${model} (hidden by filter)` : `${model} (not in live catalog)`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Shared pieces: one card, one row shape, one set of controls.

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="vm-settings">
      <div className="vm-settings-card">{children}</div>
    </div>
  );
}

function Row({
  label,
  labelFor,
  labelId,
  description,
  notes,
  nested,
  wide,
  inline,
  children,
}: {
  label: string;
  /** The control this label names, when it is a native one. */
  labelFor?: string;
  labelId?: string;
  description?: ReactNode;
  /** Extra lines under the description: hints and complaints about this row's value. */
  notes?: ReactNode;
  /** Indented under a disclosure row. */
  nested?: boolean;
  /** Give the control more room than a select needs. */
  wide?: boolean;
  /** The control is a switch or one button: keep it beside the label at any width. */
  inline?: boolean;
  children: ReactNode;
}) {
  const controlId = labelFor ?? labelId;
  const className = [
    "vm-settings-row",
    nested && "vm-settings-row--nested",
    wide && "vm-settings-row--wide",
    inline && "vm-settings-row--inline",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={className}>
      <div className="vm-settings-row__text">
        {labelFor ? (
          <label id={labelId} htmlFor={labelFor} className="vm-settings-label">
            {label}
          </label>
        ) : (
          <span id={labelId} className="vm-settings-label">
            {label}
          </span>
        )}
        {description ? (
          <p className="vm-settings-desc" id={controlId ? `${controlId}-description` : undefined}>
            {description}
          </p>
        ) : null}
        {notes}
      </div>
      <div className="vm-settings-row__control">{children}</div>
    </div>
  );
}

function Select<T extends string>({
  id,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  value: T;
  options: ReadonlyArray<Option<T>>;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <span className="vm-settings-select">
      <select
        id={id}
        value={value}
        disabled={disabled}
        aria-describedby={`${id}-description`}
        onChange={(event) => {
          const next = options.find((option) => option.value === event.target.value);
          if (next) onChange(next.value);
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </span>
  );
}

function Switch({
  checked,
  disabled,
  labelledBy,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  labelledBy: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="vm-settings-switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={`${labelledBy}-description`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="vm-settings-switch__thumb" />
    </button>
  );
}

function Chevron() {
  return (
    <svg
      className="vm-settings-disclosure__chevron"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

/** A row that opens the rows below it. The caller renders those, right after, when `open`. */
function Disclosure({
  label,
  summary,
  open,
  controls,
  onToggle,
}: {
  label: string;
  /** What is inside, in a few words, while it is closed. */
  summary?: string;
  open: boolean;
  /** Id of the content this row opens. */
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="vm-settings-disclosure"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
    >
      <Chevron />
      <span className="vm-settings-disclosure__label">{label}</span>
      {summary && !open ? <span className="vm-settings-disclosure__summary">{summary}</span> : null}
    </button>
  );
}

function Message({ tone = "muted", children }: { tone?: "muted" | "error"; children: ReactNode }) {
  return (
    <p className={`vm-settings-message vm-settings-message--${tone}`} role={tone === "error" ? "alert" : undefined}>
      {children}
    </p>
  );
}

// ---------------------------------------------------------------------------
// The settings the first two sections share.

interface VoiceSettingsState {
  /** Null until the first read answers. */
  snapshot: VoiceSettingsSnapshot | null;
  loadError: string | null;
  saveError: string | null;
  saving: boolean;
  reload(): void;
  save(patch: Partial<VoiceSettings>): Promise<void>;
  /** Save a new API key, or remove the saved one with null. Resolves true when it worked. */
  saveApiKey(apiKey: string | null, gemini?: boolean): Promise<boolean>;
}

function useVoiceSettings(): VoiceSettingsState {
  const rpc = useRpc<typeof voiceModeRpcContract>();
  const [snapshot, setSnapshot] = useState<VoiceSettingsSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The latest read or write; an older one that answers late is dropped.
  const request = useRef(0);
  const writing = useRef(false);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await rpc.call("settings.get", null);
      if (id !== request.current) return;
      setSnapshot(next);
      setLoadError(null);
    } catch (error) {
      if (id === request.current) setLoadError(errorText(error));
    }
  }, [rpc]);

  useEffect(() => {
    void load();
  }, [load]);

  // Another window, the CLI, or the other section changed something.
  useRealtime(SETTINGS_CHANNEL, () => {
    void load();
  });

  const save = useCallback(
    async (patch: Partial<VoiceSettings>) => {
      if (writing.current) return;
      writing.current = true;
      const id = ++request.current;
      setSaving(true);
      setSaveError(null);
      // Show the choice at once; the answer below confirms or replaces it.
      setSnapshot((current) => (current ? { ...current, ...patch } : current));
      try {
        const saved = await rpc.call("settings.set", patch);
        if (id === request.current) setSnapshot(saved);
      } catch (error) {
        setSaveError(errorText(error));
        // Put back what is really saved.
        if (id === request.current) void load();
      } finally {
        writing.current = false;
        setSaving(false);
      }
    },
    [rpc, load],
  );

  const saveApiKey = useCallback(
    async (apiKey: string | null, gemini = false) => {
      if (writing.current) return false;
      writing.current = true;
      const id = ++request.current;
      setSaving(true);
      setSaveError(null);
      try {
        const result = gemini ? await rpc.call("geminiApiKey.set", { apiKey }) : await rpc.call("apiKey.set", { apiKey });
        if (id === request.current) {
          setSnapshot((current) => current ? {
            ...current, ...result,
            ...(apiKey && !current.connection.startsWith("plugin") ? { nextStep: undefined } : {}),
          } : current);
        }
        return true;
      } catch (error) {
        setSaveError(errorText(error));
        return false;
      } finally {
        writing.current = false;
        setSaving(false);
      }
    },
    [rpc],
  );

  return { snapshot, loadError, saveError, saving, reload: () => void load(), save, saveApiKey };
}

function SettingsErrors({ state }: { state: VoiceSettingsState }) {
  return (
    <>
      {state.loadError ? (
        <Message tone="error">
          Could not load your settings: {state.loadError}{" "}
          <button type="button" className="vm-settings-link" onClick={state.reload}>
            Try again
          </button>
        </Message>
      ) : null}
      {state.saveError ? <Message tone="error">{state.saveError}</Message> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Voice & behavior

export function VoiceBehaviorSettings(_props: PluginSettingsSectionProps) {
  const state = useVoiceSettings();
  const values = state.snapshot ?? DEFAULT_SETTINGS;
  const locked = state.snapshot === null || state.saving;
  const tagLabel = useId();
  const family = state.snapshot?.family;
  const unknownPlugin = !family && Boolean(state.snapshot && selectedPlugin(state.snapshot)) &&
    (values.connection === "auto" || values.connection.startsWith("plugin"));
  const showGemini = family === "gemini" || unknownPlugin || values.connection === "gemini-api-key";

  return (
    <Card>
      <SettingsErrors state={state} />
      {showGemini ? (
        <Row label="Gemini voice" labelFor="vm-gemini-voice" description="Reads Gemini Live replies aloud.">
          <Select id="vm-gemini-voice" value={values.geminiVoice ?? GEMINI_VOICES[0]}
            options={GEMINI_VOICES.map((value) => ({ value, label: value }))} disabled={locked}
            onChange={(geminiVoice) => void state.save({ geminiVoice })} />
        </Row>
      ) : null}
      {!showGemini || unknownPlugin ? (
        <Row label={unknownPlugin ? "OpenAI voice" : "Voice"} labelFor="vm-voice" description="Reads replies aloud.">
          <Select
            id="vm-voice"
            value={values.voice}
            options={VOICE_OPTIONS}
            disabled={locked}
            onChange={(voice) => void state.save({ voice })}
          />
        </Row>
      ) : null}
      <Row
        label="Sidebar widget"
        labelFor="vm-widget-style"
        description="Detailed shows the thread name. Compact hides it."
      >
        <Select
          id="vm-widget-style"
          value={values.widgetStyle}
          options={WIDGET_STYLE_OPTIONS}
          disabled={locked}
          onChange={(widgetStyle) => void state.save({ widgetStyle })}
        />
      </Row>
      <Row
        label="Messages to agent"
        labelFor="vm-message-text"
        description="Send the transcript or let the voice model rewrite it."
      >
        <Select
          id="vm-message-text"
          value={values.messageText}
          options={MESSAGE_TEXT_OPTIONS}
          disabled={locked}
          onChange={(messageText) => void state.save({ messageText })}
        />
      </Row>
      <Row
        label="Tag spoken messages"
        labelId={tagLabel}
        inline
        description="Add [Voice Mode] to the start of each spoken message."
      >
        <Switch
          checked={values.prefixMessages}
          disabled={locked}
          labelledBy={tagLabel}
          onChange={(prefixMessages) => void state.save({ prefixMessages })}
        />
      </Row>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Connection

type ConnectionStatus = { tone: "ok" | "warn"; label: string; detail: string };

function selectedPlugin({ connection, detectedPlugins }: VoiceSettingsSnapshot) {
  return connection.startsWith("plugin:")
    ? detectedPlugins.find((p) => `plugin:${p.pluginId}` === connection) : detectedPlugins[0];
}

function configured(snapshot: VoiceSettingsSnapshot) {
  const { connection, hasOpenaiApiKey, hasGeminiApiKey } = snapshot;
  if (connection === "openai-api-key") return hasOpenaiApiKey;
  if (connection === "gemini-api-key") return hasGeminiApiKey;
  return Boolean(selectedPlugin(snapshot) || (connection === "auto" && (hasOpenaiApiKey || hasGeminiApiKey)));
}

/** What a session would use right now, in a few words. */
export function connectionStatus(snapshot: VoiceSettingsSnapshot): ConnectionStatus {
  const { connection, detectedPlugins, hasOpenaiApiKey } = snapshot;
  const first = selectedPlugin(snapshot);
  if (snapshot.nextStep) return {
    tone: "warn", label: configured(snapshot) ? "Connection needs attention" : "Not configured", detail: snapshot.nextStep,
  };
  if ((connection === "auto" || connection.startsWith("plugin")) && first) {
    return { tone: "ok", label: `Plugin detected: ${first.pluginId}`,
      detail: connection === "auto" && detectedPlugins.length > 1 ? MULTIPLE_PLUGINS_NOTE : "" };
  }
  if ((connection === "auto" || connection === "openai-api-key") && hasOpenaiApiKey) {
    return { tone: "ok", label: "OpenAI API key configured", detail: "Audio goes directly to OpenAI." };
  }
  if ((connection === "auto" || connection === "gemini-api-key") && snapshot.hasGeminiApiKey) {
    return { tone: "ok", label: "Gemini API key configured", detail: "Audio goes directly to Google." };
  }
  return { tone: "warn", label: "Not configured", detail: connection.startsWith("plugin")
    ? "Enable a realtime connection plugin in bb settings."
    : connection === "openai-api-key" ? "Add an OpenAI API key in Voice Mode settings."
    : connection === "gemini-api-key" ? "Add a Gemini API key in Voice Mode settings." : SETUP_STEP };
}

/** How the API key shows for the current mode: in full, behind a row, as a leftover, or not at all. */
export function apiKeyDisclosure(snapshot: VoiceSettingsSnapshot): "open" | "collapsed" | "unused" | "hidden" {
  const { connection, detectedPlugins, hasOpenaiApiKey } = snapshot;
  if (connection === "gemini-api-key") return "hidden";
  if (connection.startsWith("plugin")) return hasOpenaiApiKey ? "unused" : "hidden";
  if (connection === "openai-api-key") return "open";
  return detectedPlugins.length === 0 || hasOpenaiApiKey ? "open" : "collapsed";
}

function ApiKeyRow({ state, snapshot, nested, gemini = false }: {
  state: VoiceSettingsState; snapshot: VoiceSettingsSnapshot; nested?: boolean; gemini?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const saved = gemini ? snapshot.hasGeminiApiKey : snapshot.hasOpenaiApiKey;
  const label = gemini ? "Gemini API key" : "OpenAI API key";
  const id = gemini ? "vm-gemini-api-key" : "vm-openai-api-key";
  const badge = saved ? <span className="vm-settings-badge">Saved on host</span> : null;

  if (snapshot.secretStorageMode === "legacy-settings") {
    return (
      <Row
        label={label}
        nested={nested}
        inline
        description="Set or clear the key in Configuration above."
      >
        {badge}
      </Row>
    );
  }

  const submit = async () => {
    const apiKey = draft.trim();
    if (!apiKey) return;
    if (await state.saveApiKey(apiKey, gemini)) setDraft("");
  };

  return (
    <Row
      label={label}
      labelFor={id}
      nested={nested}
      wide
      description={
        gemini ? "Stored on the bb host. Sent only to Google." : saved && snapshot.connection === "auto" && snapshot.detectedPlugins.length > 0
          ? "Fallback only. Audio goes directly to OpenAI if the plugin fails."
          : "Stored on the bb host. Sent only to OpenAI."
      }
      notes={badge ? <p className="vm-settings-note">{badge}</p> : null}
    >
      <form
        className="vm-settings-key"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          id={id}
          className="vm-settings-input"
          type="password"
          aria-describedby={`${id}-description`}
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "New key" : gemini ? "API key" : "sk-..."}
          value={draft}
          disabled={state.saving}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" className="vm-settings-btn vm-settings-btn--primary" disabled={state.saving || !draft.trim()}>
          {saved ? "Replace" : "Save"}
        </button>
        {saved ? (
          <button
            type="button"
            className="vm-settings-btn"
            disabled={state.saving}
            onClick={() => void state.saveApiKey(null, gemini)}
          >
            Remove
          </button>
        ) : null}
      </form>
    </Row>
  );
}

export function VoiceConnectionSettings(_props: PluginSettingsSectionProps) {
  const state = useVoiceSettings();
  const { snapshot } = state;
  // Null follows the default for the current state; a click pins it.
  const [keyOpen, setKeyOpen] = useState<boolean | null>(null);
  const [pluginsOpen, setPluginsOpen] = useState<boolean | null>(null);
  const keyPanel = useId();
  const pluginsPanel = useId();
  const geminiPanel = useId();
  const [geminiOpen, setGeminiOpen] = useState(false);

  if (!snapshot) {
    return (
      <Card>
        <SettingsErrors state={state} />
        {state.loadError ? null : <Message>Loading your connection...</Message>}
      </Card>
    );
  }

  const status = connectionStatus(snapshot);
  const keyMode = apiKeyDisclosure(snapshot);
  const showKeyRow = keyMode === "open" || (keyMode === "collapsed" && keyOpen === true);
  const showPlugins = snapshot.connection === "auto" || snapshot.connection.startsWith("plugin");
  const showGemini = snapshot.connection === "gemini-api-key" || (snapshot.connection === "auto" &&
    (snapshot.hasGeminiApiKey || !snapshot.detectedPlugins.length || geminiOpen));
  const options = [...CONNECTION_OPTIONS, ...snapshot.detectedPlugins.map(({ pluginId }) => ({
    value: `plugin:${pluginId}` as const, label: pluginId,
  }))];
  if (!options.some(({ value }) => value === snapshot.connection)) {
    options.push({ value: snapshot.connection, label: `${snapshot.connection.slice(7)} (unavailable)` });
  }
  const pluginsExpanded = pluginsOpen ?? (snapshot.connection === "plugin" && snapshot.detectedPlugins.length === 0);
  const canRemove = snapshot.secretStorageMode === "file";

  return (
    <Card>
      <div className="vm-settings-status" data-tone={status.tone} role="status">
        <span className="vm-settings-status__dot" aria-hidden="true" />
        <span className="vm-settings-status__label">{status.label}</span>
        {status.detail ? <span className="vm-settings-status__detail">{status.detail}</span> : null}
      </div>
      <SettingsErrors state={state} />

      <Row
        label="Connection mode"
        labelFor="vm-connection"
        description={CONNECTION_DESCRIPTIONS[snapshot.connection] ?? "Uses only this plugin, even if it fails."}
      >
        <Select
          id="vm-connection"
          value={snapshot.connection}
          disabled={state.saving}
          options={options}
          onChange={(connection) => void state.save({ connection })}
        />
      </Row>

      {keyMode === "collapsed" ? (
        <Disclosure
          label="Add fallback OpenAI API key"
          open={keyOpen === true}
          controls={keyPanel}
          onToggle={() => setKeyOpen((open) => open !== true)}
        />
      ) : null}
      {showKeyRow ? (
        <div id={keyPanel} className="vm-settings-group">
          <ApiKeyRow state={state} snapshot={snapshot} nested={keyMode === "collapsed"} />
        </div>
      ) : null}
      {keyMode === "unused" ? (
        <Row
          label="Saved OpenAI API key"
          description={canRemove ? "Unused in plugin-only mode." : "Unused in plugin-only mode. Remove it in Configuration above."}
          inline
        >
          {canRemove ? (
            <button
              type="button"
              className="vm-settings-btn"
              disabled={state.saving}
              onClick={() => void state.saveApiKey(null)}
            >
              Remove
            </button>
          ) : null}
        </Row>
      ) : null}

      {snapshot.connection === "auto" && snapshot.detectedPlugins.length && !snapshot.hasGeminiApiKey ? (
        <Disclosure label="Add fallback Gemini API key" open={geminiOpen} controls={geminiPanel}
          onToggle={() => setGeminiOpen(!geminiOpen)} />
      ) : null}
      {showGemini ? (
        <div id={geminiPanel} className="vm-settings-group">
          <ApiKeyRow state={state} snapshot={snapshot} gemini
            nested={snapshot.connection === "auto" && Boolean(snapshot.detectedPlugins.length) && !snapshot.hasGeminiApiKey} />
        </div>
      ) : null}
      {snapshot.connection.startsWith("plugin") && snapshot.hasGeminiApiKey ? (
        <Row label="Saved Gemini API key" inline description={canRemove ? "Unused in plugin-only mode." : "Remove it in Configuration above."}>
          {canRemove ? <button type="button" className="vm-settings-btn" disabled={state.saving}
            onClick={() => void state.saveApiKey(null, true)}>Remove</button> : null}
        </Row>
      ) : null}
      {showPlugins ? (
        <Disclosure
          label="Browse connection plugins"
          open={pluginsExpanded}
          controls={pluginsPanel}
          onToggle={() => setPluginsOpen(!pluginsExpanded)}
        />
      ) : null}
      {showPlugins && pluginsExpanded ? <ConnectionPluginList id={pluginsPanel} /> : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Models

interface ScopeCatalogState {
  models: VoiceModelOption[];
  latestModelsOnly: boolean;
  /** A failed request leaves any cached options usable, but cannot prove a model is missing. */
  failed?: boolean;
}

const EMPTY_CATALOG: ScopeCatalogState = {
  models: [],
  latestModelsOnly: false,
};

/** Whether a saved model is in the list on screen, and how to say so when it is not. */
function modelPresence(value: string, catalog: ScopeCatalogState, loading: boolean, hasEmptyOption: boolean) {
  const listed = (!value && hasEmptyOption) || catalog.models.some((model) => model.id === value);
  const missing = Boolean(value) && !loading && !catalog.failed && !listed;
  return {
    listed,
    /** Hidden by the provider's "Latest models only" filter: it still works. */
    filtered: missing && catalog.latestModelsOnly,
    /** Not offered at all: the next session may fail. */
    unavailable: missing && !catalog.latestModelsOnly,
  };
}

export function VoiceModelSelectRow({
  id,
  label,
  description,
  hint,
  value,
  catalog,
  loading,
  disabled,
  nested,
  emptyOptionLabel,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  /** A quiet line about when this picker applies. */
  hint?: string;
  value: string;
  catalog: ScopeCatalogState;
  loading: boolean;
  disabled: boolean;
  nested?: boolean;
  emptyOptionLabel?: string;
  onChange: (next: string) => void;
}) {
  const groups = useMemo(() => groupByProvider(catalog.models), [catalog.models]);
  const presence = modelPresence(value, catalog, loading, Boolean(emptyOptionLabel));

  return (
    <Row
      label={label}
      labelFor={id}
      description={description}
      nested={nested}
      notes={
        <>
          {hint ? <p className="vm-settings-note">{hint}</p> : null}
          {presence.filtered ? (
            <p className="vm-settings-note">
              "{value}" is hidden by Latest models only. It continues to work until you pick another model.
            </p>
          ) : null}
          {presence.unavailable ? (
            <p className="vm-settings-note vm-settings-note--error">
              Selected model "{value}" is not in the live catalog. Refresh or pick another.
            </p>
          ) : null}
        </>
      }
    >
      <span className="vm-settings-select">
        <select
          id={id}
          value={value}
          disabled={disabled}
          aria-describedby={`${id}-description`}
          onChange={(event) => onChange(event.target.value)}
        >
          {emptyOptionLabel ? <option value="">{emptyOptionLabel}</option> : null}
          {value && !presence.listed ? (
            <option value={value}>{retainedLabel(value, loading, catalog)}</option>
          ) : null}
          {groups.length === 1
            ? groups[0]!.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {modelLabel(model)}
                </option>
              ))
            : groups.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {modelLabel(model)}
                    </option>
                  ))}
                </optgroup>
              ))}
        </select>
      </span>
    </Row>
  );
}

export function VoiceModeModelSettings(_props: PluginSettingsSectionProps) {
  const rpc = useRpc<typeof voiceModeRpcContract>();
  const [selection, setSelection] = useState<VoiceModelSelection | null>(null);
  const [family, setFamily] = useState<"gemini" | "openai" | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [realtimeCatalog, setRealtimeCatalog] = useState<ScopeCatalogState>(EMPTY_CATALOG);
  const [transcribeCatalog, setTranscribeCatalog] = useState<ScopeCatalogState>(EMPTY_CATALOG);
  const [delegationCatalog, setDelegationCatalog] = useState<ScopeCatalogState>(EMPTY_CATALOG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Kept apart: each has its own cause and its own way back, and a list that
  // loads fine must not hide that the saved choices did not.
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The latest request of each kind; an older one that answers late is dropped.
  const selectionRequest = useRef(0);
  const catalogRequest = useRef(0);
  const selectionLoaded = useRef(false);
  selectionLoaded.current = selection !== null;
  // Null follows what the saved choices call for; a click pins it.
  const [advancedPinned, setAdvancedPinned] = useState<boolean | null>(null);
  const advancedPanel = useId();

  const loadSelection = useCallback(async () => {
    const request = ++selectionRequest.current;
    try {
      const next = await rpc.call("modelSettings.get", null);
      if (request !== selectionRequest.current) return;
      setSelection(next);
      setSelectionError(null);
    } catch (err) {
      if (request === selectionRequest.current) setSelectionError(errorText(err));
    }
  }, [rpc]);

  const loadModels = useCallback(
    async (refresh = false) => {
      const request = ++catalogRequest.current;
      setLoading(true);
      setCatalogError(null);
      try {
        const [rt, stt, delegation] = await Promise.allSettled([
          rpc.call("models.list", { scope: "realtime", refresh }),
          rpc.call("models.list", { scope: "transcription", refresh }),
          rpc.call("models.list", { scope: "delegation", refresh }),
        ]);
        // A newer load (Refresh, or the connection changed) owns the lists now.
        if (request !== catalogRequest.current) return;
        const errors: string[] = [];
        if (rt.status === "fulfilled") {
          setNeedsSetup(false);
          setFamily(rt.value.family === "gemini" ? "gemini" : "openai");
          setRealtimeCatalog({ models: rt.value.models, latestModelsOnly: Boolean(rt.value.latestModelsOnly) });
        } else {
          setRealtimeCatalog((prev) => ({ ...prev, failed: true }));
          errors.push(errorText(rt.reason));
          // Resolve setup before exposing errors or controls for a guessed provider.
          try {
            const snapshot = await rpc.call("settings.get", null);
            if (request !== catalogRequest.current) return;
            setNeedsSetup(!configured(snapshot));
            setFamily(snapshot.family ?? (snapshot.connection === "gemini-api-key" ? "gemini" :
              snapshot.connection === "openai-api-key" ? "openai" : null));
          } catch {
            if (request !== catalogRequest.current) return;
            setFamily(null);
          }
        }
        if (stt.status === "fulfilled") {
          setTranscribeCatalog({ models: stt.value.models, latestModelsOnly: Boolean(stt.value.latestModelsOnly) });
        } else {
          setTranscribeCatalog((prev) => ({ ...prev, failed: true }));
          errors.push(errorText(stt.reason));
        }
        if (delegation.status === "fulfilled") {
          setDelegationCatalog({
            models: delegation.value.models,
            latestModelsOnly: Boolean(delegation.value.latestModelsOnly),
          });
        } else {
          setDelegationCatalog((prev) => ({ ...prev, failed: true }));
          errors.push(errorText(delegation.reason));
        }
        if (errors.length) {
          setCatalogError([...new Set(errors)].join(" "));
        }
      } finally {
        if (request === catalogRequest.current) setLoading(false);
      }
    },
    [rpc],
  );

  /** Load the lists again, and the saved choices too if they never arrived. */
  const reload = useCallback(
    (refresh: boolean) => {
      if (!selectionLoaded.current) void loadSelection();
      void loadModels(refresh);
    },
    [loadSelection, loadModels],
  );

  useEffect(() => {
    void loadSelection();
    void loadModels(false);
  }, [loadSelection, loadModels]);

  // The lists come from whatever the connection mode and the API key reach,
  // so a change to either makes the ones on screen (and their errors) stale.
  // The backend says when that happens; the key itself never reaches the page.
  useRealtime(CONNECTION_SETTINGS_CHANNEL, () => {
    setRealtimeCatalog(EMPTY_CATALOG);
    setTranscribeCatalog(EMPTY_CATALOG);
    setDelegationCatalog(EMPTY_CATALOG);
    setFamily(null);
    setSaveError(null);
    setNeedsSetup(false);
    reload(false);
  });

  useRealtime(MODEL_SETTINGS_CHANNEL, () => {
    void loadSelection();
  });

  const save = useCallback(
    async (patch: Partial<VoiceModelSelection>) => {
      setSaving(true);
      setSaveError(null);
      try {
        const saved = await rpc.call("modelSettings.set", patch);
        // Newer than any read still in flight.
        selectionRequest.current += 1;
        setSelection(saved);
        setSelectionError(null);
      } catch (err) {
        setSaveError(errorText(err));
      } finally {
        setSaving(false);
      }
    },
    [rpc],
  );

  const current = selection ?? {
    realtimeModel: "",
    transcribeModel: DEFAULT_TRANSCRIBE_MODEL,
    delegationModel: "",
  };
  const locked = selection === null || saving;

  // The two overrides most people never touch stay folded away, unless one is
  // set or points at a model the connection no longer offers.
  const overrides = [
    current.transcribeModel !== DEFAULT_TRANSCRIBE_MODEL ? `Transcription: ${current.transcribeModel}` : null,
    current.delegationModel ? `Delegation: ${current.delegationModel}` : null,
  ].filter((entry): entry is string => entry !== null);
  const advancedNeedsAttention =
    selection !== null &&
    (modelPresence(current.transcribeModel, transcribeCatalog, loading, false).unavailable ||
      modelPresence(current.delegationModel, delegationCatalog, loading, true).unavailable);
  const advancedCalledFor = overrides.length > 0 || advancedNeedsAttention;
  // A reason to open that appears later opens it again, even after a click closed it.
  useEffect(() => {
    if (advancedCalledFor) setAdvancedPinned(null);
  }, [advancedCalledFor]);
  const advancedOpen = advancedPinned ?? advancedCalledFor;
  const geminiModels = realtimeCatalog.models.filter((m) => isGeminiLiveModel(m.id));
  const openaiModels = realtimeCatalog.models.filter((m) => !isGeminiModel(m.id));
  if (needsSetup) return <Card><Message>Model choices appear after setup.</Message></Card>;

  return (
    <Card>
      <div className="vm-settings-toolbar">
        <p className="vm-settings-toolbar__caption">
          {loading
            ? "Loading live models..."
            : catalogError
              ? "Could not load all model lists."
              : "Live models from your connection."}
        </p>
        <button type="button" className="vm-settings-btn" disabled={loading} onClick={() => reload(true)}>
          Refresh
        </button>
      </div>

      {selectionError ? (
        <Message tone="error">
          Could not load your model choices, so the pickers are locked: {selectionError} Refresh to try again.
        </Message>
      ) : null}
      {catalogError ? <Message tone="error">{catalogError}</Message> : null}
      {saveError ? <Message tone="error">{saveError}</Message> : null}

      {geminiModels.length || (family === "gemini" && current.geminiModel) ? (
        <VoiceModelSelectRow id="vm-gemini-model" label="Gemini Live model"
          description="Uses Gemini’s built-in transcription." value={geminiLiveChoice(current.geminiModel)}
          catalog={{ ...realtimeCatalog, models: geminiModels }} loading={loading} disabled={locked}
          emptyOptionLabel="Connection default" onChange={(geminiModel) => void save({ geminiModel })} />
      ) : null}
      {family === "openai" ? (
        <>
          <VoiceModelSelectRow
            id="vm-realtime-model"
            label="Realtime voice model"
            description="Overrides the connection plugin default when supported."
            value={current.realtimeModel}
            catalog={{ ...realtimeCatalog, models: openaiModels }}
            loading={loading}
            disabled={locked}
            emptyOptionLabel="Connection default"
            onChange={(realtimeModel) => void save({ realtimeModel })}
          />

          <Disclosure
            label="Advanced model overrides"
            summary={overrides.length > 0 ? overrides.join(" · ") : "Using defaults"}
            open={advancedOpen}
            controls={advancedPanel}
            onToggle={() => setAdvancedPinned(!advancedOpen)}
          />
          {advancedOpen ? (
            <div id={advancedPanel} className="vm-settings-group">
              <VoiceModelSelectRow
                id="vm-transcribe-model"
                label="Input transcription model"
                description="Converts speech to text in GPT-Realtime sessions."
                hint={/^gpt-live/i.test(current.realtimeModel) ? "Ignored by GPT-Live models." : undefined}
                value={current.transcribeModel}
                catalog={transcribeCatalog}
                loading={loading}
                disabled={locked}
                nested
                onChange={(transcribeModel) => void save({ transcribeModel })}
              />
              <VoiceModelSelectRow
                id="vm-delegation-model"
                label="Delegation backend model"
                description="Calls agent tools for GPT-Live."
                hint={/^gpt-realtime/i.test(current.realtimeModel) ? "Only used by GPT-Live models." : undefined}
                value={current.delegationModel}
                catalog={delegationCatalog}
                loading={loading}
                disabled={locked}
                nested
                emptyOptionLabel="Auto (fastest OpenAI model)"
                onChange={(delegationModel) => void save({ delegationModel })}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
