// Where Voice Mode keeps its settings: plugin storage for the plain ones, a
// 0600 file for the OpenAI API key, and nothing in bb's Configuration form once
// the values an older version saved there have moved.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";

const SECRET = "sk-legacy-secret-123";
const SETTINGS_CHANNEL = "voice-mode:settings";
const CONNECTION_CHANNEL = "voice-mode:connection-settings";
const DEFAULTS = {
  connection: "auto",
  voice: "marin",
  widgetStyle: "detailed",
  messageText: "verbatim",
  prefixMessages: false,
};
const LEGACY = {
  connection: "openai-api-key",
  openaiApiKey: SECRET,
  voice: "cedar",
  widgetStyle: "compact",
  messageText: "rewritten",
  prefixMessages: true,
};

type Host = ReturnType<typeof createFakePluginHost>;
type Harness = Host["harness"];

let directory: string;
const keyFile = () => join(directory, "openai-api-key");
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "voice-mode-files-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** A bb 0.52 host: the plugin has a directory of its own. */
function withDirectory(bb: BbPluginApi): BbPluginApi {
  (bb.storage as { experimental_directory?: () => string }).experimental_directory = () => directory;
  return bb;
}
const modernPlugin = (bb: BbPluginApi) => plugin(withDirectory(bb));

function fakeHost(settings: Record<string, string | boolean> = {}, plugins: string[] = []): Host {
  return createFakePluginHost({
    pluginId: "voice-mode",
    settings,
    sdk: {
      plugins: {
        experimental_discoverRpc: async ({ method }: { method: string }) =>
          method === "realtimeConnection" ? [...plugins, "voice-mode"].map((pluginId) => ({ pluginId, method })) : [],
      },
    } as never,
  });
}

async function modernHost(settings: Record<string, string | boolean> = {}, plugins: string[] = []) {
  const host = fakeHost(settings, plugins);
  await modernPlugin(host.bb);
  return host;
}

async function legacyHost(settings: Record<string, string | boolean> = {}) {
  const host = fakeHost(settings);
  await plugin(host.bb);
  return host;
}

/** What bb's own settings store still holds for the key, read the way a plugin would. */
async function storedLegacyKey(harness: Harness): Promise<string | undefined> {
  let value: string | undefined;
  const probe = await harness.lifecycle.reload(async (bb) => {
    value = (await bb.settings.define({ openaiApiKey: { type: "string", label: "OpenAI API key", secret: true } }).get())
      .openaiApiKey;
  });
  await probe.harness.lifecycle.dispose();
  return value;
}

const kvDump = async (bb: BbPluginApi) => {
  const rows: Record<string, unknown> = {};
  for (const key of await bb.storage.kv.list()) rows[key] = await bb.storage.kv.get(key);
  return JSON.stringify(rows);
};
const signals = (harness: Harness, channel: string) => harness.realtimeSignals.filter((signal) => signal.channel === channel);
const descriptors = (harness: Harness) => Object.keys(harness.registrations.settingsDescriptors).sort();

