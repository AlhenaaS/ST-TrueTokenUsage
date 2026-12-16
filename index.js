import { extension_settings, getContext } from '../../../extensions.js';
import { eventSource, event_types, getRequestHeaders, saveSettingsDebounced } from '../../../../script.js';
import { oai_settings } from '../../../openai.js';
import { translate } from '../../../i18n.js';

/**
 * True Token Usage — shows real token usage numbers reported by the LLM backend
 * (Gemini usageMetadata / OpenAI-style usage), captured by sniffing fetch() calls
 * to the SillyTavern generate endpoints. Does not modify any core files.
 */

const MODULE_NAME = 'true_token_usage';

const log = (...args) => console.debug('[TrueTokenUsage]', ...args);

const DEFAULT_ENDPOINTS = [
    '/api/backends/chat-completions/generate',
    '/api/backends/textgenerationwebui/generate',
];

const BADGE_OFF = 'off';
const BADGE_CONTENT = 'content';
const BADGE_TOTAL = 'total';

const BACKGROUND_TYPES = ['quiet', 'impersonate'];

const SOURCE_LABELS = {
    openai: 'OpenAI',
    claude: 'Claude',
    makersuite: 'Google AI Studio',
    vertexai: 'Vertex AI',
    openrouter: 'OpenRouter',
    custom: 'Custom',
    cohere: 'Cohere',
    perplexity: 'Perplexity',
    groq: 'Groq',
    deepseek: 'DeepSeek',
    mistralai: 'MistralAI',
    electronhub: 'ElectronHub',
    aimlapi: 'AI/ML API',
    chutes: 'Chutes',
    nanogpt: 'NanoGPT',
};

const defaultSettings = () => ({
    enabled: true,
    badgeMode: BADGE_OFF,
    afterGen: 'nothing',
    includeBackground: false,
    historySize: 20,
    endpoints: [...DEFAULT_ENDPOINTS],
    usageInjection: true,
    usageSources: ['custom'],
    thinkingInjection: true,
    serverThinking: true,
    showInput: true,
    showPill: false,
    pillTopBar: false,
    history: [],
});

const settings = extension_settings[MODULE_NAME] ?? (extension_settings[MODULE_NAME] = defaultSettings());
for (const [key, value] of Object.entries(defaultSettings())) {
    if (settings[key] === undefined) {
        settings[key] = value;
    }
}
// Migrate the legacy auto-open checkbox (≤ v1.0.8) to the three-state
// after-generation selector.
if (settings.autoOpen !== undefined) {
    settings.afterGen = settings.autoOpen ? 'open' : 'nothing';
    delete settings.autoOpen;
}

const tr = (text) => translate(text);
const esc = (text) => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const fmtNum = (value) => (typeof value === 'number' && isFinite(value)) ? value.toLocaleString() : '—';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let lastRecord = null;          // most recent finalized usage record (main generations only)
let panelVisible = false;
let lastAppliedKey = null;      // guards duplicate badge overrides

// Context of the currently running ST generation (updated via events)
let genContext = { type: null, background: false, dryRun: false, startedAt: 0 };

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

const num = (value) => (typeof value === 'number' && isFinite(value)) ? value : null;

/**
 * Extracts usage numbers from a single streamed chunk / response body.
 * Supports Gemini native (usageMetadata), OpenAI-style (usage) and
 * Claude-style (message_start / message_delta) formats.
 * @param {object} chunk Parsed JSON chunk
 * @returns {object|null} Partial usage { prompt, cached, content, thoughts, total }
 */
function extractUsage(chunk) {
    // Gemini native format (also arrives for custom proxies that pass it through)
    const gm = chunk?.usageMetadata;
    if (gm && typeof gm === 'object') {
        const prompt = num(gm.promptTokenCount);
        const content = num(gm.candidatesTokenCount);
        const total = num(gm.totalTokenCount);
        // Some proxies omit thoughtsTokenCount and lump reasoning into candidatesTokenCount.
        // Try to recover it from the total; otherwise leave unknown (null), not zero.
        let thoughts = num(gm.thoughtsTokenCount);
        if (thoughts === null && total !== null && prompt !== null && content !== null) {
            const derived = total - prompt - content;
            if (derived > 0) {
                thoughts = derived;
            }
        }
        return {
            prompt,
            cached: num(gm.cachedContentTokenCount) ?? 0,
            content,
            thoughts,
            total,
            keys: Object.keys(gm),
        };
    }

    // OpenAI-compatible format (Custom sources, OpenRouter, most proxies)
    const oa = chunk?.usage;
    if (oa && typeof oa === 'object' && (num(oa.prompt_tokens) !== null || num(oa.completion_tokens) !== null)) {
        // reasoning_tokens may be absent — then thoughts stay unknown, not zero
        const reasoning = num(oa.completion_tokens_details?.reasoning_tokens);
        const completion = num(oa.completion_tokens);
        return {
            prompt: num(oa.prompt_tokens),
            cached: num(oa.prompt_tokens_details?.cached_tokens) ?? 0,
            content: completion === null ? null : completion - (reasoning ?? 0),
            thoughts: reasoning,
            total: num(oa.total_tokens),
            keys: [...Object.keys(oa), ...Object.keys(oa.completion_tokens_details ?? {}).map(k => `details.${k}`)],
        };
    }

    // Claude native format (input in message_start, output in message_delta)
    if (chunk?.type === 'message_start' && chunk?.message?.usage) {
        return { prompt: num(chunk.message.usage.input_tokens), cached: null, content: null, thoughts: null, total: null };
    }
    if (chunk?.type === 'message_delta' && chunk?.usage) {
        return { prompt: null, cached: null, content: num(chunk.usage.output_tokens), thoughts: null, total: null };
    }

    return null;
}

