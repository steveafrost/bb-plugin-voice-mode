// The connection plugins known to work, shown inside the Connection settings
// section. Content mirrors the README's "Connection plugins" section: keep the
// two in step.
import { useEffect, useRef, useState } from "react";

export interface ConnectionPlugin {
  readonly name: string;
  /** Secondary label: the plugin id and author, when it is not ours. */
  readonly note?: string;
  readonly summary: string;
  readonly commands: readonly string[];
  /** What the trailing command in `commands` proves. */
  readonly commandsNote?: string;
  readonly docsUrl: string;
  readonly docsLabel: string;
  readonly caveat?: string;
}

export const PLUGINS: readonly ConnectionPlugin[] = [
  {
    name: "Realtime Gateway",
    summary:
      "Runs sessions through a Vercel AI Gateway key, so voice bills to one gateway account and the bb host never needs an OpenAI key.",
    commands: [
      "bb plugin install 'git:github.com/steveafrost/bb-plugin-realtime-gateway@v0.1.1'",
      "bb realtime-gateway test",
    ],
    commandsNote: "The test command mints a secret and opens one real session, which checks the handshake.",
    docsUrl: "https://github.com/steveafrost/bb-plugin-realtime-gateway",
    docsLabel: "github.com/steveafrost/bb-plugin-realtime-gateway",
  },
  {
    name: "ChatGPT Realtime Connection",
    note: "codex-realtime, by gpambrozio",
    summary:
      "Hands Voice Mode the ChatGPT token that codex login already stores on disk. This is the subscription path.",
    commands: [
      "bb plugin install 'git:github.com/gpambrozio/bb-plugins@codex-realtime/v0.1.0' --plugin codex-realtime",
    ],
    docsUrl: "https://github.com/gpambrozio/bb-plugins/tree/main/codex-realtime",
    docsLabel: "github.com/gpambrozio/bb-plugins/tree/main/codex-realtime",
    caveat:
      "A community plugin, not maintained here. Sending that token to the Realtime API is undocumented by OpenAI, so it can stop working without notice.",
  },
];

/** What the settings page says when more than one connection plugin could answer. */
export const MULTIPLE_PLUGINS_NOTE =
  "Only one connection plugin serves a session. If several are installed, Voice Mode uses the first one discovered.";

const COPIED_MS = 1500;

function Command({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    // Without clipboard access the command is still selectable.
    const written = navigator.clipboard?.writeText(command);
    if (!written) return;
    try {
      await written;
    } catch {
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  return (
    <div className="vm-settings-command">
      <code className="vm-settings-command__text">{command}</code>
      <button
        type="button"
        className="vm-settings-btn vm-settings-btn--small"
        aria-label={`Copy command: ${command}`}
        onClick={() => void copy()}
      >
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

/** Each known connection plugin: what it does, how to install it, where its docs are. */
export function ConnectionPluginList({ id }: { id?: string }) {
  return (
    <div id={id} className="vm-settings-plugins">
      {PLUGINS.map((plugin) => (
        <div key={plugin.name} className="vm-settings-plugin">
          <div className="vm-settings-plugin__head">
            <span className="vm-settings-label">{plugin.name}</span>
            {plugin.note ? <span className="vm-settings-plugin__note">{plugin.note}</span> : null}
          </div>
          <p className="vm-settings-desc">{plugin.summary}</p>
          {plugin.commands.map((command) => (
            <Command key={command} command={command} />
          ))}
          {plugin.commandsNote ? <p className="vm-settings-note">{plugin.commandsNote}</p> : null}
          <p className="vm-settings-desc">
            Docs:{" "}
            <a href={plugin.docsUrl} target="_blank" rel="noopener noreferrer" className="vm-settings-link">
              {plugin.docsLabel}
            </a>
          </p>
          {plugin.caveat ? <p className="vm-settings-note">{plugin.caveat}</p> : null}
        </div>
      ))}
      <p className="vm-settings-note">{MULTIPLE_PLUGINS_NOTE}</p>
    </div>
  );
}
