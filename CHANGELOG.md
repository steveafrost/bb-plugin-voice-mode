# Changelog

## 0.4.1

- Gemini Live asks for confirmation if a transcript has no final marker. Check the request in Voice Mode and choose Confirm or Cancel. A spoken “yes” works only when Gemini marks it as final. A timeout never approves a request.
- When you interrupt Gemini, the end of its previous reply no longer clears your new request.

## 0.4.0

Voice Mode now supports Gemini Live alongside OpenAI Realtime and GPT-Live.

- Automatic tries installed realtime connectors in ID order, then saved OpenAI and Gemini keys. Pin a connector or key to prevent fallback. A direct key can bill your own account. Voice Mode never switches providers after the microphone starts.
- Choose a voice and model for each provider. Gemini defaults to `gemini-live-1` and uses native transcription. Model lists come only from the selected source, even if a fallback key is available.
- Keep speech when you interrupt Gemini. Answer tool calls across turn boundaries, let a status check precede a request and respect cancellations.
- Prevent duplicate messages during slow transcription. Keep agent results and follow-ups in sync when thread events arrive early or GPT-Live omits a delegation ID.
- Recover from failed starts, backend restarts and delayed microphone permission. Show failed sends and requests for input in the voice pill.
- Preserve saved keys and setup guidance across Settings refreshes. Report key removal correctly in the CLI. Existing preferences migrate automatically.

## 0.3.10