/**
 * Merges a newly extracted partial usage into the accumulated state.
 * Claude-style streams need accumulation; Gemini/OpenAI overwrite.
 */
function mergeUsage(prev, next) {
    if (!next) return prev;
    const result = { ...prev };
    for (const key of ['prompt', 'cached', 'content', 'thoughts', 'total']) {
        if (next[key] !== null && next[key] !== undefined) {
            result[key] = next[key];
        }
    }
    if (Array.isArray(next.keys)) {
        result.keys = next.keys;
    }
    return result;
}

// ---------------------------------------------------------------------------
// fetch() sniffing
// ---------------------------------------------------------------------------

function matchesEndpoint(url) {
    const patterns = (Array.isArray(settings.endpoints) ? settings.endpoints : [])
        .map(p => String(p).trim())
        .filter(Boolean);
    if (patterns.length === 0) return false;
    return patterns.some(pattern => url.includes(pattern));
}

function parseRequestBody(body) {
    if (typeof body !== 'string' || !body) return null;
    try {
        return JSON.parse(body);
    } catch {
        return null;
    }
}

const nativeFetch = window.fetch.__ttuOriginal ?? window.fetch;

/**
 * Wraps a successful response so that every streamed chunk is observed
 * before being passed on to the original consumer untouched.
 */