describe("startup migration on a host with a plugin directory", () => {
  it("moves every legacy field into plugin storage and the key into a 0600 file", async () => {
    const { bb, harness } = await modernHost(LEGACY);
    const { openaiApiKey: _key, ...plain } = LEGACY;
    expect(await bb.storage.kv.get("voiceSettings")).toEqual(plain);
    expect(await bb.storage.kv.get("voiceSettings:legacy-settings-migrated")).toBe(true);
    expect(readFileSync(keyFile(), "utf8")).toBe(SECRET);
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(await harness.callRpc("settings.get", null)).toEqual({
      ...plain,
      family: "openai",
      hasGeminiApiKey: false,
      hasOpenaiApiKey: true,
      secretStorageMode: "file",
      detectedPlugins: [],
    });
    expect(await storedLegacyKey(harness)).toBeUndefined();
  });

  it("never writes the key to kv, an rpc answer or a realtime payload", async () => {
    const { bb, harness } = await modernHost(LEGACY);
    await harness.callRpc("settings.set", { voice: "ash" });
    await harness.callRpc("apiKey.set", { apiKey: "sk-another-secret" });
    const answers = JSON.stringify([
      await harness.callRpc("settings.get", null),
      await harness.callRpc("settings.set", { connection: "auto" }),
      await harness.callRpc("apiKey.set", { apiKey: "sk-third-secret" }),
      await harness.callRpc("modelSettings.get", null),
    ]);
    for (const haystack of [await kvDump(bb), answers, JSON.stringify(harness.realtimeSignals)]) {
      expect(haystack).not.toContain("sk-");
    }
  });

  it("migrates the legacy realtime model on the same load", async () => {
    const { bb, harness } = await modernHost({ ...LEGACY, model: "gpt-realtime-mini" });
    expect(await bb.storage.kv.get("modelSelection")).toEqual({ realtimeModel: "gpt-realtime-mini" });
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject({ realtimeModel: "gpt-realtime-mini" });
  });

  it("uses the defaults, and writes no key file, when nothing was saved", async () => {
    const { bb, harness } = await modernHost();
    expect(await bb.storage.kv.get("voiceSettings")).toEqual(DEFAULTS);
    expect(existsSync(keyFile())).toBe(false);
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ ...DEFAULTS, hasOpenaiApiKey: false });
  });

  it("declares nothing in bb's Configuration form on the next load, and keeps every value", async () => {
    const first = await modernHost(LEGACY);
    expect(descriptors(first.harness)).toEqual([
      "connection",
      "geminiApiKey",
      "messageText",
      "model",
      "openaiApiKey",
      "prefixMessages",
      "voice",
      "widgetStyle",
    ]);
    const second = await first.harness.lifecycle.reload(modernPlugin);
    expect(descriptors(second.harness)).toEqual([]);
    const { openaiApiKey: _key, ...plain } = LEGACY;
    expect(await second.harness.callRpc("settings.get", null)).toMatchObject({ ...plain, hasOpenaiApiKey: true });
    expect(readFileSync(keyFile(), "utf8")).toBe(SECRET);
  });

  it("keeps edits to migrated settings, models and the replacement key across reload", async () => {
    const { harness } = await modernHost(LEGACY);
    const settings = { ...DEFAULTS, voice: "sage" };
    const models = { realtimeModel: "gpt-live-1", transcribeModel: "gpt-4o-transcribe", delegationModel: "gpt-5-mini" };
    await harness.callRpc("settings.set", settings);
    await harness.callRpc("modelSettings.set", models);
    await harness.callRpc("apiKey.set", { apiKey: "sk-replaced" });
    const next = await harness.lifecycle.reload(modernPlugin);
    expect(await next.harness.callRpc("settings.get", null)).toMatchObject({ ...settings, hasOpenaiApiKey: true });
    expect(await next.harness.callRpc("modelSettings.get", null)).toEqual(models);
    expect(readFileSync(keyFile(), "utf8")).toBe("sk-replaced");
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(await kvDump(next.bb)).not.toContain("sk-");
  });

  it("follows the old form while it is still on screen, during the load that migrates", async () => {
    const { harness } = await modernHost();
    await harness.setSettings({ voice: "sage", connection: "plugin" });
    await flush();
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ voice: "sage", connection: "plugin" });
    expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(1);
    expect(signals(harness, CONNECTION_CHANNEL)).toHaveLength(1);

    await harness.setSettings({ openaiApiKey: "  sk-typed-into-old-form  " });
    // Announced once the file is written; the old field is cleared right after.
    await vi.waitFor(() => expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(2));
    await flush();
    expect(readFileSync(keyFile(), "utf8")).toBe("sk-typed-into-old-form");
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(await storedLegacyKey(harness)).toBeUndefined();
  });

  it("keeps a stored value over the old form's when a migration was cut short", async () => {
    const host = fakeHost(LEGACY);
    await host.bb.storage.kv.set("voiceSettings", { voice: "echo" });
    await modernPlugin(host.bb);
    expect(await host.harness.callRpc("settings.get", null)).toMatchObject({ voice: "echo", widgetStyle: "compact" });
  });

  it("falls back to a default for a stored value that is no longer valid", async () => {
    const host = fakeHost();
    await host.bb.storage.kv.set("voiceSettings:legacy-settings-migrated", true);
    await host.bb.storage.kv.set("voiceSettings", { voice: "nobody", widgetStyle: "compact", prefixMessages: "yes" });
    await modernPlugin(host.bb);
    expect(await host.harness.callRpc("settings.get", null)).toMatchObject({ ...DEFAULTS, widgetStyle: "compact" });
  });

  it("keeps using the key where it is when the file cannot be written, and tries again next load", async () => {
    const host = fakeHost(LEGACY);
    // A file where the plugin's directory should be: nothing can be written inside it.
    const blocked = join(directory, "not-a-directory");
    writeFileSync(blocked, "");
    (host.bb.storage as { experimental_directory?: () => string }).experimental_directory = () => blocked;
    await plugin(host.bb);
    expect(await host.harness.callRpc("settings.get", null)).toMatchObject({ hasOpenaiApiKey: true });
    expect(await host.bb.storage.kv.get("voiceSettings:secret-in-file")).toBeUndefined();
    expect(await kvDump(host.bb)).not.toContain("sk-");

    const next = await host.harness.lifecycle.reload(modernPlugin);
    expect(readFileSync(keyFile(), "utf8")).toBe(SECRET);
    expect(await next.bb.storage.kv.get("voiceSettings:secret-in-file")).toBe(true);
    expect(await storedLegacyKey(next.harness)).toBeUndefined();
  });
});

