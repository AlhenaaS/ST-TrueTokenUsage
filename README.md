# True Token Usage (ST-TrueTokenUsage)

A SillyTavern UI extension that shows the **real token usage** reported by the LLM API — not the local tokenizer estimate that SillyTavern's badge shows. Works with Gemini (`usageMetadata`), OpenAI-compatible (`usage`) and Anthropic (`usage`) responses, streamed or not.

> 🇷🇺 [README на русском](README.ru.md)

## Why

SillyTavern counts tokens **locally** with a tokenizer approximation and never reads the `usage` block the API returns with each response. For Google models this diverges twice as hard: reasoning ("thinking") tokens are invisible to the local estimate entirely, so the badge undercounts long-thinking generations by thousands of tokens.

This extension sniffs the API responses SillyTavern already makes, parses the usage data and shows it as-is. No core files are modified.

## Features

- 📊 **Floating panel** — last request + history: Prompt (with cached-token split for Gemini/Claude), Content, Thoughts, Total, ST badge estimate, request time and tok/s speed
- 🔖 **Message badge override** — off / content only / content + thoughts
- 📱 **Pill (optional)** — an opt-in compact stats bar: floats above the chat on narrow screens and/or embeds as a chip at the right end of the Chat Top Bar extension bar on desktop; tap to expand the full-width panel
- 🩺 **Diagnostics** — which usage fields the backend actually sent, whether thought summaries arrived in the stream (with hints on what's wrong when Thoughts shows `—` or `0`)
- 💉 **`stream_options.include_usage` injection** — OpenAI-compatible backends omit the usage chunk in streams unless asked; ST never asks. The extension adds it automatically for the sources you list
- 🧠 **`extra_body.google.thinking_config` mapping** — ST drops *Reasoning Effort* / *Request model reasoning* for Gemini on the Custom source, so gateways like LiteLLM never see them. When enabled, the extension maps both into `extra_body.google.thinking_config` (skipped if the connection profile defines its own `extra_body`)
- 🔌 **Server plugin integration (optional)** — for native Google sources (Google AI Studio / Vertex) the request body is built server-side, out of UI extensions' reach. The companion plugin receives the preset reasoning settings per request

## Install

1. In SillyTavern: **Extensions → Install extension**
2. Paste: `https://github.com/AlhenaaS/ST-TrueTokenUsage`
3. Reload the page

Requires SillyTavern 1.12.x+ (extension manifest v2). No server plugin needed for the core functionality.

## Server plugin (optional)

Gemini 4 models (carbon / neon / hydrogen) accept **only** `thinkingConfig.thinkingLevel` — and SillyTavern's Google backend predates those model names, so it never sends a `thinkingConfig` for them at all. The model thinks (and bills thinking tokens) but never returns thought summaries.

The companion server plugin injects it without touching any core file:

- Plugin: **[ttu-gemini4-thinking](https://github.com/AlhenaaS/ttu-gemini4-thinking)** — install per its README
- Then enable **"Send thinking settings to server plugin (Google)"** in this extension's settings. The checkbox off = the plugin deliberately skips injection for that model.

The plugin also **taps non-stream Google responses** — the ST server strips `usageMetadata` from them before the browser sees it, and the extension recovers the numbers from the plugin (see the plugin's README).

## Settings

| Setting | Description |
|---|---|
| Enabled | Master switch |
| Message badge replacement | Replace the per-message token badge with API values: off / content / content + thoughts |
| After each generation | What happens on each fresh reply: do nothing / highlight the pill / open the panel |
| Track background requests (quiet/impersonate) | Record requests not tied to a visible message |
| Show input tokens (Prompt, Total) | Hide the input breakdown if you only care about output |
| Mobile pill (compact bar under the top bar) | Show the opt-in compact stats bar above the chat on narrow screens |
| Pill in the top bar (Chat Top Bar, desktop) | Embed the compact stats chip into the Chat Top Bar extension bar on wide screens; without that extension the pill floats above the chat |
| History size | How many past requests to keep in the panel |
| Endpoint patterns | Which API endpoints to sniff (one per line) |
| Request usage in streams (include_usage) | Inject `stream_options.include_usage` for OpenAI-compatible streams |
| Sources for include_usage injection | Comma-separated chat completion sources, `custom` by default |
| Auto thinking_config for Gemini on Custom (extra_body) | Map reasoning settings into `extra_body.google.thinking_config` on the Custom source |
| Send thinking settings to server plugin (Google) | Feed the preset reasoning settings to the server plugin on native Google sources |

## Notes

- Numbers come from the API response, not local estimates. Depending on the backend, thinking tokens are either reported as a separate **Thoughts** field or lumped into **Content** — the delta vs the ST badge hints how much was hidden.
- Streamed requests carry usage natively. Non-streamed native Google responses are stripped of `usageMetadata` by the ST server — the companion plugin taps the raw backend response and the extension recovers the numbers; without the plugin those rows stay empty.
- The optional pill: on narrow screens (≤ 800px) it floats above the chat (enable **Mobile pill**); on wide screens it embeds as a chip at the right end of the Chat Top Bar extension's bar (enable **Pill in the top bar**; without that extension it floats above the chat instead). Tap either to expand the full-width panel, ✕ collapses it back. The history list scrolls inside the panel.
- **After each generation** picks what a fresh reply does: nothing, a brief pulse of the visible pill/chip, or opening the panel (the old auto-open).
- Badge replacement applies only to fresh replies.

---

Made by [AlhenaS](https://github.com/AlhenaaS). UI follows SillyTavern's SmartTheme, EN/RU localization included.
