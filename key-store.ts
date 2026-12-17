import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BbPluginApi, PluginSettingDescriptor } from "@get-bb/plugin-sdk";

export const KEY_NAMES = { openaiApiKey: "OpenAI", geminiApiKey: "Gemini" } as const;
export type KeyName = keyof typeof KEY_NAMES;
const names = Object.keys(KEY_NAMES) as KeyName[];
const files = { openaiApiKey: "openai-api-key", geminiApiKey: "gemini-api-key" };
const migrated = { openaiApiKey: "voiceSettings:secret-in-file", geminiApiKey: "voiceSettings:gemini-secret-in-file" };

function missing(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Keys migrate independently. Only migration markers go into kv. */
export async function keyStore(bb: BbPluginApi, changed: () => void) {
  const storage = bb.storage as { experimental_directory?: () => string };
  const mode = typeof storage.experimental_directory === "function" ? "file" : "legacy-settings";
  const descriptors: Record<string, PluginSettingDescriptor> = {};
  const fallback = new Set<KeyName>();
  for (const name of names) {
    if (mode === "file" && await bb.storage.kv.get(migrated[name]) === true) continue;
    descriptors[name] = {
      type: "string", secret: true, label: `${KEY_NAMES[name]} API key`,
      description: `For direct ${KEY_NAMES[name]} voice sessions. Stored only on the bb host.`,
    };
  }
  let legacy: ReturnType<typeof bb.settings.define> | null = null;
  const path = (name: KeyName) => join(storage.experimental_directory!(), files[name]);
  async function oldValue(name: KeyName) {
    const value = (await legacy?.get())?.[name];
    return typeof value === "string" ? value.trim() : "";
  }
  async function read(name: KeyName) {
    if (mode !== "file") return oldValue(name);
    try {
      const value = (await readFile(path(name), "utf8")).trim();
      if (value) return value;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return fallback.has(name) ? oldValue(name) : "";
  }
  async function write(name: KeyName, value: string | null) {
    const key = value?.trim();
    const file = path(name);
    if (key) {
      await mkdir(storage.experimental_directory!(), { recursive: true, mode: 0o700 });
      // Tighten a pre-existing file before replacing its contents.
      await chmod(file, 0o600).catch((error: unknown) => { if (!missing(error)) throw error; });
      await writeFile(file, key, { mode: 0o600 });
    } else {
      await rm(file).catch((error: unknown) => { if (!missing(error)) throw error; });
    }
    return Boolean(key);
  }
  async function set(name: KeyName, value: string | null, cli = false) {
    if (mode !== "file") {
      if (!cli || !legacy?.experimental_set) throw new Error("Change this API key in the Configuration field above.");
      await legacy.experimental_set({ [name]: value?.trim() || null });
      return Boolean(value?.trim());
    }
    const saved = await write(name, value);
    if (fallback.has(name)) {
      await legacy?.experimental_set?.({ [name]: null });
      fallback.delete(name);
    }
    changed();
    return saved;
  }
  async function migrate(settings: NonNullable<typeof legacy>) {
    legacy = settings;
    if (mode !== "file") return;
    for (const name of names) {
      if (!(name in descriptors)) continue;
      try {
        const key = await oldValue(name);
        if (key) {
          if (!(await read(name))) await write(name, key);
          await settings.experimental_set?.({ [name]: null });
        }
        await bb.storage.kv.set(migrated[name], true);
      } catch {
        fallback.add(name);
        bb.log.warn(`Voice Mode could not migrate the ${KEY_NAMES[name]} key. Will retry on reload.`);
      }
    }
  }
  function onChange(next: Record<string, unknown>, prev: Record<string, unknown>) {
    for (const name of names) {
      if (!(name in descriptors) || next[name] === prev[name]) continue;
      if (mode !== "file") return changed();
      const key = next[name];
      if (typeof key !== "string" || !key.trim()) continue;
      void set(name, key).then(() => legacy?.experimental_set?.({ [name]: null }))
        .catch(() => bb.log.warn(`Voice Mode could not move the ${KEY_NAMES[name]} key.`));
    }
  }
  return { mode, descriptors, read, set, migrate, onChange } as const;
}
