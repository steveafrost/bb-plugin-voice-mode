# bb-plugin-voice-mode

Talk to a bb thread hands-free. When a thread's composer is empty and its
agent is idle, the send button becomes a waveform: click it and you are in a
full-duplex voice chat.
The voice model hands real work to the thread's agent, tells you when the
agent is done, and stops talking the moment you talk over it.

[![Voice Mode demo: start a voice chat, the agent answers, the voice reads back a summary](media/demo.gif)](https://github.com/steveafrost/bb-plugin-voice-mode/releases/download/v0.1.0/voice-mode-demo-public.mp4)

[Watch the full 90-second demo with sound](https://github.com/steveafrost/bb-plugin-voice-mode/releases/download/v0.1.0/voice-mode-demo-public.mp4).

- `server.ts` — the backend. A `bb.http` WebSocket route relays browser audio
  to [OpenAI Realtime](https://platform.openai.com/docs/guides/realtime), GPT-Live,
  or [Gemini Live](https://ai.google.dev/gemini-api/docs/live) and runs the voice model's tools (`send_to_agent`, `stop_agent`,
  `get_agent_status`) against the thread with `bb.sdk`. When the agent's turn
  settles, it hands the result back to the voice model to summarize aloud.
- `app.tsx`, `session.ts`, `audio.ts` — the frontend. A composer action swaps
  bb's send button for the waveform while the composer is empty and the agent
  is idle, and shows a
  pill (live waveform, status, mute, end) in place of bb's mic while a session
  runs. Mic capture is mono PCM16 with echo cancellation (16 kHz for Gemini, 24 kHz for OpenAI). Playback is 24 kHz. It uses an AudioWorklet,
  or falls back to ScriptProcessor if the worklet cannot load. Playback stops
  immediately on barge-in.
- `skills/voice-mode/SKILL.md` — tells the thread's agent how voice messages
  arrive (the user's own transcribed words, optionally marked `[Voice Mode]`)
  and that its final message is read back.
- `test/` — mocked BB hosts, fake sockets, synthetic audio and jsdom settings tests.

## Setup

Version 0.4.0 supports Gemini Live alongside OpenAI Realtime and GPT-Live.

Try the waveform first. **Automatic** uses installed realtime connectors without
extra setup. If none is available, add an OpenAI or Gemini API key under
**Settings → Plugins → Voice Mode → Connection**. No particular plugin is required.
A chat sign-in or a dictation service is not a realtime connection.

**Connection mode** controls where your audio and thread data can go:

- **Automatic** (`auto`): try discovered `realtimeConnection` plugins in plugin ID
  order, then your saved OpenAI key, then your saved Gemini key. A direct key
  bypasses any proxy and can bill your own account. Selection is automatic;
  you won't be prompted before fallback. Only enable connectors you trust.
- **Connection plugin only** (`plugin`): only the first listed connector. Choose
  a specific plugin (`plugin:<id>`) to pin it even if other plugins are added.
  A missing or failing selection never sends audio elsewhere.
- **OpenAI API key** (`openai-api-key`): only OpenAI, via `/v1/realtime` or
  `/v1/live/sessions` for GPT-Live. Default model `gpt-realtime-2`.
- **Gemini API key** (`gemini-api-key`): only Google's Gemini Live
  `v1beta.GenerativeService.BidiGenerateContent` WebSocket. Default model
  `gemini-live-1`. An explicit conversational model such as `gemini-4-live`
  or `gemini-2.5-flash-native-audio-preview-12-2025` stays selected. Google
  lists March 31, 2027 as the shutdown date for that preview.

Discovery is not a health check. In Automatic, a failed RPC, invalid connection,
setup timeout, rejection or disconnect before `READY` advances to the next
candidate. The last plugin gets one credential refresh on a socket or protocol error.
The browser starts the microphone only after setup succeeds. **Once ready,
Voice Mode never changes providers**: losing the connection ends the chat.

### Settings

**Settings → Plugins → Voice Mode** has three sections:

- **Connection** — pick a connector, save a key or open **Browse connection plugins**
  for install commands. Plugin-only mode never uses a saved key, but you can
  still remove it. Key-only mode hides the plugin list.
- **Voice & behavior** — the spoken voice, the sidebar widget's style, whether
  the agent gets your words verbatim or rewritten, and whether spoken messages
  are tagged `[Voice Mode]`.
- **Models** — separate OpenAI and Gemini Live choices, and under **Advanced model
  overrides** the input transcription model and the GPT-Live delegation
  model.

The same settings are on the command line, for scripts and agents:

```bash
bb voice-mode config                        # every setting; add --json for JSON
bb voice-mode config set voice cedar
bb voice-mode config set connection plugin
bb voice-mode config set connection gemini-api-key
bb voice-mode config set geminiVoice Puck
bb voice-mode config unset voice            # back to the default
printf %s "$OPENAI_API_KEY" | bb voice-mode config set openaiApiKey --value-stdin
bb voice-mode config unset openaiApiKey     # remove the key
bb voice-mode config set geminiApiKey --value-stdin  # supply the key via stdin
```

| Key | Values | Default |
| --- | --- | --- |
| `connection` | `auto`, `plugin`, `plugin:<id>`, `openai-api-key`, `gemini-api-key` | `auto` |
| `voice` | `marin`, `cedar`, `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse` | `marin` |
| `geminiVoice` | `Kore`, `Puck`, `Aoede`, `Charon`, `Fenrir`, `Leda`, `Orus`, `Zephyr` | `Kore` |
| `widgetStyle` | `detailed`, `compact` | `detailed` |
| `messageText` | `verbatim`, `rewritten` | `verbatim` |
| `prefixMessages` | `true`, `false` | `false` |
| `geminiModel` | a Gemini Live model id, or empty for the connection default | empty |
| `realtimeModel` | an OpenAI model id, or empty for the connection's default | empty |
| `transcribeModel` | a model id | `gpt-4o-mini-transcribe` |
| `delegationModel` | a model id, or empty for automatic | empty |
| `openaiApiKey` | your OpenAI key | not set |
| `geminiApiKey` | your Gemini key | not set |

Each API key is kept in its own file only your user can read (mode `0600`) in
the plugin's data directory on the bb host. It is never sent back to the
browser, never printed by `bb voice-mode config` (which shows `set` or
`not set`), and never written to the plugin's database. On bb versions older
than 0.52, which give a plugin no directory of its own, the key stays in bb's
own secret setting and is edited in the Configuration field above the
sections.

Settings saved by an earlier version (with `bb plugin config voice-mode`) move
over automatically. On bb 0.52, legacy Configuration fields can appear on
first load, even on a fresh install. bb only exposes declared settings, so
Voice Mode registers them once to check for preferences and keys to migrate.
After migration, those fields disappear on the next plugin load.

### Connection plugins

A connector publishes a discoverable `realtimeConnection` RPC returning
`{ protocol, url, headers?, model? }`. Use `wss://` and `openai-realtime`,
`openai-live` (model required) or `gemini-live`. Gemini requires a conversational
[Live model](https://ai.google.dev/gemini-api/docs/live-api) that supports
speech and tools over `BidiGenerateContent`. Duplex (Live Interactions),
translation and transcription-only models are excluded, even if a catalog
labels them Live. Headers and endpoints are used only for that connector.

Voice Mode asks for the default connection first, without a model. A connector
can declare both families or list both in its realtime catalog. In that case,
the last model you pick selects the family without erasing your other choice.
If you saved both together, the connector's default family breaks the tie.
Single-family connectors receive only their own overrides. A connector may
decline an override.

**Models** uses only the selected connector's `models.list` or the selected
key's catalog. A missing or failed catalog never triggers a request with a
fallback key. If a connector has no catalog, leave the model at its default.
A chat catalog alone is not a realtime connection.

**Realtime Gateway** — runs sessions through a Vercel AI Gateway key, so voice
bills to one gateway account and the bb host never needs an OpenAI key:

```bash
bb plugin install 'git:github.com/steveafrost/bb-plugin-realtime-gateway@v0.1.1'
bb realtime-gateway test   # mint a secret and open one real session
```

Docs: https://github.com/steveafrost/bb-plugin-realtime-gateway

### Gemini Live

Gemini provides input and output transcription and activity detection. The
session sends tool results over `toolResponse`; turn updates wait for the
model to finish speaking. Verbatim forwarding assembles transcription deltas.
If a tool call arrives before the transcription, Voice Mode waits up to 1.5
seconds for speech and declines the call if none arrives. Interruption stops
playback without losing your new words. A status check can precede a send or
stop. Turn completion does not cancel a tool call. Stopping speech cannot undo
work already sent to the agent.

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

The pill shows when a request reaches the agent, fails to send or needs your
input in bb. If the backend restarts, start a new voice chat. Check the thread
before repeating a request: the agent can keep working after a disconnect.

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
characters of each). Opening Settings may request model lists, but sends no
mic audio or thread contents. A GPT-Live connector receives initial context
in its setup message, even if setup subsequently fails. Other protocols
receive it after setup. Direct API keys are never sent to connector plugins.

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