describe("a host without a plugin directory", () => {
  it("moves the plain fields, and leaves the key in bb's secret setting", async () => {
    const { bb, harness } = await legacyHost(LEGACY);
    const { openaiApiKey: _key, ...plain } = LEGACY;
    expect(await bb.storage.kv.get("voiceSettings")).toEqual(plain);
    expect(await kvDump(bb)).not.toContain("sk-");
    expect(await harness.callRpc("settings.get", null)).toEqual({
      ...plain,
      family: "openai",
      hasGeminiApiKey: false,
      hasOpenaiApiKey: true,
      secretStorageMode: "legacy-settings",
      detectedPlugins: [],
    });
    expect(await storedLegacyKey(harness)).toBe(SECRET);
  });

  it("declares only the key on the next load", async () => {
    const first = await legacyHost(LEGACY);
    const second = await first.harness.lifecycle.reload(plugin);
    expect(descriptors(second.harness)).toEqual(["geminiApiKey", "openaiApiKey"]);
    expect(await second.harness.callRpc("settings.get", null)).toMatchObject({ voice: "cedar", hasOpenaiApiKey: true });
    await second.harness.setSettings({ openaiApiKey: null });
    expect(await second.harness.callRpc("settings.get", null)).toMatchObject({ hasOpenaiApiKey: false });
    expect(signals(second.harness, SETTINGS_CHANNEL)).toHaveLength(1);
    expect(signals(second.harness, CONNECTION_CHANNEL)).toHaveLength(1);
  });

  it("refuses apiKey.set instead of putting the key anywhere else", async () => {
    const { bb, harness } = await legacyHost();
    await expect(harness.callRpc("apiKey.set", { apiKey: "sk-new" })).rejects.toThrow(/Configuration field/);
    expect(await kvDump(bb)).not.toContain("sk-");
    expect(existsSync(keyFile())).toBe(false);
  });

  it("moves the key into the file once the host gains a plugin directory", async () => {
    const first = await legacyHost(LEGACY);
    const second = await first.harness.lifecycle.reload(plugin);
    const upgraded = await second.harness.lifecycle.reload(modernPlugin);
    expect(descriptors(upgraded.harness)).toEqual(["geminiApiKey", "openaiApiKey"]);
    expect(readFileSync(keyFile(), "utf8")).toBe(SECRET);
    expect(await upgraded.harness.callRpc("settings.get", null)).toMatchObject({
      hasOpenaiApiKey: true,
      secretStorageMode: "file",
    });
    const settled = await upgraded.harness.lifecycle.reload(modernPlugin);
    expect(descriptors(settled.harness)).toEqual([]);
    expect(await settled.harness.callRpc("settings.get", null)).toMatchObject({ hasOpenaiApiKey: true });
    // Reloads the host to read bb's store, so it goes last.
    expect(await storedLegacyKey(settled.harness)).toBeUndefined();
  });
});

