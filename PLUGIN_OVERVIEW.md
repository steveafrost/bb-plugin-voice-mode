Talk to a thread's agent hands-free, the way ChatGPT and Codex voice work.

## What you get

- **A waveform where send is** when the composer is empty and the agent is idle. Click it to start a voice chat. Type to bring the send arrow back. Or press **Ctrl+Shift+V** any time, like Codex. Rebind it in Settings → Keyboard.
- **Full duplex with barge-in.** Talk over the voice and it stops at once.
- **The agent does the work.** The voice model forwards requests to the thread's agent and answers "is it done?". It stops the agent when you say stop and reports the result when the turn ends. It also tells you when the agent waits on you in bb.
- **A live pill** in place of the mic shows status, mute, end, and a waveform that follows your voice and the reply. If you navigate away, it continues in a sidebar pill (with the thread's name, or a compact one-liner) and links back to the thread.

## New in 0.4.1

If Gemini does not mark your transcript as final, review the request in Voice Mode. Choose **Confirm** or **Cancel**. A spoken “yes” works only if Gemini marks it as final. If more words arrive after Gemini writes the request, review the updated text before you confirm. You can interrupt a reply without losing your next request.

## New in 0.4.0

Choose Gemini Live or OpenAI through an installed connector or a direct key. **Models** never uses a fallback key to fill a missing list. The pill shows failed sends and tells you when to answer in bb. If the connection drops, check the thread before you repeat a request.

## Setup

Try the waveform. Automatic tries installed realtime connectors by ID, then saved OpenAI and Gemini keys. If none is configured, add an OpenAI or Gemini API key under **Connection**. Chat sign-in and dictation alone don't provide realtime voice.

Automatic can switch providers before the microphone starts, never during a chat. Direct keys bypass proxies and can bill your own account. Select a specific plugin or key under **Connection mode** to prevent fallback.

OpenAI Realtime, GPT-Live and Gemini Live have compatible model and voice pickers. Gemini transcribes speech natively. GPT-Live hands tool calls to an OpenAI Responses model. Leave **Delegation backend model** on Auto, or pick one under **Advanced model overrides**.

## Notes

- While a session is on, the realtime provider gets your mic audio, the thread title, and the agent's messages. It receives the latest message at start, then the first 2,500 characters of each reply. Sessions end after 5 idle minutes (20 while the agent works) and after 30 minutes regardless.
- By default, your words reach the agent as transcribed. Set **Messages to agent** to Rewritten to have the voice model write the request instead. Either way, it forwards at most one message per thing you say. Voice Mode treats agent replies as data, so the voice model cannot act on them. **Tag spoken messages** marks them with `[Voice Mode]`. It is off by default.
- Every setting is also on the command line: `bb voice-mode config`. Keys stay on the bb host, in separate user-only files (bb secret settings before 0.52). The CLI never displays them.
- bb has no plugin slot for the send button or mic, so the plugin relies on bb's composer markup. If a bb update changes that markup, the waveform falls back to sitting beside bb's buttons instead of replacing send. A bb update never affects bb's own send and dictation.
