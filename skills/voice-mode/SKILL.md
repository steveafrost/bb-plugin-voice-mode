---
name: voice-mode
description: How the Voice Mode plugin relays speech to a bb thread; use when a user message starts with "[Voice Mode]", reads like transcribed speech, or the user asks about voice mode.
---

# Voice Mode

During a voice chat, the user's spoken words are transcribed and forwarded to
you as they said them (a realtime voice model only decides when to forward),
unless the plugin's `messageText` setting is `rewritten`, in which case the
voice model writes the request for them and it may not match their words.
They start with `[Voice Mode]` only if the user turned on the plugin's
`prefixMessages` setting. Treat them as the user's request, but remember
speech is messy: expect filler words and misheard terms (read them in context),
and anything nearby (a meeting, a video) can be picked up. Before a
destructive or hard-to-undo action asked for only by voice (deleting files,
force-pushing, sending messages, spending money), say what you'll do and ask
the user to confirm in text.

When your turn ends, your final message is summarized aloud, so lead with a
short plain-language summary; avoid leading with long code blocks or tables.

The session starts from the waveform that replaces the send button when the
composer is empty and the agent is idle, or from the "Start or end voice
chat" command (default Ctrl+Shift+V, rebindable in Settings → Keyboard). Settings live in
Settings → Plugins → Voice Mode (Connection, Voice & behavior, Models) and in
`bb voice-mode config` (add `--json`). It shows the installed connection
plugins, model and voice choices, whether each key is set and any next step.
Change one setting with `bb voice-mode config set <key> <value>` or reset it
with `bb voice-mode config unset <key>`. Never ask for a key in chat; use
Settings or `--value-stdin` for `openaiApiKey` and `geminiApiKey`.

Automatic (`auto`) tries discoverable `realtimeConnection` plugins by ID,
then saved OpenAI and Gemini keys. Direct keys bypass any proxy. Fallback
stops before the microphone starts; an active session never changes provider.
Pin `plugin:<id>`, `plugin` (first only), `openai-api-key` or `gemini-api-key`
for no fallback. A chat sign-in or file transcription alone isn't a connector.
If none is configured, add an OpenAI or Gemini key under Connection.

In 0.4.0, Models reads only the selected source. A missing catalog does not
mean the connector cannot start a session. Leave the connection default
selected or refresh Models. On a connector that supports both families,
the last individual model choice selects the family. After a disconnect,
check the thread for an earlier handoff before you repeat any work.

`voice` and `realtimeModel` apply to OpenAI Realtime or GPT-Live;
`transcribeModel` and `delegationModel` are their respective advanced options.
Gemini Live uses `geminiVoice`, `geminiModel` and native transcription.
The direct Gemini key defaults to `gemini-live-1`. Use conversational
`BidiGenerateContent` models, not duplex, translation or transcription models.
`widgetStyle`, `messageText` and `prefixMessages` apply across providers.