describe("settings rpcs", () => {
  it("lists the connection plugins it discovers, without itself", async () => {
    const { harness } = await modernHost({}, ["proxy-ai", "realtime-gateway", "proxy-ai"]);
    expect(await harness.callRpc("settings.get", null)).toMatchObject({
      detectedPlugins: [{ pluginId: "proxy-ai" }, { pluginId: "realtime-gateway" }],
    });
  });

  it("saves a partial change, answers with the new snapshot, and says so on the settings channel", async () => {
    const { bb, harness } = await modernHost();
    const saved = await harness.callRpc("settings.set", { voice: "verse", prefixMessages: true });
    expect(saved).toMatchObject({ ...DEFAULTS, voice: "verse", prefixMessages: true, hasOpenaiApiKey: false });
    expect(await bb.storage.kv.get("voiceSettings")).toEqual({ ...DEFAULTS, voice: "verse", prefixMessages: true });
    expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(1);
    expect(signals(harness, CONNECTION_CHANNEL)).toHaveLength(0);
  });

  it("signals the model lists only when the connection changes", async () => {
    const { harness } = await modernHost();
    await harness.callRpc("settings.set", { connection: "plugin" });
    expect(signals(harness, CONNECTION_CHANNEL)).toHaveLength(1);
    await harness.callRpc("settings.set", { connection: "plugin", widgetStyle: "compact" });
    expect(signals(harness, CONNECTION_CHANNEL)).toHaveLength(1);
    expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(2);
  });

  it("keeps every change when two saves overlap", async () => {
    const { harness } = await modernHost();
    await Promise.all([
      harness.callRpc("settings.set", { voice: "coral" }),
      harness.callRpc("settings.set", { messageText: "rewritten" }),
    ]);
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ voice: "coral", messageText: "rewritten" });
  });

  it.each([
    ["an unknown voice", { voice: "nobody" }],
    ["an unknown key", { model: "gpt-realtime" }],
    ["the API key", { openaiApiKey: "sk-nope" }],
    ["a string for a toggle", { prefixMessages: "true" }],
  ])("rejects %s", async (_name, patch) => {
    const { bb, harness } = await modernHost();
    await expect(harness.callRpc("settings.set", patch)).rejects.toThrow();
    expect(await bb.storage.kv.get("voiceSettings")).toEqual(DEFAULTS);
  });

  it("saves a trimmed key to a 0600 file and removes the file for null or an empty key", async () => {
    const { harness } = await modernHost();
    expect(await harness.callRpc("apiKey.set", { apiKey: "  sk-fresh-key\n" })).toEqual({ hasOpenaiApiKey: true });
    expect(readFileSync(keyFile(), "utf8")).toBe("sk-fresh-key");
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(1);
    expect(signals(harness, CONNECTION_CHANNEL)).toHaveLength(1);

    expect(await harness.callRpc("apiKey.set", { apiKey: "   " })).toEqual({ hasOpenaiApiKey: false });
    expect(existsSync(keyFile())).toBe(false);
    // Removing a key that is already gone is not an error.
    expect(await harness.callRpc("apiKey.set", { apiKey: null })).toEqual({ hasOpenaiApiKey: false });
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ hasOpenaiApiKey: false });
  });

  it("tightens the mode of a key file that was left readable", async () => {
    const { harness } = await modernHost();
    writeFileSync(keyFile(), "sk-old", { mode: 0o644 });
    await harness.callRpc("apiKey.set", { apiKey: "sk-new" });
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
  });

  it("rejects an apiKey.set with anything beside the key", async () => {
    const { harness } = await modernHost();
    await expect(harness.callRpc("apiKey.set", { apiKey: "sk-x", voice: "ash" })).rejects.toThrow();
    await expect(harness.callRpc("apiKey.set", {})).rejects.toThrow();
  });
});