function wrapResponse(response, meta) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let startAt = performance.now();
    let firstChunkAt = null;
    let lastChunkAt = null;
    let usage = { prompt: null, cached: null, content: null, thoughts: null, total: null };
    let seenUsage = false;
    let sawSummaries = false;

    const feed = (text) => {
        if (firstChunkAt === null) firstChunkAt = performance.now();
        lastChunkAt = performance.now();
        buffer += text;

        // Process complete SSE events; keep the tail in the buffer
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
            const rawEvent = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
            for (const line of rawEvent.split(/\r?\n/)) {
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(payload);
                    // Detect whether reasoning text actually arrives in the stream
                    // (Gemini thought parts / OpenAI reasoning_content deltas)
                    const parts = chunk?.candidates?.[0]?.content?.parts;
                    if (Array.isArray(parts)) {
                        for (const part of parts) {
                            if (part?.thought && typeof part.text === 'string' && part.text.length > 0) {
                                sawSummaries = true;
                            }
                        }
                    }
                    if (typeof chunk?.choices?.[0]?.delta?.reasoning_content === 'string' && chunk.choices[0].delta.reasoning_content.length > 0) {
                        sawSummaries = true;
                    }
                    const partial = extractUsage(chunk);
                    if (partial) {
                        usage = mergeUsage(usage, partial);
                        seenUsage = true;
                    }
                } catch {
                    // Not JSON (some providers send non-SSE bodies) — ignore
                }
            }
        }
    };

    const finalize = async () => {
        // Flush the remaining buffer (non-SSE JSON bodies, missing trailing newline)
        const rest = buffer.trim();
        buffer = '';
        if (rest) {
            try {
                const chunk = JSON.parse(rest.startsWith('data:') ? rest.slice(5).trim() : rest);
                usage = mergeUsage(usage, extractUsage(chunk));
                seenUsage = true;
            } catch {
                // ignore
            }
        }

        // The ST server strips usageMetadata from non-streamed native Google responses
        // before they reach the browser. The ttu-gemini4-thinking server plugin taps the
        // raw backend response — recover the usage from it when it is installed.
        if (!seenUsage && !meta.stream && meta.requestAt && meta.model
            && (meta.source === 'makersuite' || meta.source === 'vertexai')) {
            try {
                const pluginResponse = await fetch(`/api/plugins/ttu-gemini4-thinking/usage?model=${encodeURIComponent(meta.model)}&after=${meta.requestAt}`);
                if (pluginResponse.ok) {
                    const data = await pluginResponse.json();
                    if (data?.usage && data.completedAt >= meta.requestAt - 5000) {
                        usage = mergeUsage(usage, data.usage);
                        seenUsage = true;
                    }
                }
            } catch {
                // Plugin not installed — nothing to recover
            }
        }

        const record = {
            ...meta,
            ts: Date.now(),
            stream: meta.stream,
            ttftMs: firstChunkAt !== null ? Math.round(firstChunkAt - startAt) : null,
            durationMs: lastChunkAt !== null ? Math.round(lastChunkAt - startAt) : null,
            usage: seenUsage ? usage : null,
            summaries: sawSummaries,
            stLocal: null,
        };

        finalizeRecord(record);
    };

    const inspected = new ReadableStream({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    await finalize();
                    controller.close();
                    return;
                }
                feed(decoder.decode(value, { stream: true }));
                controller.enqueue(value);
            } catch (error) {
                await finalize();
                controller.error(error);
            }
        },
        cancel(reason) {
            finalize();
            return reader.cancel(reason);
        },
    });

    return new Response(inspected, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

async function patchedFetch(input, init) {
    const response = await nativeFetch.call(this, input, init);
    try {
        if (!settings.enabled || !response.ok || !response.body) {
            return response;
        }
        const url = typeof input === 'string' ? input : (input?.url ?? String(input));
        if (!matchesEndpoint(url)) {
            return response;
        }
        const body = parseRequestBody(init?.body ?? (typeof input !== 'string' ? input?.body : null));
        const type = genContext.type;
        const background = genContext.background || BACKGROUND_TYPES.includes(type);
        const meta = {
            url,
            model: body?.model ?? null,
            source: body?.chat_completion_source ?? null,
            stream: Boolean(body?.stream),
            type: type ?? null,
            background,
            dryRun: genContext.dryRun,
            requestAt: Date.now(),
        };
        log('capturing request', meta);
        return wrapResponse(response, meta);
    } catch (error) {
        log('sniffing failed, passing through', error);
        return response;
    }
}

patchedFetch.__ttuOriginal = nativeFetch;
window.fetch = patchedFetch;

// ---------------------------------------------------------------------------
// Records & history
// ---------------------------------------------------------------------------

function finalizeRecord(record) {
    record.finalizedAt = Date.now();
    if (record.dryRun) return;
    if (!record.usage) {
        log('no usage captured for request', record.url);
        return;
    }
    if (record.background && !settings.includeBackground) return;

    settings.history = Array.isArray(settings.history) ? settings.history : [];
    settings.history.unshift(record);
    const maxSize = Number(settings.historySize) || 0;
    if (settings.history.length > maxSize) {
        settings.history.length = maxSize;
    }
    saveSettingsDebounced();

    if (!record.background) {
        lastRecord = record;
    }
    updatePanel();
    if (!record.background) {
        applyAfterGeneration();
    }
}

// ---------------------------------------------------------------------------
// Badge override (writes real API numbers into the message token badge)
// ---------------------------------------------------------------------------

async function onMessageReceived(messageId, messageType) {
    if (!settings.enabled || settings.badgeMode === BADGE_OFF) return;
    if (messageType && BACKGROUND_TYPES.includes(messageType)) return;

    const record = lastRecord;
    if (!record?.usage || record.background) return;
    // Only apply to a fresh generation (within the last 10 minutes)
    if (Date.now() - (record.finalizedAt ?? record.ts) > 10 * 60 * 1000) return;

    const context = getContext();
    const message = context.chat?.[messageId];
    if (!message || message.is_user) return;

    const content = record.usage.content ?? 0;
    const thoughts = record.usage.thoughts ?? 0;
    const count = settings.badgeMode === BADGE_TOTAL ? content + thoughts : content;
    if (!count) return;

    const dedupeKey = `${record.ts}-${messageId}`;
    if (lastAppliedKey === dedupeKey) return;
    lastAppliedKey = dedupeKey;

    // Remember what ST counted locally, for comparison in the panel
    record.stLocal = message.extra?.token_count ?? null;
    record.badgeMessageId = messageId;

    message.extra = message.extra ?? {};
    message.extra.token_count = count;

    const applyDom = () => {
        const badge = document.querySelector(`#chat .mes[mesid="${messageId}"] .tokenCounterDisplay`);
        if (badge) {
            badge.textContent = `${count}t`;
            badge.title = `${tr('True value from the API')} (${tr('Content')}: ${fmtNum(content)}${thoughts ? `, ${tr('Thoughts')}: ${fmtNum(thoughts)}` : ''})`;
        }
    };
    applyDom();
    setTimeout(applyDom, 250);
    updatePanel();
}

// ---------------------------------------------------------------------------
// UI: floating panel
// ---------------------------------------------------------------------------

function getSourceLabel(record) {
    const source = String(record.source ?? '').toLowerCase();
    return SOURCE_LABELS[source] ?? (record.source || '—');
}

function thoughtsUnknownTitle(usage) {
    let title = tr('Backend did not report a thoughts breakdown (reasoning tokens may be included in Content)');
    if (Array.isArray(usage.keys) && usage.keys.length > 0) {
        title += `\n${tr('Reported usage keys')}: ${usage.keys.join(', ')}`;
    }
    return title;
}

function thoughtsZeroTitle(usage) {
    let title = tr('The backend explicitly reported 0 — thinking tokens are most likely counted inside Content');
    if (Array.isArray(usage.keys) && usage.keys.length > 0) {
        title += `\n${tr('Reported usage keys')}: ${usage.keys.join(', ')}`;
    }
    return title;
}

function getSpeedLabel(record) {
    const { usage, durationMs } = record;
    const generated = (usage?.content ?? 0) + (usage?.thoughts ?? 0);
    if (!generated || !durationMs) return null;
    const tps = generated / (durationMs / 1000);
    return `${tps.toFixed(1)} t/s · ${(durationMs / 1000).toFixed(1)}s`;
}

function buildLastCard(record) {
    if (!record) {
        return `<div class="ttu-empty">${esc(tr('No data yet — generate something.'))}</div>`;
    }

    const usage = record.usage ?? {};
    const speed = getSpeedLabel(record);
    const stLocal = record.stLocal;
    const trueOut = settings.badgeMode === BADGE_TOTAL && stLocal != null
        ? (usage.content ?? 0) + (usage.thoughts ?? 0)
        : (usage.content ?? null);
    let deltaHtml = '';
    if (stLocal != null && trueOut != null && trueOut > 0) {
        const delta = stLocal - trueOut;
        const cls = delta > 0 ? 'ttu-delta-up' : (delta < 0 ? 'ttu-delta-down' : 'ttu-delta-zero');
        deltaHtml = `<span class="ttu-delta ${cls}">${delta > 0 ? '+' : ''}${delta.toLocaleString()}</span>`;
    }

    const rows = [
        [tr('Model'), esc(record.model ?? '—')],
        [tr('Source'), esc(getSourceLabel(record))],
        [tr('Mode'), `${record.stream ? 'stream' : 'non-stream'}${record.type ? ` · ${esc(record.type)}` : ''}`],
        ...(settings.showInput !== false ? [
            [tr('Prompt'), fmtNum(usage.prompt) + (usage.cached ? ` <span class="ttu-muted">(${tr('Cached')}: ${fmtNum(usage.cached)})</span>` : '')],
        ] : []),
        [tr('Content'), fmtNum(usage.content)],
        [tr('Thoughts'), usage.thoughts == null
            ? `<span class="ttu-muted" title="${esc(thoughtsUnknownTitle(usage))}">${esc(tr('n/a'))}</span>`
            : `<span title="${usage.thoughts === 0 ? esc(thoughtsZeroTitle(usage)) : ''}">${fmtNum(usage.thoughts)}</span>`],
        ...(record.stream && (usage.thoughts ?? 0) > 0 ? [
            [tr('Summaries in stream'), record.summaries
                ? `<span title="${esc(tr('Thought summary parts arrived in the stream — SillyTavern can show them if "Request model reasoning" is on'))}">${esc(tr('Received'))}</span>`
                : `<span class="ttu-muted" title="${esc(tr('No thought parts arrived — the backend counted thinking but did not send its text (e.g. missing include_thoughts)'))}">${esc(tr('Not received'))}</span>`],
        ] : []),
        ...(settings.showInput !== false ? [
            [tr('Total'), fmtNum(usage.total) + (usage.prompt != null && usage.content != null ? ` <span class="ttu-muted">(${fmtNum(usage.prompt)} + ${fmtNum(usage.content)})</span>` : '')],
        ] : []),
        [tr('ST estimate (badge)'), stLocal != null ? `${fmtNum(stLocal)}t ${deltaHtml}` : `<span class="ttu-muted">${esc(tr('n/a'))}</span>`],
        [tr('Speed ≈'), speed ? esc(speed) : '—'],
    ];

    return rows.map(([label, value]) => `
        <div class="ttu-row">
            <div class="ttu-label">${esc(label)}</div>
            <div class="ttu-value">${value}</div>
        </div>
    `).join('');
}

function buildHistoryTable() {
    const history = Array.isArray(settings.history) ? settings.history : [];
    if (history.length === 0) {
        return '';
    }
    const showInput = settings.showInput !== false;
    const rows = history.map((record) => {
        const usage = record.usage ?? {};
        const time = new Date(record.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const title = [
            `${tr('Model')}: ${record.model ?? '—'}`,
            `${tr('Source')}: ${getSourceLabel(record)}`,
            `${tr('Mode')}: ${record.stream ? 'stream' : 'non-stream'}${record.type ? ` · ${record.type}` : ''}`,
            record.ttftMs != null ? `TTFT ≈ ${(record.ttftMs / 1000).toFixed(1)}s` : null,
            getSpeedLabel(record),
        ].filter(Boolean).join(' | ');
        return `
            <tr title="${esc(title)}">
                <td class="ttu-muted">${time}</td>
                <td>${esc(String(record.model ?? '—').split('/').pop())}</td>
                ${showInput ? `<td class="ttu-num">${fmtNum(usage.prompt)}</td>` : ''}
                <td class="ttu-num">${fmtNum(usage.content)}</td>
                <td class="ttu-num">${fmtNum(usage.thoughts)}</td>
                ${showInput ? `<td class="ttu-num">${fmtNum(usage.total)}</td>` : ''}
            </tr>
        `;
    }).join('');

    return `
        <table class="ttu-table">
            <thead>
                <tr>
                    <th>${esc(tr('Time'))}</th>
                    <th>${esc(tr('Model'))}</th>
                    ${showInput ? `<th>${esc(tr('In'))}</th>` : ''}
                    <th>${esc(tr('Out'))}</th>
                    <th>${esc(tr('Thoughts'))}</th>
                    ${showInput ? '<th>Σ</th>' : ''}
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

function updatePanel() {
    const panel = document.getElementById('trueTokenUsagePanel');
    if (!panel) return;
    const last = panel.querySelector('#ttu-last');
    if (last) last.innerHTML = buildLastCard(lastRecord);
    const history = panel.querySelector('#ttu-history');
    if (history) history.innerHTML = buildHistoryTable();
    updatePill();
}

/**
 * Compact one-line stats shared by the mobile pill and the top-bar chip.
 */
function buildPillStats() {
    const usage = lastRecord?.usage;
    if (!usage) {
        return '— —';
    }
    const parts = [];
    if (settings.showInput !== false && usage.prompt != null) {
        parts.push(`↑${usage.prompt.toLocaleString()}`);
    }
    parts.push(`↓${(usage.content ?? 0).toLocaleString()}`);
    parts.push(`💭${usage.thoughts == null ? '—' : usage.thoughts.toLocaleString()}`);
    const speed = getSpeedLabel(lastRecord);
    if (speed) {
        parts.push(`${speed.split(' ')[0]}t/s`);
    }
    return parts.join(' ');
}

/**
 * Refreshes the compact mobile pill above the chat and the top-bar chip with
 * the last request's numbers.
 */
function updatePill() {
    const stats = document.getElementById('ttu-pill-stats');
    if (stats) {
        stats.textContent = buildPillStats();
    }
    const chip = document.getElementById('ttu-bar-chip');
    if (chip) {
        chip.textContent = buildPillStats();
    }
}

function buildPill() {
    if (document.getElementById('ttu-pill')) return;
    const pill = $(`
        <div id="ttu-pill" class="ttu-pill" title="${esc(tr('True Token Usage'))}">
            <i class="fa-solid fa-chart-simple ttu-pill-icon"></i>
            <span id="ttu-pill-stats" class="ttu-pill-stats">— —</span>
            <i class="fa-solid fa-chevron-down ttu-pill-chevron"></i>
        </div>
    `);
    pill.on('click', () => showPanel());
    $('body').append(pill);
}

/**
 * Embeds the compact stats chip into the Chat Top Bar extension's bar (right
 * end). That extension loads first (loading_order 100 < ours), so the bar is
 * usually there already; a few delayed retries cover odd load orders without
 * polling forever.
 */
function buildBarChip(attempt = 0) {
    const bar = document.getElementById('extensionTopBar');
    if (!bar) {
        // No bar = the Chat Top Bar extension is not installed or disabled.
        // After the retries run out, refreshPillVisibility() lets the floating
        // pill take over on desktop as a fallback.
        if (attempt < 10) {
            setTimeout(() => buildBarChip(attempt + 1), 500);
        } else {
            refreshPillVisibility();
        }
        return;
    }
    if (document.getElementById('ttu-bar-chip')) return;
    const chip = document.createElement('div');
    chip.id = 'ttu-bar-chip';
    chip.className = 'ttu-bar-chip';
    chip.title = tr('True Token Usage');
    chip.textContent = '— —';
    chip.addEventListener('click', () => showPanel());
    bar.appendChild(chip);
    refreshPillVisibility();
}

function showPanel() {
    panelVisible = true;
    updateTopOffset();
    document.getElementById('trueTokenUsagePanel')?.classList.remove('hidden');
    refreshPillVisibility();
    // Close any open top-bar drawer (e.g. the extensions menu) — on mobile its
    // full-screen backdrop would otherwise bury the panel.
    const openDrawers = $('.openDrawer').not('.pinnedOpen');
    if (openDrawers.length) {
        openDrawers.toggleClass('closedDrawer openDrawer');
    }
}

function hidePanel() {
    panelVisible = false;
    document.getElementById('trueTokenUsagePanel')?.classList.add('hidden');
    refreshPillVisibility();
}

/**
 * The floating pill is opt-in (settings.showPill) and shown on narrow screens
 * only (CSS media); the top-bar chip is opt-in (settings.pillTopBar) and shown
 * on wide screens only. Both hide while the full panel is open. When the chip
 * is requested but the Chat Top Bar extension is missing, the pill takes over
 * on desktop too (ttu-pill-fallback), floating right under the navigation.
 */
function refreshPillVisibility() {
    const pill = document.getElementById('ttu-pill');
    if (pill) {
        const fallback = settings.pillTopBar && !document.getElementById('ttu-bar-chip');
        pill.classList.toggle('ttu-pill-fallback', fallback);
        pill.classList.toggle('hidden', panelVisible || !(settings.showPill || fallback));
    }
    const chip = document.getElementById('ttu-bar-chip');
    if (chip) {
        chip.classList.toggle('hidden', !settings.pillTopBar || panelVisible);
    }
}

const PULSE_MS = 1200;
let pulseTimer = null;

/**
 * Briefly highlights whichever pill/chip is visible to signal fresh data
 * without expanding the panel.
 */
function pulsePill() {
    const target = document.querySelector('.ttu-pill:not(.hidden), .ttu-bar-chip:not(.hidden)');
    if (!target) return;
    target.classList.remove('ttu-fresh');
    // Restart the CSS animation even on back-to-back generations.
    void target.offsetWidth;
    target.classList.add('ttu-fresh');
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => target.classList.remove('ttu-fresh'), PULSE_MS);
}

/**
 * Runs the selected after-generation action: highlight the pill/chip or open
 * the full panel.
 */
function applyAfterGeneration() {
    if (settings.afterGen === 'open') {
        showPanel();
    } else if (settings.afterGen === 'pulse') {
        pulsePill();
    }
}

/**
 * Measures where the chat content actually starts and exposes it as
 * --ttu-top-offset, so the pill and panel on narrow screens sit snugly against
 * the bottom of whatever bars are stacked above the chat (ST's top bar, Chat
 * Top Bar / connection profile rows, any other extension bars).
 */
function updateTopOffset() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    const chatTop = chat.getBoundingClientRect().top;
    // The bars above the chat are #chat's previous siblings in its container —
    // e.g. Chat Top Bar does sheld.insertBefore(topBar, chat). Hug the bottom
    // edge of the lowest one instead of the chat top (which may carry margins).
    let barBottom = 0;
    let el = chat.previousElementSibling;
    for (let guard = 0; el && guard < 10; el = el.previousElementSibling, guard++) {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > 0 && rect.bottom < window.innerHeight && rect.bottom > barBottom) {
            barBottom = rect.bottom;
        }
    }
    const top = barBottom > 0 ? barBottom : chatTop;
    if (top > 0) {
        document.documentElement.style.setProperty('--ttu-top-offset', `${Math.round(top) + 2}px`);
    }
}

let offsetTimer = null;

/**
 * Throttled re-measure — the observer below can fire in bursts (e.g. during
 * message streaming), but one measure per tick is plenty.
 */
function scheduleTopOffset() {
    if (offsetTimer) return;
    offsetTimer = setTimeout(() => {
        offsetTimer = null;
        updateTopOffset();
    }, 200);
}

/**
 * ST loads extension scripts with async=true, so the Chat Top Bar's rows may
 * be inserted after our first measurement — and their visibility toggles even
 * later (the connection profile row is restored on APP_READY). Watch the bar
 * stack around #chat and re-measure whenever it changes, plus a few delayed
 * re-checks to cover the load window.
 */
function watchBarStack() {
    const sheld = document.getElementById('sheld');
    if (!sheld) return;
    new MutationObserver(scheduleTopOffset).observe(sheld, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    for (const delay of [300, 1000, 2500]) {
        setTimeout(updateTopOffset, delay);
    }
}

function buildPanel() {
    if (document.getElementById('trueTokenUsagePanel')) return;

    const panel = $(`
        <div id="trueTokenUsagePanel" class="ttu-panel ${panelVisible ? '' : 'hidden'}">
            <div class="ttu-header">
                <i class="fa-solid fa-chart-simple"></i>
                <span>${esc(tr('True Token Usage'))}</span>
                <div class="ttu-header-actions">
                    <i id="ttu-copy" class="fa-solid fa-clipboard" title="${esc(tr('Copy last record as JSON'))}"></i>
                    <i id="ttu-clear" class="fa-solid fa-broom" title="${esc(tr('Clear history'))}"></i>
                    <i id="ttu-close" class="fa-solid fa-circle-xmark" title="${esc(tr('Close'))}"></i>
                </div>
            </div>
            <div class="ttu-body">
                <div class="ttu-section-title">${esc(tr('Last request'))}</div>
                <div id="ttu-last"></div>
                <div class="ttu-section-title">${esc(tr('History'))}</div>
                <div id="ttu-history"></div>
                <div class="ttu-hint">${esc(tr('Numbers come from the API response, not local estimates. Depending on the model, thinking tokens are either reported as Thoughts or lumped into Content — the delta vs the ST badge hints how much was hidden.'))}</div>
            </div>
        </div>
    `);

    panel.find('#ttu-close').on('click', hidePanel);
    panel.find('#ttu-clear').on('click', () => {
        settings.history = [];
        saveSettingsDebounced();
        updatePanel();
    });
    panel.find('#ttu-copy').on('click', () => {
        if (!lastRecord) return;
        navigator.clipboard?.writeText(JSON.stringify(lastRecord, null, 2));
        toastr.info(tr('Copied to clipboard'), tr('True Token Usage'));
    });

    $('body').append(panel);
    updatePanel();
}

// ---------------------------------------------------------------------------
// UI: extensions menu item + settings drawer
// ---------------------------------------------------------------------------

function addMenuButton() {
    const menuItem = $(`
        <div id="ttu-menu-item" class="list-group-item flex-container flexGap5">
            <div class="fa-solid fa-chart-simple extensionsMenuExtensionButton"></div>
            <span>${esc(tr('True Token Usage'))}</span>
        </div>
    `);
    menuItem.on('click', () => (panelVisible ? hidePanel() : showPanel()));
    $('#extensionsMenu').prepend(menuItem);
}

function addSettingsDrawer() {
    const html = $(`
        <div class="extension_settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>${esc(tr('True Token Usage'))}</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label">
                        <input id="ttu-enabled" type="checkbox" ${settings.enabled ? 'checked' : ''}/>
                        <span>${esc(tr('Enabled'))}</span>
                    </label>
                    <div class="ttu-setting">
                        <label for="ttu-badge-mode">${esc(tr('Message badge replacement'))}</label>
                        <select id="ttu-badge-mode" class="text_pole">
                            <option value="${BADGE_OFF}" ${settings.badgeMode === BADGE_OFF ? 'selected' : ''}>${esc(tr('Off'))}</option>
                            <option value="${BADGE_CONTENT}" ${settings.badgeMode === BADGE_CONTENT ? 'selected' : ''}>${esc(tr('Content only'))}</option>
                            <option value="${BADGE_TOTAL}" ${settings.badgeMode === BADGE_TOTAL ? 'selected' : ''}>${esc(tr('Content + thoughts'))}</option>
                        </select>
                    </div>
                    <div class="ttu-setting">
                        <label for="ttu-after-gen">${esc(tr('After each generation'))}</label>
                        <select id="ttu-after-gen" class="text_pole">
                            <option value="nothing" ${settings.afterGen === 'nothing' ? 'selected' : ''}>${esc(tr('Do nothing'))}</option>
                            <option value="pulse" ${settings.afterGen === 'pulse' ? 'selected' : ''}>${esc(tr('Highlight the pill'))}</option>
                            <option value="open" ${settings.afterGen === 'open' ? 'selected' : ''}>${esc(tr('Open the panel'))}</option>
                        </select>
                    </div>
                    <label class="checkbox_label">
                        <input id="ttu-show-input" type="checkbox" ${settings.showInput !== false ? 'checked' : ''}/>
                        <span>${esc(tr('Show input tokens (Prompt, Total)'))}</span>
                    </label>
                    <label class="checkbox_label">
                        <input id="ttu-show-pill" type="checkbox" ${settings.showPill ? 'checked' : ''}/>
                        <span>${esc(tr('Mobile pill (compact bar under the top bar)'))}</span>
                    </label>
                    <label class="checkbox_label">
                        <input id="ttu-pill-top-bar" type="checkbox" ${settings.pillTopBar ? 'checked' : ''}/>
                        <span>${esc(tr('Pill in the top bar (Chat Top Bar, desktop)'))}</span>
                    </label>
                    <div class="ttu-hint">${esc(tr('Embeds the compact stats chip at the right end of the Chat Top Bar extension bar on wide screens. Without that extension the pill floats above the chat instead. With "Highlight the pill" selected, fresh data pulses the chip or pill instead of opening the panel.'))}</div>
                    <label class="checkbox_label">
                        <input id="ttu-background" type="checkbox" ${settings.includeBackground ? 'checked' : ''}/>
                        <span>${esc(tr('Track background requests (quiet/impersonate)'))}</span>
                    </label>
                    <div class="ttu-setting">
                        <label for="ttu-history-size">${esc(tr('History size'))}</label>
                        <input id="ttu-history-size" class="text_pole" type="number" min="0" max="200" step="1" value="${Number(settings.historySize)}"/>
                    </div>
                    <div class="ttu-setting">
                        <label for="ttu-endpoints">${esc(tr('Endpoint patterns (one per line)'))}</label>
                        <textarea id="ttu-endpoints" class="text_pole textarea_compact" rows="3">${esc((settings.endpoints ?? []).join('\n'))}</textarea>
                    </div>
                    <label class="checkbox_label">
                        <input id="ttu-usage-inject" type="checkbox" ${settings.usageInjection ? 'checked' : ''}/>
                        <span>${esc(tr('Request usage in streams (include_usage)'))}</span>
                    </label>
                    <div class="ttu-setting">
                        <label for="ttu-usage-sources">${esc(tr('Sources for include_usage injection (comma separated)'))}</label>
                        <input id="ttu-usage-sources" class="text_pole" type="text" value="${esc((settings.usageSources ?? []).join(', '))}"/>
                    </div>
                    <label class="checkbox_label">
                        <input id="ttu-thinking-inject" type="checkbox" ${settings.thinkingInjection ? 'checked' : ''}/>
                        <span>${esc(tr('Auto thinking_config for Gemini on Custom (extra_body)'))}</span>
                    </label>
                    <label class="checkbox_label">
                        <input id="ttu-server-thinking" type="checkbox" ${settings.serverThinking ? 'checked' : ''}/>
                        <span>${esc(tr('Send thinking settings to server plugin (Google)'))}</span>
                    </label>
                    <div class="ttu-hint">${esc(tr('ST drops Reasoning Effort and Request model reasoning for Gemini on the Custom source, so gateways like LiteLLM never see them. When enabled, the extension maps them into extra_body.google.thinking_config automatically (skipped if the profile defines its own extra_body).'))}</div>
                    <div class="ttu-hint">${esc(tr('For the native Google sources the thinking config is built server-side, where UI extensions cannot reach. Install the bundled server plugin (plugins/ttu-gemini4-thinking, enableServerPlugins: true) and the extension will feed it the preset reasoning settings per request.'))}</div>
                    <div class="ttu-hint">${esc(tr('OpenAI-compatible backends omit the usage chunk in streams unless stream_options.include_usage is requested. The extension adds it to matching requests automatically.'))}</div>
                    <div class="ttu-hint">${esc(tr('Works best with streamed requests. Non-streamed Google responses lose usage on the server side. The badge replacement only applies to fresh replies.'))}</div>
                </div>
            </div>
        </div>
    `);

    html.find('#ttu-enabled').on('change', function () {
        settings.enabled = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });
    html.find('#ttu-badge-mode').on('change', function () {
        settings.badgeMode = String($(this).val());
        saveSettingsDebounced();
    });
    html.find('#ttu-after-gen').on('change', function () {
        settings.afterGen = String($(this).val());
        saveSettingsDebounced();
    });
    html.find('#ttu-show-input').on('change', function () {
        settings.showInput = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        updatePanel();
    });
    html.find('#ttu-show-pill').on('change', function () {
        settings.showPill = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        refreshPillVisibility();
    });
    html.find('#ttu-pill-top-bar').on('change', function () {
        settings.pillTopBar = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        refreshPillVisibility();
    });
    html.find('#ttu-background').on('change', function () {
        settings.includeBackground = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });
    html.find('#ttu-history-size').on('change', function () {
        const value = Number($(this).val());
        settings.historySize = Number.isFinite(value) ? Math.max(0, Math.min(200, Math.trunc(value))) : 20;
        $(this).val(settings.historySize);
        saveSettingsDebounced();
    });
    html.find('#ttu-endpoints').on('change', function () {
        settings.endpoints = String($(this).val()).split('\n').map(s => s.trim()).filter(Boolean);
        if (settings.endpoints.length === 0) {
            settings.endpoints = [...DEFAULT_ENDPOINTS];
            $(this).val(settings.endpoints.join('\n'));
        }
        saveSettingsDebounced();
    });
    html.find('#ttu-usage-inject').on('change', function () {
        settings.usageInjection = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });
    html.find('#ttu-usage-sources').on('change', function () {
        settings.usageSources = String($(this).val()).split(',').map(s => s.trim()).filter(Boolean);
        $(this).val(settings.usageSources.join(', '));
        saveSettingsDebounced();
    });
    html.find('#ttu-thinking-inject').on('change', function () {
        settings.thinkingInjection = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });
    html.find('#ttu-server-thinking').on('change', function () {
        settings.serverThinking = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
    });

    $('#extensions_settings2').append(html);
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

jQuery(() => {
    buildPanel();
    buildPill();
    buildBarChip();
    addMenuButton();
    addSettingsDrawer();
    refreshPillVisibility();
    updateTopOffset();
    watchBarStack();
    window.addEventListener('resize', updateTopOffset);
    for (const eventName of ['CHAT_LOADED', 'CHAT_CHANGED']) {
        if (event_types[eventName]) {
            eventSource.on(event_types[eventName], updateTopOffset);
        }
    }

    eventSource.on(event_types.GENERATION_STARTED, (type, params, dryRun) => {
        genContext = {
            type: type ?? null,
            background: Boolean(params?.quiet_prompt) || type === 'quiet',
            dryRun: Boolean(dryRun),
            startedAt: Date.now(),
        };
        lastAppliedKey = null;
    });

    // OpenAI-compatible backends omit the usage chunk in streams unless asked for it.
    // ST never sends stream_options and the server body whitelist would drop it anyway,
    // so inject it through custom_include_body (the server merges it into the request).
    eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, (generate_data) => {
        try {
            if (!settings.enabled || !settings.usageInjection) return;
            if (generate_data?.stream !== true) return;
            const source = String(generate_data?.chat_completion_source ?? '').toLowerCase();
            const allowed = (Array.isArray(settings.usageSources) ? settings.usageSources : ['custom'])
                .map(s => String(s).trim().toLowerCase())
                .filter(Boolean);
            if (!allowed.includes(source)) return;
            const existing = typeof generate_data.custom_include_body === 'string' ? generate_data.custom_include_body.trim() : '';
            if (/stream_options\s*:/.test(existing)) return; // already configured by the user
            const injection = 'stream_options:\n  include_usage: true';
            generate_data.custom_include_body = existing ? `${existing}\n${injection}` : injection;
            log('requested usage chunk (stream_options.include_usage) for source', source);
        } catch (error) {
            log('usage injection failed', error);
        }
    });

    // Google-native thinking parameters only reach LiteLLM-style gateways via
    // extra_body.google.thinking_config. ST forwards reasoning_effort for Custom
    // sources only to OpenAI reasoning models / koboldcpp and drops include_reasoning
    // entirely, so map the preset reasoning controls here instead.
    const THINKING_LEVEL_MAP = { min: 'low', low: 'low', medium: 'medium', high: 'high' };

    function resolveThinkingLevel(model) {
        const effort = String(oai_settings.reasoning_effort ?? 'auto');
        if (effort === 'auto') return null;
        if (effort === 'max') {
            // XHIGH exists only on Gemini 4 Neon / Hydrogen; other models reject it with 400
            return /neon|hydrogen/i.test(model) ? 'xhigh' : 'high';
        }
        return THINKING_LEVEL_MAP[effort] ?? null;
    }

    eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, (generate_data) => {
        try {
            if (!settings.enabled || !settings.thinkingInjection) return;
            const source = String(generate_data?.chat_completion_source ?? '').toLowerCase();
            if (source !== 'custom') return;
            const model = String(generate_data?.model ?? '');
            if (!/gemini/i.test(model)) return;
            const existing = typeof generate_data.custom_include_body === 'string' ? generate_data.custom_include_body.trim() : '';
            if (/thinking_config|extra_body\s*:/.test(existing)) return; // the profile configures it manually
            const includeThoughts = Boolean(oai_settings.show_thoughts);
            const level = resolveThinkingLevel(model);
            if (!includeThoughts && !level) return;
            const lines = ['extra_body:', '  google:', '    thinking_config:'];
            if (level) lines.push(`      thinking_level: ${level}`);
            lines.push(`      include_thoughts: ${includeThoughts}`);
            generate_data.custom_include_body = existing ? `${existing}\n${lines.join('\n')}` : lines.join('\n');
            log('injected extra_body.google.thinking_config for', model, { level, includeThoughts });
        } catch (error) {
            log('thinking injection failed', error);
        }
    });

    // The thinking config for the native Google sources is built server-side, where UI
    // extensions cannot reach. If the ttu-gemini4-thinking server plugin is installed
    // (plugins/ttu-gemini4-thinking), feed it the preset reasoning settings per request —
    // or, when the toggle is off, explicitly tell it to not inject anything.
    eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, async (generate_data) => {
        try {
            if (!settings.enabled) return;
            const source = String(generate_data?.chat_completion_source ?? '').toLowerCase();
            if (source !== 'makersuite' && source !== 'vertexai') return;
            const model = String(generate_data?.model ?? '');
            if (!/^gemini-4[.\d]*-(carbon|neon|hydrogen)/.test(model)) return;
            let body;
            if (settings.serverThinking) {
                body = { model, includeThoughts: Boolean(oai_settings.show_thoughts), level: resolveThinkingLevel(model) };
            } else {
                body = { model, disabled: true };
            }
            // ST awaits this handler before sending the request — awaiting the POST
            // guarantees the plugin has fresh state before the generation reaches it.
            await fetch('/api/plugins/ttu-gemini4-thinking/state', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify(body),
            });
            log('posted thinking state for', model, body);
        } catch (error) {
            log('server thinking state failed', error);
        }
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);

    log('loaded');
});