A second polish pass on the settings page (#19).

- Put **Connection** first so setup status and next steps are immediately visible, and report detected plugins honestly (`Plugin detected: <name>`) instead of implying a tested live connection.
- Match bb's native Configuration card background and border tokens across all three sections, drop redundant section subtitles, and shorten the everyday control descriptions.
- Keep the connection-plugin install guide collapsed by default in Automatic mode (still expanded in Plugin-only mode), distinguish saving vs replacing an existing OpenAI API key, and state Automatic fallback behavior plainly.
- Stop showing a misleading missing-model warning or auto-expanding **Advanced model overrides** when a model catalog request fails.
- Add 2 px keyboard focus outlines, associate descriptions with controls, and keep collapsed override summaries visible at narrow widths.

## 0.3.9

A redesigned settings page (#18).

- Replace bb's flat Configuration form with three sections that share one look: **Voice & behavior**, **Connection** and **Models**. Labels are plain words, each row has one line of help, and the page follows bb's theme.
- Show at the top of Connection what a session would use right now: the connection plugin found, your OpenAI API key, or "Not configured".
- Show only what the chosen connection mode uses. Plugin-only mode hides the API key, key-only mode hides the connection plugins, and automatic mode tucks away whichever one you do not need. The connection plugins, with a Copy button on each install command, moved into this section.
- Keep the realtime voice model up front and fold the transcription and delegation models under **Advanced model overrides**, which opens by itself when one is customized or missing from the live catalog.
- Keep the OpenAI API key in a file only your user can read (mode `0600`) in the plugin's data directory, instead of bb's settings. The settings page and `bb voice-mode config` can save or remove it and never show it. On bb versions without a plugin directory (before 0.52) the key stays in bb's secret setting.
- Add `bb voice-mode config`, `config set <key> <value>` and `config unset <key>` for every setting, the three models and the API key. It replaces `bb plugin config voice-mode`.
- Move settings saved by an earlier version over by themselves on the first load. Nothing needs to be set again.

## 0.3.8

Fixes from a bug hunt against bb 0.52 (#17).

- Float the away-from-thread pill when the sidebar is collapsed. bb keeps a collapsed sidebar in the DOM at full width (inert and invisible in Rail mode, off the left edge in List mode), and the pill was placed inside it, out of sight and out of reach, while the session kept listening.
- Put the pill above the sidebar footer in List mode, where the footer is part of the sidebar body, instead of below Settings.
- Find bb's dictation mic under every label it takes: with a microphone warning or an unsupported browser it is no longer "Start voice input", and it then stayed on screen beside the live pill.
- Leave bb's send button alone while it is sending a message or uploading a file, instead of flashing the waveform over its spinner.
- Clear "waiting for you" once you answer the agent's question in bb. bb sends no event for that, so the session kept reporting a question as open: messages were announced as queued behind it, and the session ended after 5 idle minutes instead of waiting for the agent.
- Stop announcing a turn you stopped by voice as a finished one.
- Always close the upstream voice connection when a session ends, even if the browser socket is already closing, and start the idle timer only once the socket opens.
- Make `stop()` and the next `start()` wait for a teardown in progress, so two runs never hold the microphone at once, and put the pill away when a restart is cancelled while it waits.
- Compact composer: follow the composer form in the DOM, so the button appears when the form mounts late and goes when it leaves, and stop warning during an ordinary thread switch.
- Model settings: reload the model lists when the connection or the API key changes, ignore answers that arrive out of order, keep a failed read of your saved choices on screen, and retry it from Refresh models.
- Stop the waveform animating when it has nothing to show: muted, under reduced motion, or in a hidden tab.
- Hold the waveform button's transitions for two frames, so they cannot start before its first paint.

## 0.3.7

Fixes from a bug hunt across the composer, the session lifecycle and the realtime backend (#16).

- Stop the waveform button painting as a square box, a send arrow or a double button for a frame on thread switch, composer mount and session start. Its look is copied before first paint and its transitions are held until it has painted once.
- Put the pill straight into the sidebar, in the chosen widget style, when you leave a live thread. The previous thread's pill no longer slides closed inside the next thread's composer.
- Show an error that happens while you are away from the thread in the sidebar pill, and clear it, instead of leaving it stale in the thread.
- Keep bb's dictation mic visible on touch devices in an empty composer, and re-read the waveform's size when the composer changes width.
- Compact composer: send an unhosted session to the floating pill, and host the button only when there is exactly one compact composer and one compact form.
- Give each `start()` its own run: a double start opens one socket, a `stop()` during connect cancels it, and an old cleanup cannot clobber a restarted session.
- Show an error when the socket closes before READY instead of going quiet (#15).
- Release the mic if capture setup fails after permission is granted, and resume suspended audio contexts.
- Stop assistant transcript deltas releasing the barge-in latch.
- Retry or release a refused `response.create` instead of blocking later spoken updates.
- Fall back to the API key in auto mode when the catalog plugin cannot list models.

## 0.3.6

- Keep queued voice playback interruptible during quiet PCM pauses: `JitterBuffer` tracks the last queued sample above the silence threshold, `Player` exposes `hasQueuedSpeech`, and `VoiceSession` gates local barge-in on `player.playing || player.hasQueuedSpeech` without changing the Speaking pill or latching on trailing silence (#14).

## 0.3.5

- Buffer assistant PCM playback through an `AudioWorklet` jitter buffer (with a `ScriptProcessorNode` fallback) so uneven packet delivery plays smoothly without losing barge-in or GPT-Live silent-frame filtering. Thanks to Ainur Minibaev (#12).
- Remove vendor-specific provider routing and settings labels: Voice Mode now prefers the active `realtimeConnection` plugin's `models.list` catalog (falling back to any other catalog plugin), retries once without a `model` override if a strict provider rejects it, and uses provider-neutral copy (#11).
- Update `@get-bb/plugin-sdk` to `0.6.157` (matching bb 0.50.1) and `hono` to `^4.13.16` while keeping `engines.bbPluginSdk` at `>=0.6.132` (#13).

## 0.3.4

- Pin the connection plugin install commands in settings and the README to exact tags (Realtime Gateway `v0.1.1`, `codex-realtime/v0.1.0`). bb treats a tag as pinned, so `bb plugin update` no longer follows new releases of those repositories.

## 0.3.3

- Say to update the connection plugin when it is installed but too old to list models. Some older connectors provide `realtimeConnection` without `models.list`, and the model pickers used to say to install it.

## 0.3.2

- Stop returning the previous task's output from `get_agent_status` while the agent is active or starting. The reply says work is still in progress.
- Say the user needs to answer or approve in bb when an interaction is pending, without the latest message.
- Tell the voice to acknowledge a sent task and wait for its result, and not to treat a pending result as missing project context.

## 0.3.1

- Copy a custom legacy realtime model setting to the picker on first start. Keep any saved picker selection.

## 0.3.0

- Add GPT-Live (`gpt-live-*`, protocol `openai-live`) support. Voice Mode connects to `wss://api.openai.com/v1/live/sessions` with an OpenAI API key, or to the URL that a `realtimeConnection` plugin returns.
- Delegate GPT-Live tool calls to an OpenAI Responses model. Pick it in the new **Delegation backend model** setting, or leave it on Auto to use the fastest live OpenAI model (`luna`, `nano`, `mini`, then `fast`). No model ID is hardcoded.
- Drop the silent PCM16 frames that GPT-Live streams while idle, so the pill returns to listening and idle timeouts count only real speech.
- Send agent turn results to GPT-Live as `session.commentary.append`, truncated to 900 characters. Agent output never enters the instructions and never triggers tools.
- Close GPT-Live sessions with `session.close` and fall back to closing the socket after 1.5 seconds.
- Add `api` to `VoiceModelOption`, `delegationModel` to `VoiceModelSelection`, and the `delegation` scope to `models.list`. Stored selections without `delegationModel` still load.
- Keep the `openai-realtime` protocol unchanged.

## 0.2.2

- Accept `groupLabel` and `latestModelsOnly` from a connector's `models.list` and propagate them through `voiceModeRpcContract["models.list"]` to settings.
- Group model pickers into `<optgroup>` sections by `groupLabel` (falling back to normalized vendor labels) in server order when multiple groups exist.
- Show a muted filter note instead of a destructive error when `latestModelsOnly` hides a retained model.
- Keep `settings.tsx` free of runtime imports from modules that import `@get-bb/plugin-sdk`.

## 0.2.1

- Restore the defaults `gpt-realtime-2` for API key connections, `gpt-4o-mini-transcribe` for input transcription, and the `marin` voice.
- Keep the selected model in each dropdown when the live catalog is empty, unlisted, or offline. The lists still come from live `realtime` and `audio_transcription` catalogs.
- A connection plugin keeps its own model until you pick one in the settings.

## 0.2.0

- Replace hardcoded realtime and transcription model lists with live dropdowns populated from a connection plugin or OpenAI.
- Scope the sidebar DOM observer once mounted and replace deprecated Zod URL and Web Audio APIs.
- Target `@get-bb/plugin-sdk@0.6.132`, `zod@4.6.7`. The source repository continues to use `tsc` for typechecking.