describe("bb voice-mode config", () => {
  const run = async (harness: Harness, ...argv: string[]) => harness.runCli(argv);
  const json = async (harness: Harness, ...argv: string[]) =>
    JSON.parse((await harness.runCli([...argv, "--json"])).stdout) as Record<string, unknown>;

  it("registers the command", async () => {
    const { harness } = await modernHost();
    expect(harness.registrations.cli?.name).toBe("voice-mode");
    expect(harness.registrations.cli?.commands?.map((command) => command.name)).toEqual(["config", "config-set", "config-unset"]);
  });

  it("shows every setting and the models, and only whether a key is set", async () => {
    const { harness } = await modernHost(LEGACY, ["proxy-ai"]);
    expect(await json(harness, "config")).toEqual({
      connection: "openai-api-key",
      voice: "cedar",
      widgetStyle: "compact",
      messageText: "rewritten",
      prefixMessages: true,
      realtimeModel: "",
      transcribeModel: "gpt-4o-mini-transcribe",
      delegationModel: "",
      openaiApiKey: "set",
      connectionPlugins: ["proxy-ai"],
      geminiVoice: "Kore",
      geminiApiKey: "not set",
      geminiModel: "",
    });
    const text = await run(harness, "config");
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toMatch(/^voice\s+cedar$/m);
    expect(text.stdout).toMatch(/^openaiApiKey\s+set$/m);
    expect(text.stdout).toMatch(/^realtimeModel\s+\(connection default\)$/m);
    expect(text.stdout).toMatch(/^connectionPlugins\s+proxy-ai$/m);
    expect(text.stdout + text.stderr).not.toContain("sk-");
  });

  it("sets each plain setting and model", async () => {
    const { harness } = await modernHost();
    for (const [key, value] of [
      ["connection", "plugin"],
      ["voice", "shimmer"],
      ["widgetStyle", "compact"],
      ["messageText", "rewritten"],
      ["prefixMessages", "true"],
      ["realtimeModel", "gpt-realtime-mini"],
      ["transcribeModel", "gpt-transcribe"],
      ["delegationModel", "gpt-5-mini"],
    ]) {
      const result = await run(harness, "config", "set", key!, value!);
      expect(result).toMatchObject({ exitCode: 0, stdout: `Set ${key} to ${value}.\n` });
    }
    expect(await json(harness, "config")).toMatchObject({
      connection: "plugin",
      voice: "shimmer",
      widgetStyle: "compact",
      messageText: "rewritten",
      prefixMessages: true,
      realtimeModel: "gpt-realtime-mini",
      transcribeModel: "gpt-transcribe",
      delegationModel: "gpt-5-mini",
    });
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ voice: "shimmer", prefixMessages: true });
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject({ delegationModel: "gpt-5-mini" });
    expect(signals(harness, SETTINGS_CHANNEL)).toHaveLength(5);
  });

  it("saves the key without echoing it, from an argument or --value", async () => {
    const { bb, harness } = await modernHost();
    const fromArgument = await run(harness, "config", "set", "openaiApiKey", "sk-from-argument");
    expect(fromArgument).toMatchObject({ exitCode: 0, stdout: "Saved the OpenAI API key.\n" });
    expect(readFileSync(keyFile(), "utf8")).toBe("sk-from-argument");
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);

    // What the bb CLI turns `--value-stdin` into.
    const fromStdin = await run(harness, "config", "set", "openaiApiKey", "--value", "sk-from-stdin", "--json");
    expect(readFileSync(keyFile(), "utf8")).toBe("sk-from-stdin");
    expect(JSON.parse(fromStdin.stdout)).toMatchObject({ openaiApiKey: "set" });
    for (const output of [fromArgument, fromStdin, await run(harness, "config"), await run(harness, "config", "--json")]) {
      expect(output.stdout + output.stderr).not.toContain("sk-");
    }
    expect(await kvDump(bb)).not.toContain("sk-");
  });

  it("resets a setting to its default and removes the key with unset", async () => {
    const { harness } = await modernHost(LEGACY);
    await run(harness, "config", "set", "transcribeModel", "gpt-transcribe");
    for (const key of ["connection", "voice", "widgetStyle", "messageText", "prefixMessages", "transcribeModel"]) {
      expect(await run(harness, "config", "unset", key)).toMatchObject({
        exitCode: 0,
        stdout: `Reset ${key} to its default.\n`,
      });
    }
    expect(await run(harness, "config", "unset", "openaiApiKey")).toMatchObject({
      exitCode: 0,
      stdout: "Removed the OpenAI API key.\n",
    });
    expect(existsSync(keyFile())).toBe(false);
    expect(await json(harness, "config")).toMatchObject({
      ...DEFAULTS,
      transcribeModel: "gpt-4o-mini-transcribe",
      openaiApiKey: "not set",
    });
  });

  it.each([
    [["config", "set", "voice", "nobody"], /voice must be one of: marin, cedar/],
    [["config", "set", "prefixMessages", "maybe"], /prefixMessages must be true or false/],
    [["config", "set", "volume", "11"], /unknown setting "volume"/],
    [["config", "unset", "volume"], /unknown setting "volume"/],
    [["config", "set", "voice"], /missing a value for voice/],
    [["config", "set", "voice", "ash", "--value", "echo"], /pass the value once/],
  ])("refuses %j and changes nothing", async (argv, message) => {
    const { bb, harness } = await modernHost();
    const result = await harness.runCli(argv);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(message);
    expect(await bb.storage.kv.get("voiceSettings")).toEqual(DEFAULTS);
  });

  it("writes the key to bb's secret setting, never kv, on a host without a plugin directory", async () => {
    const { bb, harness } = await legacyHost();
    const result = await run(harness, "config", "set", "openaiApiKey", "sk-legacy-host");
    expect(result).toMatchObject({ exitCode: 0, stdout: "Saved the OpenAI API key.\n" });
    expect(await json(harness, "config")).toMatchObject({ openaiApiKey: "set" });
    expect(await kvDump(bb)).not.toContain("sk-");
    expect(existsSync(keyFile())).toBe(false);
    await run(harness, "config", "unset", "openaiApiKey");
    expect(await json(harness, "config")).toMatchObject({ openaiApiKey: "not set" });
    expect(await storedLegacyKey(harness)).toBeUndefined();
  });
});

