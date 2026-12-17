import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import * as contract from "../contract";
import * as page from "../settings";
import { VoiceBehaviorSettings, VoiceConnectionSettings, VoiceModeModelSettings, VoiceModelSelectRow } from "../settings";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call: vi.fn(() => new Promise(() => {})) }),
  useRealtime: () => {},
}));


describe("model settings before the live catalog loads", () => {
  const html = renderToStaticMarkup(<VoiceModeModelSettings />);

  const optionsOf = (id: string) => {
    const select = new RegExp(`<select id="${id}"[^>]*>(.*?)</select>`, "s").exec(html)?.[1] ?? "";
    return [...select.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g)].map((m) => ({
      value: m[1],
      selected: m[2] !== undefined,
      label: m[3],
    }));
  };

  it("defaults the realtime picker to the connection's own model", () => {
    expect(optionsOf("vm-realtime-model")).toEqual([
      { value: "", selected: true, label: "Connection default" },
    ]);
  });

  it("explains that a picked realtime model overrides the connection default when supported", () => {
    expect(html).toContain("Realtime voice model");
    expect(html).toContain("Overrides the connection plugin default when supported.");
  });

  it("keeps the two overrides folded away while they are on their defaults", () => {
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>.*Advanced model overrides.*Using defaults/s);
    expect(html).not.toContain("vm-transcribe-model");
    expect(html).not.toContain("vm-delegation-model");
  });

  it("says the lists are loading, with Refresh disabled", () => {
    expect(html).toContain("Loading live models...");
    expect(html).toMatch(/<button type="button" class="vm-settings-btn" disabled="">Refresh<\/button>/);
  });
});

describe("the other sections before their settings load", () => {
  it("draws Voice & behavior with its defaults, locked", () => {
    const html = renderToStaticMarkup(<VoiceBehaviorSettings />);
    expect(html).toContain('<option value="marin" selected="">Marin</option>');
    expect(html).toContain('<option value="detailed" selected="">Detailed</option>');
    expect(html).toContain('<option value="verbatim" selected="">Verbatim</option>');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"[^>]*disabled=""/);
    expect(html.match(/<select[^>]*disabled=""/g)).toHaveLength(3);
  });

  it("draws no connection state it does not know yet", () => {
    const html = renderToStaticMarkup(<VoiceConnectionSettings />);
    expect(html).toContain("Loading your connection...");
    expect(html).not.toContain("Not configured");
    expect(html).not.toContain("<select");
  });
});

describe("the page's copies of the contract", () => {
  it("match the contract's own values", () => {
    expect(page.DEFAULT_REALTIME_MODEL).toBe(contract.DEFAULT_REALTIME_MODEL);
    expect(page.DEFAULT_TRANSCRIBE_MODEL).toBe(contract.DEFAULT_TRANSCRIBE_MODEL);
    expect(page.MODEL_SETTINGS_CHANNEL).toBe(contract.MODEL_SETTINGS_CHANNEL);
    expect(page.CONNECTION_SETTINGS_CHANNEL).toBe(contract.CONNECTION_SETTINGS_CHANNEL);
    expect(page.SETTINGS_CHANNEL).toBe(contract.SETTINGS_CHANNEL);
    expect(page.VOICE_OPTIONS.map((option) => option.value)).toEqual([...contract.VOICES]);
    expect(page.WIDGET_STYLE_OPTIONS.map((option) => option.value)).toEqual([...contract.WIDGET_STYLES]);
    expect(page.MESSAGE_TEXT_OPTIONS.map((option) => option.value)).toEqual([...contract.MESSAGE_TEXTS]);
    expect(page.CONNECTION_OPTIONS.map((option) => option.value)).toEqual([...contract.CONNECTIONS]);
  });

  it("label every option in sentence case, with no rule in brackets", () => {
    const labels = [
      ...page.VOICE_OPTIONS,
      ...page.WIDGET_STYLE_OPTIONS,
      ...page.MESSAGE_TEXT_OPTIONS,
      ...page.CONNECTION_OPTIONS,
    ].map((option) => option.label);
    for (const label of labels) expect(label).toMatch(/^[A-Z][A-Za-z ]+$/);
    expect(page.VOICE_OPTIONS.map((option) => option.label)).toEqual([
      "Marin",
      "Cedar",
      "Alloy",
      "Ash",
      "Ballad",
      "Coral",
      "Echo",
      "Sage",
      "Shimmer",
      "Verse",
    ]);
  });
});

