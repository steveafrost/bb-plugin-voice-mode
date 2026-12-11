# bb-plugin-voice-mode

Talk to a bb thread hands-free. When a thread's composer is empty and its
agent is idle, the send button becomes a waveform: click it and you are in a
full-duplex voice chat.
The voice model hands real work to the thread's agent, tells you when the
agent is done, and stops talking the moment you talk over it.

[![Voice Mode demo: start a voice chat, the agent answers, the voice reads back a summary](media/demo.gif)](https://github.com/steveafrost/bb-plugin-voice-mode/releases/download/v0.1.0/voice-mode-demo-public.mp4)

[Watch the full 90-second demo with sound](https://github.com/steveafrost/bb-plugin-voice-mode/releases/download/v0.1.0/voice-mode-demo-public.mp4).

- `server.ts` — the backend. A `bb.http` WebSocket route relays browser audio
  to an [OpenAI Realtime](https://platform.openai.com/docs/guides/realtime)
  session and runs the voice model's tools (`send_to_agent`, `stop_agent`,
  `get_agent_status`) against the thread with `bb.sdk`. When the agent's turn
  settles, it hands the result back to the voice model to summarize aloud.
- `app.tsx`, `session.ts`, `audio.ts` — the frontend. A composer action swaps
  bb's send button for the waveform while the composer is empty and the agent
  is idle, and shows a
  pill (live waveform, status, mute, end) in place of bb's mic while a session
  runs. Mic capture is 24 kHz PCM with echo cancellation. It uses an AudioWorklet,
  or falls back to ScriptProcessor if the worklet cannot load. Playback stops
  immediately on barge-in.
- `skills/voice-mode/SKILL.md` — tells the thread's agent how voice messages
  arrive (the user's own transcribed words, optionally marked `[Voice Mode]`)
  and that its final message is read back.
- `test/` — backend tests against a fake host and a fake Realtime socket.

## Setup

Pick one in **Settings → Plugins → Voice Mode**, under **Connection** (or with
[`bb voice-mode config`](#settings)):

- **OpenAI API key** — save a key under **Connection**. Choose **Realtime voice model** (`gpt-realtime-2`
  by default) and a **Voice**. The session connects to `wss://api.openai.com/v1/realtime`
  or, for a `gpt-live-*` model, `wss://api.openai.com/v1/live/sessions`. Audio goes straight to OpenAI,
  around any company proxy. For another endpoint, use a connection plugin.
- **A connection plugin** — any installed plugin that publishes a discoverable
  `realtimeConnection` rpc returning
  `{ protocol, url, headers, model? }`. The protocol is `openai-realtime` or
  `openai-live`, the URL must be `wss://`, and `openai-live` requires a model.
  The plugin picks the model unless you explicitly choose one in Voice Mode. This lets a company proxy own credentials and the model
  choice. See [Connection plugins](#connection-plugins) for the two that are
  known to work.

**Connection mode** (`connection`) decides which one:

- **Automatic** (`auto`, the default) prefers an installed connection plugin. If none is
  available, or discovering or resolving its connection fails (for example,
  it has no token or returns an invalid connection), Voice Mode uses your
  configured OpenAI API key instead. Plugin resolution failures are logged
  on the server; switching to the key does not ask for confirmation. This
  sends audio and session context directly to OpenAI, bypassing any company
  proxy, and uses your OpenAI API account.
- **Connection plugin only** (`plugin`) uses only a connection plugin. If it is missing or fails, the
  session fails; a configured OpenAI API key is never used. Choose this mode
  when sessions must stay on your company's connection.
- **OpenAI API key** (`openai-api-key`) uses only the configured OpenAI API
  key and ignores connection plugins.

The top of the Connection section says which one a session would use right
now: the connection plugin it found, your OpenAI API key, or "Not configured".

### Settings

**Settings → Plugins → Voice Mode** has three sections:

- **Voice & behavior** — the spoken voice, the sidebar widget's style, whether
  the agent gets your words verbatim or rewritten, and whether spoken messages
  are tagged `[Voice Mode]`.
- **Connection** — the connection mode, the OpenAI API key, and the known
  connection plugins with their install commands. It shows only what the
  chosen mode uses: plugin-only mode hides the key, key-only mode hides the
  plugins.
- **Models** — the realtime voice model, and under **Advanced model
  overrides** the input transcription model and the GPT-Live delegation
  model.

The same settings are on the command line, for scripts and agents:

```bash
bb voice-mode config                        # every setting; add --json for JSON
bb voice-mode config set voice cedar
bb voice-mode config set connection plugin
bb voice-mode config unset voice            # back to the default
printf %s "$OPENAI_API_KEY" | bb voice-mode config set openaiApiKey --value-stdin
bb voice-mode config unset openaiApiKey     # remove the key
```

| Key | Values | Default |
| --- | --- | --- |
| `connection` | `auto`, `plugin`, `openai-api-key` | `auto` |
| `voice` | `marin`, `cedar`, `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse` | `marin` |
| `widgetStyle` | `detailed`, `compact` | `detailed` |
| `messageText` | `verbatim`, `rewritten` | `verbatim` |
| `prefixMessages` | `true`, `false` | `false` |
| `realtimeModel` | a model id, or empty for the connection's default | empty |
| `transcribeModel` | a model id | `gpt-4o-mini-transcribe` |
| `delegationModel` | a model id, or empty for automatic | empty |
| `openaiApiKey` | your key | not set |

The OpenAI API key is kept in a file only your user can read (mode `0600`) in
the plugin's data directory on the bb host. It is never sent back to the
browser, never printed by `bb voice-mode config` (which shows `set` or
`not set`), and never written to the plugin's database. On bb versions older
than 0.52, which give a plugin no directory of its own, the key stays in bb's
own secret setting and is edited in the Configuration field above the
sections.

Settings saved by an earlier version (with `bb plugin config voice-mode`) move
over by themselves the first time this version loads.

### Connection plugins

Voice Mode installs with none of these. Both below plug into the
`realtimeConnection` hook, so Voice Mode itself doesn't need to know about
them. Install one and leave **Connection mode** on Automatic. The Connection
section lists them too, with commands to copy.

**Realtime Gateway** — runs sessions through a Vercel AI Gateway key, so voice
bills to one gateway account and the bb host never needs an OpenAI key:

```bash
bb plugin install 'git:github.com/steveafrost/bb-plugin-realtime-gateway@v0.1.1'
bb realtime-gateway test   # mint a secret and open one real session
```

Docs: https://github.com/steveafrost/bb-plugin-realtime-gateway

**ChatGPT Realtime Connection** (`codex-realtime`, by gpambrozio) — hands
Voice Mode the ChatGPT token `codex login` already stores on disk. This is the
subscription path:

```bash
bb plugin install 'git:github.com/gpambrozio/bb-plugins@codex-realtime/v0.1.0' --plugin codex-realtime
```

Docs: https://github.com/gpambrozio/bb-plugins/tree/main/codex-realtime

Only one connection plugin can serve a session: if two are installed, Voice
Mode asks the first one discovery returns and ignores the rest. Uninstall the
other, or set the connection mode explicitly.

### Subscriptions and ChatGPT sign-in

Voice Mode has no subscription sign-in of its own. It talks to the OpenAI
Realtime API with an OpenAI API key, or with whatever credential a connection
plugin returns — so the subscription case is the `codex-realtime` plugin
above.

It is a community plugin, not maintained here. Sending that token to the
Realtime API is undocumented by OpenAI, and OpenAI already refuses it for at
least one voice model (`gpt-live-1`), so it can stop working without notice.
Whether the ChatGPT or Codex terms permit another program to reuse the Codex
sign-in this way is not something this project has verified. Voice chats
started this way count against that ChatGPT plan.

To see which path a session used, check the source Voice Mode logs
(`bb plugin logs voice-mode`). Setting the connection mode to **Connection plugin only** makes a
failing plugin's reason appear on screen instead of falling back to the key.

Without a usable plugin connection or API key, the session fails with setup
instructions. A plugin WebSocket handshake failure gets one connection
refresh attempt; the same selection rules apply if that refresh fails to
resolve a connection. Socket failures do not otherwise automatically switch
providers.

Keys stay on the bb server host; the browser only talks to the plugin's own
WebSocket route.

## GPT-Live

Pick a `gpt-live-*` model in **Realtime voice model**, or let a connection
plugin return `protocol: "openai-live"`. The Live model talks to you and
transcribes your speech natively, so **Input transcription model** does not
apply. It delegates tool calls (`send_to_agent`, `stop_agent`,
`get_agent_status`) to an OpenAI Responses model. **Delegation backend model**
picks that model. On Auto, Voice Mode takes the first current model from the
live catalog that matches `luna`, `nano`, `mini`, or `fast`, in that order.
If the catalog lists no model, the session fails with a setup message.

The agent's turn results reach the Live model as commentary, at most 900
characters each. Commentary is data. It never enters the instructions and
never triggers a tool. GPT-Live streams silent audio while idle, so Voice Mode
drops silent frames after a 400 ms hangover. Silent frames do not reset the idle timeout.

## Use

- Empty composer with the agent idle → click the waveform ("Start new voice
  chat"), or press **Ctrl+Shift+V** (Codex's shortcut) any time, including
  while the agent works. The same keys end the session. Rebind them in
  Settings → Keyboard ("Start or end voice chat"); the command is also in the
  palette.
- Talk normally. Ask for anything that needs the codebase and the voice model
  sends it to the agent; ask "is it done?" any time; say "stop" to stop the
  agent. If the agent stops to ask you something (a question or a
  permission), the voice tells you to answer it in bb.
- Talk over the voice to interrupt it. The mute button keeps the session open
  without sending your mic; the × ends it.
- Leave the thread (Settings, another thread) and the conversation keeps
  going in a pill at the bottom of the sidebar, above its footer (bottom-left
  of the window when the sidebar is collapsed): mute, end, or ↩ back to the
  thread from there. **Sidebar widget** picks Detailed (with the thread's name,
  the default) or Compact (one line, no name).

## Privacy

While a session is on, the realtime provider you configured gets your
microphone audio, the thread title, the agent's latest message when you
start, and each agent reply that finishes during the session (first 2,500
characters of each). Nothing is sent until you start a session.

Agent replies can quote text from anywhere (issues, web pages, files), so
Voice Mode treats them as data: they never go in the voice model's
instructions, replies to them can't call tools, and the voice model can
forward at most one message to the agent per thing you say. By default that
message is your own words as transcribed, not the voice model's rewording, so
the agent sees what you actually said (filler and mishearings included). Set
**Messages to agent** to Rewritten to have the voice model write a clean instruction
instead; it reads better but can drift from what you said. Turn on
**Tag spoken messages** to start spoken messages with `[Voice Mode]` so the agent can
tell them from typed ones; it's off by default.

## Limits

- bb has no plugin slot for its send button or mic. Voice Mode finds them by
  bb's DOM markers (`[data-promptbox-send-menu]`,
  `button[aria-label="Start voice input"]`, `[data-promptbox-submit-group]`).
  If a bb update changes them, the waveform and pill fall back to the
  composer's plugin action slot beside bb's own buttons: less Codex-like, but
  still there. bb's own send and dictation keep working either way.
- One session at a time per bb server; starting one in another thread ends
  the first.
- A session ends itself after 5 minutes with no speech and no reply playing
  (20 minutes while an agent turn is running), and after 30 minutes in any
  case, so a forgotten session doesn't keep streaming.

## Develop

```sh
npm install
npm run typecheck && npm test
bb plugin build && bb plugin install . --yes
```