describe("sessions read the moved settings", () => {
  it("lists models with the key from the file", async () => {
    const { harness } = await modernHost({ openaiApiKey: SECRET, connection: "openai-api-key" });
    const fetched: Array<string | null> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      fetched.push(init?.headers?.authorization ?? null);
      return new Response(JSON.stringify({ data: [{ id: "gpt-realtime-2", created: 1 }] }), { status: 200 });
    }) as typeof fetch;
    try {
      expect(await harness.callRpc("models.list", { scope: "realtime" })).toMatchObject({
        models: [{ id: "gpt-realtime-2" }],
      });
    } finally {
      globalThis.fetch = original;
    }
    expect(fetched).toEqual([`Bearer ${SECRET}`]);
  });
});

describe("Gemini keys and connection settings", () => {
  const geminiFile = () => join(directory, "gemini-api-key");
  const fake = "synthetic-gemini-key";
  it("migrates pre-0.52 secret settings independently, including after an earlier OpenAI migration", async () => {
    const { bb, harness } = await legacyHost();
    expect(harness.registrations.settingsDescriptors.geminiApiKey).toMatchObject({ secret: true });
    const saved = await harness.runCli(["config", "set", "geminiApiKey", "--value", fake]);
    expect(saved).toMatchObject({ exitCode: 0, stdout: "Saved the Gemini API key.\n" });
    expect(await harness.callRpc("settings.get", null)).toMatchObject({ hasGeminiApiKey: true, secretStorageMode: "legacy-settings" });
    expect(await kvDump(bb)).not.toContain(fake);
    await bb.storage.kv.set("voiceSettings:secret-in-file", true);
    const upgraded = await harness.lifecycle.reload(modernPlugin);
    expect(readFileSync(geminiFile(), "utf8")).toBe(fake);
    expect(statSync(geminiFile()).mode & 0o777).toBe(0o600);
    const next = await upgraded.harness.lifecycle.reload(modernPlugin);
    expect(descriptors(next.harness)).toEqual([]);
    expect(await next.harness.callRpc("settings.get", null)).toMatchObject({ hasGeminiApiKey: true, hasOpenaiApiKey: false });
    const probe = await next.harness.lifecycle.reload(async (host) => {
      const legacy = host.settings.define({ geminiApiKey: { type: "string", label: "Gemini API key", secret: true } });
      expect((await legacy.get()).geminiApiKey).toBeUndefined();
    });
    await probe.harness.lifecycle.dispose();
  });

  it("sets, replaces and removes only the Gemini key via RPC and CLI without exposing values", async () => {
    const { bb, harness } = await modernHost(LEGACY);
    expect(await harness.callRpc("geminiApiKey.set", { apiKey: `  ${fake}  ` })).toEqual({ hasGeminiApiKey: true });
    expect(readFileSync(geminiFile(), "utf8")).toBe(fake);
    expect(statSync(geminiFile()).mode & 0o777).toBe(0o600);
    const output = await harness.runCli(["config", "set", "geminiApiKey", "--value", `${fake}-new`, "--json"]);
    expect(JSON.parse(output.stdout)).toMatchObject({ geminiApiKey: "set", openaiApiKey: "set" });
    expect(readFileSync(geminiFile(), "utf8")).toBe(`${fake}-new`);
    expect(JSON.stringify([output, await harness.callRpc("settings.get", null), await harness.runCli(["config"]),
      await kvDump(bb), harness.realtimeSignals, harness.logEntries])).not.toContain(fake);
    await harness.runCli(["config", "unset", "geminiApiKey"]);
    expect(existsSync(geminiFile())).toBe(false);
    expect(readFileSync(keyFile(), "utf8")).toBe(SECRET);
  });

  it("keeps concurrent provider picks and safely splits a pre-existing single Gemini selection", async () => {
    const { bb, harness } = await modernHost();
    await bb.storage.kv.set("modelSelection", { realtimeModel: " models/gemini-live-2.5-flash " });
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject({
      realtimeModel: "", geminiModel: "models/gemini-live-2.5-flash",
    });
    const picks = { realtimeModel: "gpt-realtime", geminiModel: "gemini-3.1-flash-live-preview" };
    await Promise.all(Object.entries(picks).map(([key, value]) => harness.callRpc("modelSettings.set", { [key]: value })));
    expect(await harness.callRpc("modelSettings.get", null)).toMatchObject(picks);
  });

  it("retains an unavailable pin, independent voices and models across reload", async () => {
    const { harness } = await modernHost();
    const settings = { connection: "plugin:voice@company", voice: "ash", geminiVoice: "Puck",
      realtimeModel: "gpt-realtime", geminiModel: "gemini-3.1-flash-live-preview" };
    for (const [name, value] of Object.entries(settings)) {
      expect((await harness.runCli(["config", "set", name, value])).exitCode).toBe(0);
    }
    const next = await harness.lifecycle.reload(modernPlugin);
    expect(JSON.parse((await next.harness.runCli(["config", "--json"])).stdout)).toMatchObject({
      ...settings, nextStep: "Enable voice@company in bb settings.",
    });
    await next.harness.runCli(["config", "unset", "geminiVoice"]);
    await next.harness.runCli(["config", "unset", "geminiModel"]);
    expect(JSON.parse((await next.harness.runCli(["config", "--json"])).stdout)).toMatchObject({
      ...settings, geminiVoice: "Kore", geminiModel: "",
    });
  });
});