describe("VoiceModelSelectRow grouping and latestModelsOnly", () => {
  it("groups multiple providers by groupLabel or normalized vendor in server order and keeps the empty realtime option", () => {
    const html = renderToStaticMarkup(
      <VoiceModelSelectRow
        id="vm-realtime-model"
        label="Realtime voice model"
        description="desc"
        value=""
        catalog={{
          models: [
            { id: "provider-rt", name: "Provider RT", vendor: "proxy", groupLabel: "Provider Models" },
            { id: "fallback-rt", name: "Fallback RT", vendor: "proxy" },
            { id: "gpt-realtime-2", name: "gpt-realtime-2", vendor: "openai" },
          ],
          latestModelsOnly: false,
        }}
        loading={false}
        disabled={false}
        emptyOptionLabel="Connection default (gpt-realtime-2)"
        onChange={() => {}}
      />,
    );
    expect(html).toContain(
      '<option value="" selected="">Connection default (gpt-realtime-2)</option>',
    );
    expect(html).toContain('<optgroup label="Provider Models">');
    expect(html).toContain('<optgroup label="Proxy">');
    expect(html).toContain('<optgroup label="OpenAI">');
    expect(html.indexOf('label="Provider Models"')).toBeLessThan(html.indexOf('label="OpenAI"'));
  });

  it("omits optgroup when only one group is returned", () => {
    const html = renderToStaticMarkup(
      <VoiceModelSelectRow
        id="vm-transcribe-model"
        label="Input transcription model"
        description="desc"
        value="gpt-transcribe"
        catalog={{
          models: [{ id: "gpt-transcribe", name: "gpt-transcribe", vendor: "openai", groupLabel: "OpenAI" }],
          latestModelsOnly: false,
        }}
        loading={false}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain("<optgroup");
    expect(html).toContain('<option value="gpt-transcribe" selected="">gpt-transcribe</option>');
  });

  it("shows a calm muted note instead of a destructive error when latestModelsOnly hides a retained model", () => {
    const html = renderToStaticMarkup(
      <VoiceModelSelectRow
        id="vm-transcribe-model"
        label="Input transcription model"
        description="desc"
        value="gpt-4o-mini-transcribe"
        catalog={{
          models: [{ id: "gpt-transcribe", name: "gpt-transcribe", vendor: "openai", groupLabel: "OpenAI" }],
          latestModelsOnly: true,
        }}
        loading={false}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("gpt-4o-mini-transcribe (hidden by filter)");
    expect(html).toContain("hidden by Latest models only");
    expect(html).not.toContain("vm-settings-note--error");
    expect(html).not.toContain("not in the live catalog");
  });

  it("shows a destructive error when a missing retained model is not filtered by latestModelsOnly", () => {
    const html = renderToStaticMarkup(
      <VoiceModelSelectRow
        id="vm-transcribe-model"
        label="Input transcription model"
        description="desc"
        value="gpt-4o-mini-transcribe"
        catalog={{
          models: [{ id: "gpt-transcribe", name: "gpt-transcribe", vendor: "openai", groupLabel: "OpenAI" }],
          latestModelsOnly: false,
        }}
        loading={false}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("gpt-4o-mini-transcribe (not in live catalog)");
    expect(html).toContain(
      '<p class="vm-settings-note vm-settings-note--error">Selected model &quot;gpt-4o-mini-transcribe&quot; is not in the live catalog.',
    );
  });

  it("adds a quiet hint about when the picker applies", () => {
    const html = renderToStaticMarkup(
      <VoiceModelSelectRow
        id="vm-transcribe-model"
        label="Input transcription model"
        description="desc"
        hint="Ignored by GPT-Live models."
        value="gpt-transcribe"
        catalog={{ models: [{ id: "gpt-transcribe", name: "gpt-transcribe", vendor: "openai" }], latestModelsOnly: false }}
        loading={false}
        disabled={false}
        nested
        onChange={() => {}}
      />,
    );
    expect(html).toContain('<p class="vm-settings-note">Ignored by GPT-Live models.</p>');
    expect(html).toContain("vm-settings-row--nested");
  });

  it("imports contract as types only in settings.tsx", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "settings.tsx"), "utf8");
    const runtimeImports = [...src.matchAll(/^import\s+(type\s+)?(?:[^;]*?\s+from\s+)?"([^"]+)";/gms)]
      .filter((m) => !m[1])
      .map((m) => m[2]);
    expect(runtimeImports).toEqual(["react", "@get-bb/plugin-sdk/app", "./connection-plugins", "./voice-options"]);
  });
});
