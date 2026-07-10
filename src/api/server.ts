import { spawn } from 'node:child_process';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { platform } from 'node:os';
import { grokCliAuthPath } from '../auth/cliAuth.js';
import { beginGrokBuildOAuth, fetchGrokUserProfile } from '../auth/oauth.js';
import { payloadHasInputImage } from '../payload/sanitize.js';
import {
  accountFromOAuthCredentials,
  accountGroupFromHeaders,
  accountKey,
  accountRetryLimit,
  accountSummariesWithQuota,
  accountToken,
  activateAccountAsCliLogin,
  exportAccountPoolJson,
  type GrokAccount,
  type GrokAccountPool,
  importAccountsToPoolFile,
  importGrokCliAuthToPoolFile,
  removeAccountFromPoolFile,
  requestRetryLimit,
  resolveAccountPool,
  saveAccountToPoolFile,
  selectAccount,
  shouldRetryWithAnotherAccount,
} from './accounts.js';
import {
  adminPasswordRequired,
  adminSessionCookieHeader,
  adminUnlockError,
  clearAdminSessionCookieHeader,
  createAdminSessionToken,
  deploySecuritySummary,
  passwordsMatch,
  resolveAdminPassword,
  resolveApiHost,
} from './adminSecurity.js';
import {
  type AnthropicApiEnvironment,
  AnthropicApiError,
  anthropicErrorResponse,
  anthropicMessagesToResponsesPayload,
  anthropicModelsPayload,
  anthropicToolNamesFromRequest,
  clientAuthError,
  countAnthropicTokens,
  DEFAULT_PROXY_API_KEY,
  grokResponsesHeaders,
  openAIChatCompletionToAnthropicMessages,
  openAIToolNamesFromRequest,
  resolveProxyApiKey,
  responsesJsonToAnthropicMessage,
  responsesJsonToOpenAIChatCompletion,
  responsesStreamToAnthropicSse,
  responsesStreamToOpenAIChatCompletionsSse,
  sessionIdFromHeaders,
  type ToolUseConversionOptions,
  upstreamResponsesUrl,
} from './anthropic.js';
import {
  isWebSearchOnlyRequest,
  nativeWebSearchResponsesPayload,
  webSearchAnthropicResponse,
  webSearchAnthropicResponseFromGrok,
} from './websearch.js';

export type AnthropicApiHandlerOptions = {
  cwd?: string;
  env?: AnthropicApiEnvironment;
  fetch?: typeof fetch;
};

export type AnthropicApiServerOptions = AnthropicApiHandlerOptions & {
  host?: string;
  port?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value !== 'number' || !Number.isFinite(value) ? undefined : value;
}

function normalizedPath(request: Request) {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
  return pathname || '/';
}

async function requestJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AnthropicApiError(400, 'invalid_request_error', 'Request body must be valid JSON.');
  }
}

async function upstreamErrorResponse(response: Response) {
  const text = await response.text();
  let message = text.trim() || `Upstream Grok Build request failed with ${response.status}.`;

  try {
    const payload = JSON.parse(text) as unknown;
    if (
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      payload.error &&
      typeof payload.error === 'object' &&
      'message' in payload.error &&
      typeof payload.error.message === 'string'
    ) {
      message = payload.error.message;
    }
  } catch {
    // Keep the upstream text body as the message.
  }

  return anthropicErrorResponse(response.status, message);
}

function routeIsMessages(pathname: string) {
  return pathname === '/v1/messages' || pathname === '/cc/v1/messages';
}

function routeIsChatCompletions(pathname: string) {
  return pathname === '/v1/chat/completions';
}

function routeIsCountTokens(pathname: string) {
  return pathname === '/v1/messages/count_tokens' || pathname === '/cc/v1/messages/count_tokens';
}

type LoginSession = {
  id: string;
  group: string;
  url: string;
  instructions: string;
  status: 'pending' | 'success' | 'failed';
  createdAt: number;
  expiresAt: number;
  account?: ReturnType<typeof accountFromOAuthCredentials>;
  error?: string;
  savedToPool?: boolean;
  saveError?: string;
};

const loginSessions = new Map<string, LoginSession>();
const LOGIN_SESSION_TTL_MS = 10 * 60_000;

function cleanupLoginSessions() {
  const now = Date.now();
  for (const [id, session] of loginSessions) {
    if (session.expiresAt <= now) loginSessions.delete(id);
  }
}

function loginPage() {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Grok Build admin</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      color-scheme: light dark;
      --bg: #FCF9F6;
      --bg-elevated: #ffffff;
      --bg-soft: #F5EFE8;
      --text: #1c1917;
      --text-muted: #78716c;
      --border: rgba(28, 25, 23, 0.08);
      --border-strong: rgba(28, 25, 23, 0.14);
      --accent: #E56A4A;
      --accent-hover: #d45738;
      --accent-soft: #E56A4A1a;
      --accent-2: #FF6B35;
      --ok: #22c55e;
      --ok-soft: #22c55e1a;
      --warn: #f59e0b;
      --warn-soft: #f59e0b1a;
      --danger: #ef4444;
      --danger-soft: #ef44441a;
      --info: #3b82f6;
      --info-soft: #3b82f61a;
      --shadow: 0 1px 2px rgba(28,25,23,.04), 0 8px 24px rgba(28,25,23,.06);
      --radius: 14px;
      --radius-sm: 10px;
      --font: Inter, -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #141210;
        --bg-elevated: #1c1917;
        --bg-soft: #292524;
        --text: #fafaf9;
        --text-muted: #a8a29e;
        --border: rgba(250, 250, 249, 0.08);
        --border-strong: rgba(250, 250, 249, 0.14);
        --shadow: 0 1px 2px rgba(0,0,0,.3), 0 12px 32px rgba(0,0,0,.35);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh;
      font-family: var(--font);
      background:
        radial-gradient(1200px 500px at 10% -10%, #E56A4A22, transparent 55%),
        radial-gradient(900px 400px at 100% 0%, #3b82f61a, transparent 50%),
        var(--bg);
      color: var(--text);
      -webkit-font-smoothing: antialiased;
    }
    main { width: min(1180px, calc(100vw - 32px)); margin: 0 auto; padding: 28px 0 48px; display: grid; gap: 20px; }
    .topbar {
      display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
      padding: 14px 18px; border: 1px solid var(--border); border-radius: 999px;
      background: color-mix(in srgb, var(--bg-elevated) 88%, transparent);
      backdrop-filter: blur(12px); box-shadow: var(--shadow);
      position: sticky; top: 12px; z-index: 20;
    }
    .brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .brand-mark {
      width: 38px; height: 38px; border-radius: 12px; flex: none;
      display: grid; place-items: center; color: #fff; font-weight: 800; font-size: 15px;
      background: linear-gradient(135deg, var(--accent) 0%, var(--accent-2) 100%);
      box-shadow: 0 6px 16px #E56A4A44;
    }
    .brand h1 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
    .brand p { margin: 2px 0 0; font-size: 12px; color: var(--text-muted); line-height: 1.3; }
    .top-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    h2, h3, p { margin: 0; }
    h2 { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
    h3 { font-size: 14px; font-weight: 650; letter-spacing: -0.01em; word-break: break-all; }
    .muted, p.muted { color: var(--text-muted); line-height: 1.5; font-size: 13px; }
    .stats {
      display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px;
    }
    .gate {
      position: fixed; inset: 0; z-index: 50; display: none; place-items: center;
      padding: 24px; background: color-mix(in srgb, var(--bg) 72%, transparent);
      backdrop-filter: blur(10px);
    }
    .gate.open { display: grid; }
    .gate-card {
      width: min(420px, 100%); background: var(--bg-elevated); border: 1px solid var(--border);
      border-radius: calc(var(--radius) + 4px); padding: 22px; box-shadow: var(--shadow);
      display: grid; gap: 14px;
    }
    .gate-card h2 { font-size: 18px; }
    .deploy-pill {
      display: inline-flex; align-items: center; gap: 6px; border-radius: 999px;
      padding: 5px 10px; font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: .05em; border: 1px solid var(--border); background: var(--bg-soft);
      color: var(--text-muted);
    }
    .deploy-pill.vps { background: var(--info-soft); color: #1d4ed8; border-color: transparent; }
    .deploy-pill.local { background: var(--ok-soft); color: #15803d; border-color: transparent; }
    .tip-list { margin: 0; padding-left: 18px; color: var(--text-muted); font-size: 12px; line-height: 1.5; }
    .stat {
      background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius);
      padding: 14px 16px; box-shadow: var(--shadow); display: grid; gap: 4px;
    }
    .stat-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--text-muted); }
    .stat-value { font-size: 22px; font-weight: 800; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
    .stat-value.accent { color: var(--accent); }
    .grid { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(300px, 0.8fr); gap: 16px; align-items: start; }
    .stack { display: grid; gap: 16px; }
    .card {
      background: var(--bg-elevated); border: 1px solid var(--border); border-radius: var(--radius);
      padding: 18px; display: grid; gap: 14px; box-shadow: var(--shadow);
    }
    .card-head { display: flex; align-items: start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .card-head .sub { margin-top: 4px; }
    label { display: grid; gap: 7px; font-size: 12px; font-weight: 650; color: var(--text); }
    input, textarea, select {
      width: 100%; border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
      padding: 11px 12px; font: inherit; font-size: 13px; background: var(--bg); color: var(--text);
      outline: none; transition: border-color .15s, box-shadow .15s;
    }
    input:focus, textarea:focus, select:focus {
      border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
      box-shadow: 0 0 0 3px var(--accent-soft);
    }
    textarea {
      min-height: 140px; resize: vertical; font-family: var(--mono); font-size: 12px; line-height: 1.5;
      background: var(--bg-soft);
    }
    button, a.button, .file-btn {
      appearance: none; border: 1px solid transparent; border-radius: 999px;
      padding: 10px 14px; font: inherit; font-size: 13px; font-weight: 650;
      background: var(--accent); color: #fff; text-decoration: none; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      transition: transform .12s ease, background .12s ease, border-color .12s ease, opacity .12s;
      white-space: nowrap;
    }
    button:hover, a.button:hover, .file-btn:hover { background: var(--accent-hover); }
    button:active, a.button:active { transform: translateY(1px); }
    button.secondary, a.secondary, .file-btn {
      background: var(--bg); color: var(--text); border-color: var(--border-strong);
    }
    button.secondary:hover, a.secondary:hover, .file-btn:hover {
      background: var(--bg-soft); border-color: color-mix(in srgb, var(--accent) 35%, var(--border-strong));
    }
    button.ghost { background: transparent; color: var(--text-muted); border-color: transparent; padding-inline: 10px; }
    button.ghost:hover { background: var(--bg-soft); color: var(--text); }
    button.danger { background: var(--danger-soft); color: var(--danger); border-color: transparent; }
    button.danger:hover { background: color-mix(in srgb, var(--danger) 22%, transparent); }
    button:disabled { opacity: .5; cursor: not-allowed; transform: none; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .hidden { display: none !important; }
    .status {
      min-height: 20px; font-size: 13px; color: var(--text-muted);
      padding: 10px 12px; border-radius: var(--radius-sm); background: var(--bg-soft);
      border: 1px dashed var(--border-strong);
    }
    .status.ok { color: #15803d; background: var(--ok-soft); border-style: solid; border-color: transparent; }
    .status.err { color: #b91c1c; background: var(--danger-soft); border-style: solid; border-color: transparent; }
    .records { display: grid; gap: 12px; }
    .record {
      border: 1px solid var(--border); border-radius: var(--radius); padding: 14px;
      display: grid; gap: 12px; background: linear-gradient(180deg, var(--bg-elevated), var(--bg));
      transition: border-color .15s, box-shadow .15s;
    }
    .record:hover { border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); box-shadow: var(--shadow); }
    .record.active-cli { border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); box-shadow: 0 0 0 3px var(--ok-soft); }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .identity { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .avatar {
      width: 40px; height: 40px; border-radius: 12px; flex: none;
      display: grid; place-items: center; font-weight: 800; font-size: 13px; color: var(--accent);
      background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 18%, transparent);
    }
    .identity-meta { min-width: 0; display: grid; gap: 3px; }
    .identity-meta .sub { font-size: 12px; color: var(--text-muted); }
    .tag {
      display: inline-flex; align-items: center; gap: 4px;
      border-radius: 999px; padding: 4px 9px; font-size: 11px; font-weight: 650;
      background: var(--bg-soft); color: var(--text-muted); border: 1px solid var(--border);
    }
    .tag.ok { background: var(--ok-soft); color: #15803d; border-color: transparent; }
    .tag.info { background: var(--info-soft); color: #1d4ed8; border-color: transparent; }
    .tag.warn { background: var(--warn-soft); color: #b45309; border-color: transparent; }
    .tag.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    code { font-family: var(--mono); font-size: 12px; }
    .quota { display: grid; gap: 6px; }
    .quota-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .quota-pct { font-variant-numeric: tabular-nums; font-weight: 800; font-size: 18px; letter-spacing: -0.03em; }
    .quota-meta { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
    .progress-track {
      width: 100%; height: 8px; border-radius: 999px; overflow: hidden;
      background: var(--bg-soft); border: 1px solid var(--border);
    }
    .progress-fill {
      height: 100%; width: 0%; border-radius: 999px; min-width: 0;
      background: linear-gradient(90deg, var(--accent), var(--accent-2));
      transition: width .25s ease;
    }
    .progress-fill.mid { background: linear-gradient(90deg, #f59e0b, #f97316); }
    .progress-fill.high { background: linear-gradient(90deg, #f97316, #ef4444); }
    .progress-fill.critical { background: linear-gradient(90deg, #ef4444, #b91c1c); }
    .quota-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .empty {
      border: 1px dashed var(--border-strong); border-radius: var(--radius); padding: 28px 18px;
      text-align: center; color: var(--text-muted); display: grid; gap: 8px; justify-items: center;
      background: var(--bg-soft);
    }
    .empty strong { color: var(--text); }
    .hint { font-size: 12px; color: var(--text-muted); line-height: 1.45; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
    details.advanced summary {
      cursor: pointer; font-size: 12px; font-weight: 650; color: var(--text-muted); list-style: none;
    }
    details.advanced summary::-webkit-details-marker { display: none; }
    details.advanced[open] summary { margin-bottom: 10px; color: var(--text); }
    @media (max-width: 900px) {
      .grid, .stats, .quota-grid { grid-template-columns: 1fr; }
      .topbar { border-radius: var(--radius); }
    }
  </style>
</head>
<body>
  <div id="admin-gate" class="gate" aria-hidden="true">
    <form id="unlock-form" class="gate-card">
      <div>
        <div class="deploy-pill" id="gate-mode-pill">local</div>
        <h2 style="margin-top:10px">Unlock admin</h2>
        <p class="muted sub">Optional password is enabled on this server. Leave unset for open local use.</p>
      </div>
      <label>Admin password
        <input id="admin-password" name="password" type="password" autocomplete="current-password" placeholder="GROK_BUILD_ADMIN_PASSWORD">
      </label>
      <div class="actions">
        <button id="unlock" type="submit">Unlock</button>
      </div>
      <div id="unlock-status" class="status">Password required for management actions.</div>
    </form>
  </div>
  <main>
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">G</div>
        <div>
          <h1>Grok Build admin</h1>
          <p>Multi-account pool · quota · CLI switch</p>
        </div>
      </div>
      <div class="top-actions actions">
        <span id="deploy-pill" class="deploy-pill local">local</span>
        <button id="lock-admin" type="button" class="secondary hidden">Lock</button>
        <button id="export-json" type="button" class="secondary">Export</button>
        <button id="import-cli" type="button" class="secondary">Import CLI</button>
        <button id="refresh" type="button" class="secondary">Refresh</button>
      </div>
    </header>

    <section class="stats" aria-label="Pool overview">
      <div class="stat"><div class="stat-label">Accounts</div><div id="stat-accounts" class="stat-value accent">—</div></div>
      <div class="stat"><div class="stat-label">Rotation</div><div id="stat-mode" class="stat-value" style="font-size:16px">—</div></div>
      <div class="stat"><div class="stat-label">CLI active</div><div id="stat-cli" class="stat-value" style="font-size:14px;word-break:break-all">—</div></div>
      <div class="stat"><div class="stat-label">Source</div><div id="stat-source" class="stat-value" style="font-size:14px">—</div></div>
      <div class="stat"><div class="stat-label">Deploy</div><div id="stat-deploy" class="stat-value" style="font-size:14px">—</div></div>
    </section>

    <div class="grid">
      <div class="stack">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Accounts</h2>
              <p id="pool-meta" class="muted sub">Enter the proxy API key to load accounts and quota.</p>
            </div>
            <span class="tag accent">pool</span>
          </div>
          <div id="accounts" class="records"></div>
          <div id="import-json-panel" class="hidden" style="display:grid;gap:14px;padding-top:4px;border-top:1px solid var(--border)">
            <div>
              <h2>Import JSON</h2>
              <p class="muted sub">Paste an exported accounts file into the accounts pool.</p>
            </div>
            <label>Accounts JSON
              <textarea id="import-json" placeholder='{"mode":"balanced","groups":[{"id":"default","accounts":[{"id":"...","access":"...","refresh":"..."}]}]}'></textarea>
            </label>
            <label>Import mode
              <select id="import-mode">
                <option value="merge">Merge (update / add)</option>
                <option value="replace">Replace all</option>
              </select>
            </label>
            <div class="actions">
              <button id="import-json-btn" type="button">Import JSON</button>
              <label class="file-btn">
                Load file
                <input id="import-file" type="file" accept="application/json,.json" class="hidden">
              </label>
            </div>
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Add account</h2>
              <p class="muted sub">OAuth opens auth.x.ai — email is fetched and auto-saved.</p>
            </div>
          </div>
          <form id="login-form" class="stack" style="gap:12px">
            <label>Account group
              <input id="group" name="group" autocomplete="off" placeholder="default" value="default">
            </label>
            <div class="actions">
              <button id="oauth" type="button">Login with xAI</button>
              <button id="start" type="submit" class="secondary">Create + open login</button>
            </div>
            <div class="actions">
              <button id="private" type="button" class="secondary" disabled>Open private login</button>
              <a id="normal" class="button secondary hidden" target="_blank" rel="noreferrer">Open login URL</a>
            </div>
            <div id="status" class="status">Ready to add a Grok account.</div>
          </form>
          <div id="result" class="hidden" style="display:grid;gap:12px">
            <label>Account JSON
              <textarea id="account-json" readonly></textarea>
            </label>
            <div class="actions">
              <button id="save" type="button">Save to account file</button>
              <button id="copy" type="button" class="secondary">Copy JSON</button>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Proxy</h2>
              <p class="muted sub">One client API key protects the gateway — not your xAI token.</p>
            </div>
            <span class="tag info">clients</span>
          </div>
          <label>Proxy API key
            <input id="api-key" name="apiKey" type="password" autocomplete="off" placeholder="local-client-key">
          </label>
          <div class="actions">
            <button id="show-key" type="button" class="secondary">Show / hide</button>
            <button id="copy-key" type="button" class="secondary">Copy key</button>
            <button id="copy-proxy" type="button" class="secondary">Copy client config</button>
          </div>
          <div id="proxy-meta" class="muted">Loading proxy settings...</div>
          <details class="advanced">
            <summary>Client config JSON</summary>
            <label class="hidden" aria-hidden="true">Client config</label>
            <textarea id="proxy-config" readonly></textarea>
          </details>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Deploy & security</h2>
              <p class="muted sub">Local by default. VPS + optional password only when you opt in.</p>
            </div>
            <span id="security-tag" class="tag">open</span>
          </div>
          <div id="deploy-meta" class="muted">Loading deploy mode...</div>
          <ul id="deploy-tips" class="tip-list"></ul>
          <p class="hint">
            Local: <code>GROK_BUILD_DEPLOY_MODE=local</code> (default).<br>
            VPS: <code>GROK_BUILD_DEPLOY_MODE=vps</code> + public callback host.<br>
            Optional lock: <code>GROK_BUILD_ADMIN_PASSWORD=...</code> (unset = no password).
          </p>
        </section>
      </div>
    </div>
  </main>
  <script>
    const KEY_STORAGE = 'grok-build-proxy-api-key';
    const form = document.querySelector('#login-form');
    const status = document.querySelector('#status');
    const poolMeta = document.querySelector('#pool-meta');
    const proxyMeta = document.querySelector('#proxy-meta');
    const proxyConfig = document.querySelector('#proxy-config');
    const accounts = document.querySelector('#accounts');
    const refreshButton = document.querySelector('#refresh');
    const exportJsonButton = document.querySelector('#export-json');
    const importCliButton = document.querySelector('#import-cli');
    const importJsonPanel = document.querySelector('#import-json-panel');
    const importJsonArea = document.querySelector('#import-json');
    const importModeSelect = document.querySelector('#import-mode');
    const importJsonButton = document.querySelector('#import-json-btn');
    const importFileInput = document.querySelector('#import-file');
    const oauthButton = document.querySelector('#oauth');
    const privateButton = document.querySelector('#private');
    const normalLink = document.querySelector('#normal');
    const result = document.querySelector('#result');
    const accountJson = document.querySelector('#account-json');
    const copyButton = document.querySelector('#copy');
    const saveButton = document.querySelector('#save');
    const apiKeyInput = document.querySelector('#api-key');
    const showKeyButton = document.querySelector('#show-key');
    const copyKeyButton = document.querySelector('#copy-key');
    const copyProxyButton = document.querySelector('#copy-proxy');
    const groupInput = document.querySelector('#group');
    const statAccounts = document.querySelector('#stat-accounts');
    const statMode = document.querySelector('#stat-mode');
    const statCli = document.querySelector('#stat-cli');
    const statSource = document.querySelector('#stat-source');
    const statDeploy = document.querySelector('#stat-deploy');
    const deployPill = document.querySelector('#deploy-pill');
    const gateModePill = document.querySelector('#gate-mode-pill');
    const adminGate = document.querySelector('#admin-gate');
    const unlockForm = document.querySelector('#unlock-form');
    const unlockStatus = document.querySelector('#unlock-status');
    const adminPasswordInput = document.querySelector('#admin-password');
    const lockAdminButton = document.querySelector('#lock-admin');
    const deployMeta = document.querySelector('#deploy-meta');
    const deployTips = document.querySelector('#deploy-tips');
    const securityTag = document.querySelector('#security-tag');
    let sessionId;
    let timer;
    let latestAccount;
    let canLogout = false;
    let canUseCli = false;
    let passwordRequired = false;
    let unlocked = true;

    const setStatus = (message, tone) => {
      status.textContent = message;
      status.classList.remove('ok', 'err');
      if (tone) status.classList.add(tone);
    };

    const setUnlockStatus = (message, tone) => {
      unlockStatus.textContent = message;
      unlockStatus.classList.remove('ok', 'err');
      if (tone) unlockStatus.classList.add(tone);
    };

    const applyDeploySummary = (payload) => {
      const mode = payload.deployMode || 'local';
      passwordRequired = !!payload.adminPasswordRequired;
      unlocked = !passwordRequired || !!payload.adminUnlocked;
      if (statDeploy) statDeploy.textContent = mode;
      if (deployPill) {
        deployPill.textContent = mode;
        deployPill.classList.toggle('vps', mode === 'vps');
        deployPill.classList.toggle('local', mode !== 'vps');
      }
      if (gateModePill) {
        gateModePill.textContent = mode;
        gateModePill.classList.toggle('vps', mode === 'vps');
        gateModePill.classList.toggle('local', mode !== 'vps');
      }
      if (securityTag) {
        securityTag.textContent = passwordRequired ? (unlocked ? 'unlocked' : 'locked') : 'open';
        securityTag.className = 'tag ' + (passwordRequired ? (unlocked ? 'ok' : 'warn') : 'info');
      }
      if (lockAdminButton) {
        if (passwordRequired) lockAdminButton.classList.remove('hidden');
        else lockAdminButton.classList.add('hidden');
        lockAdminButton.disabled = !unlocked;
      }
      if (adminGate) {
        adminGate.classList.toggle('open', passwordRequired && !unlocked);
        adminGate.setAttribute('aria-hidden', passwordRequired && !unlocked ? 'false' : 'true');
      }
      if (deployMeta) {
        deployMeta.textContent =
          'Mode ' + mode +
          ' · host ' + (payload.apiHost || '—') +
          ' · admin password ' + (passwordRequired ? 'enabled' : 'off (default)') +
          (payload.callbackPublicHost ? ' · callback ' + (payload.callbackProtocol || 'http') + '://' + payload.callbackPublicHost + ':' + (payload.callbackPublicPort || '56122') : '');
      }
      if (deployTips) {
        deployTips.innerHTML = '';
        for (const tip of payload.tips || []) {
          const item = document.createElement('li');
          item.textContent = tip;
          deployTips.appendChild(item);
        }
      }
    };

    const initials = (value) => {
      const text = String(value || '?');
      if (text.includes('@')) return text[0].toUpperCase();
      return text.slice(0, 2).toUpperCase();
    };

    const proxyBaseUrl = () => new URL('/v1', window.location.origin).toString().replace(/\\/+$/, '');

    const headers = () => {
      const apiKey = apiKeyInput.value.trim();
      return apiKey
        ? { 'content-type': 'application/json', 'x-api-key': apiKey }
        : { 'content-type': 'application/json' };
    };

    const renderProxyConfig = () => {
      const apiKey = apiKeyInput.value.trim() || 'local-client-key';
      proxyConfig.value = JSON.stringify({
        baseURL: proxyBaseUrl(),
        apiKey
      }, null, 2);
    };

    const persistKey = () => {
      const value = apiKeyInput.value.trim();
      if (value) localStorage.setItem(KEY_STORAGE, value);
      else localStorage.removeItem(KEY_STORAGE);
      renderProxyConfig();
    };

    const escapeHtml = (value) => String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');

    const renderAccounts = (payload) => {
      const sourceLabel = payload.source === 'grok-cli'
        ? 'Grok CLI'
        : payload.source === 'accounts-file'
          ? 'accounts file'
          : payload.source || 'none';
      const activeCli = (payload.accounts || []).find((account) => account.cliActive);
      const metaParts = [
        sourceLabel,
        payload.sourcePath || null,
        payload.cliAuthPath ? 'CLI: ' + payload.cliAuthPath : null,
      ].filter(Boolean);
      poolMeta.textContent = metaParts.join(' · ');
      if (statAccounts) statAccounts.textContent = String(payload.accounts?.length || 0);
      if (statMode) statMode.textContent = payload.mode || '—';
      if (statCli) statCli.textContent = activeCli?.id || 'none';
      if (statSource) statSource.textContent = sourceLabel;
      canLogout = !!payload.canLogout;
      canUseCli = !!payload.canUseCli;
      importCliButton.disabled = !payload.canImportCli;
      exportJsonButton.disabled = !payload.canExportJson;
      if (payload.canImportJson) {
        importJsonPanel.classList.remove('hidden');
        importJsonButton.disabled = false;
        importFileInput.disabled = false;
      } else {
        importJsonPanel.classList.add('hidden');
        importJsonButton.disabled = true;
        importFileInput.disabled = true;
      }
      accounts.innerHTML = '';
      if (!payload.accounts?.length) {
        accounts.innerHTML =
          '<div class="empty">' +
            '<strong>No accounts yet</strong>' +
            '<span>Use <strong>Login with xAI</strong> on the right, or import <code>grok login</code>.</span>' +
          '</div>';
        return;
      }
      const quotaTone = (percent) => {
        if (percent >= 90) return 'critical';
        if (percent >= 75) return 'high';
        if (percent >= 50) return 'mid';
        return '';
      };

      const quotaBar = (bar, error) => {
        if (!bar) {
          return error
            ? '<div class="quota-meta">' + escapeHtml(error) + '</div>'
            : '';
        }
        const percent = Math.max(0, Math.min(100, Number(bar.percentUsed) || 0));
        const barWidth = Math.max(percent < 1 && percent > 0 ? 1 : 0, Math.min(100, percent));
        const tone = quotaTone(percent);
        const label = bar.label || (bar.period === 'weekly' ? 'Weekly SuperGrok' : 'Monthly credits');
        const detail = bar.period === 'weekly'
          ? (bar.productUsage || []).map((p) => p.product + ' ' + p.usagePercent + '%').join(' · ') ||
            percent + '% weekly'
          : (bar.used != null && bar.limit != null
              ? bar.used.toLocaleString() + ' / ' + bar.limit.toLocaleString() +
                (bar.remaining != null ? ' · ' + bar.remaining.toLocaleString() + ' left' : '')
              : percent + '% used');
        return (
          '<div class="quota" role="group" aria-label="' + escapeHtml(label) + '">' +
            '<div class="quota-head">' +
              '<span class="quota-pct">' + percent + '%</span>' +
              '<span class="quota-meta">' + escapeHtml(label) + '</span>' +
            '</div>' +
            '<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '" aria-label="' + escapeHtml(label) + ' ' + percent + ' percent used">' +
              '<div class="progress-fill' + (tone ? ' ' + tone : '') + '" style="width:' + barWidth + '%"></div>' +
            '</div>' +
            '<div class="quota-meta">' + escapeHtml(detail) + '</div>' +
            '<div class="quota-meta">Resets ' + new Date(bar.billingPeriodEnd).toLocaleString() + '</div>' +
          '</div>'
        );
      };

      const quotaBlock = (account) => {
        if (!account.quota && !account.quotaError) {
          return '<div class="quota-meta">quota not checked</div>';
        }
        if (!account.quota) {
          return '<div class="quota-meta">quota unavailable: ' + escapeHtml(account.quotaError) + '</div>';
        }
        return (
          '<div class="quota-grid">' +
            quotaBar(account.quota.weekly, account.quota.weeklyError ? 'weekly: ' + account.quota.weeklyError : '') +
            quotaBar(account.quota.monthly, account.quota.monthlyError ? 'monthly: ' + account.quota.monthlyError : '') +
          '</div>'
        );
      };

      for (const account of payload.accounts) {
        const record = document.createElement('div');
        record.className = 'record' + (account.cliActive ? ' active-cli' : '');
        const expires = account.expires ? new Date(account.expires).toLocaleString() : 'no expiry';
        const canActivate = canUseCli && !account.disabled && (account.hasAccess || account.hasRefresh);
        const cliBadge = account.cliActive ? '<span class="tag ok">CLI active</span>' : '';
        const useCliButton = canActivate
          ? (account.cliActive
              ? '<button type="button" class="secondary use-cli" disabled data-id="' + escapeHtml(account.id) + '" data-group="' + escapeHtml(account.group) + '">CLI active</button>'
              : '<button type="button" class="use-cli" data-id="' + escapeHtml(account.id) + '" data-group="' + escapeHtml(account.group) + '">Use for CLI</button>')
          : '';
        const detailButton =
          '<button type="button" class="secondary view-quota" data-id="' + escapeHtml(account.id) + '">Hide quota</button>';
        record.innerHTML =
          '<div class="row">' +
            '<div class="identity">' +
              '<div class="avatar" aria-hidden="true">' + escapeHtml(initials(account.id)) + '</div>' +
              '<div class="identity-meta">' +
                '<h3>' + escapeHtml(account.id) + '</h3>' +
                '<div class="sub">priority ' + account.priority + ' · expires ' + escapeHtml(expires) + '</div>' +
              '</div>' +
            '</div>' +
            '<div class="pill-row">' + cliBadge + '<span class="tag">' + escapeHtml(account.group) + '</span></div>' +
          '</div>' +
          '<div class="account-quota" data-collapsed="0" style="display:grid">' + quotaBlock(account) + '</div>' +
          '<div class="row">' +
            '<div class="pill-row">' +
              '<span class="tag ' + (account.hasAccess ? 'ok' : 'warn') + '">' + (account.hasAccess ? 'access' : 'no access') + '</span>' +
              '<span class="tag ' + (account.hasRefresh ? 'info' : 'warn') + '">' + (account.hasRefresh ? 'refresh' : 'no refresh') + '</span>' +
            '</div>' +
            '<div class="actions">' +
              detailButton +
              useCliButton +
              (canLogout ? '<button type="button" class="danger logout" data-id="' + escapeHtml(account.id) + '" data-group="' + escapeHtml(account.group) + '">Log out</button>' : '') +
            '</div>' +
          '</div>';
        accounts.appendChild(record);
      }
      for (const button of accounts.querySelectorAll('button.logout')) {
        button.addEventListener('click', async () => {
          setStatus('Logging out account...', null);
          const response = await fetch('/auth/grok-build/accounts', {
            method: 'DELETE',
            headers: headers(),
            body: JSON.stringify({ id: button.dataset.id, group: button.dataset.group })
          });
          const body = await response.json();
          if (!response.ok) {
            setStatus(body.error?.message || 'Could not log out account.', 'err');
            return;
          }
          setStatus('Account logged out.', 'ok');
          renderAccounts(body);
        });
      }
      for (const button of accounts.querySelectorAll('button.use-cli')) {
        button.addEventListener('click', async () => {
          if (button.disabled) return;
          setStatus('Activating account for Grok CLI...', null);
          button.disabled = true;
          const response = await fetch('/auth/grok-build/accounts/use-cli', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ id: button.dataset.id, group: button.dataset.group })
          });
          const body = await response.json();
          if (!response.ok) {
            button.disabled = false;
            setStatus(body.error?.message || 'Could not activate account for CLI.', 'err');
            return;
          }
          const email = body.activated?.email || button.dataset.id;
          setStatus('CLI login set to ' + email + '. Official grok CLI will use this account.', 'ok');
          renderAccounts(body);
        });
      }
      for (const button of accounts.querySelectorAll('button.view-quota')) {
        button.addEventListener('click', () => {
          const record = button.closest('.record');
          const block = record?.querySelector('.account-quota');
          if (!block) return;
          const collapsed = block.getAttribute('data-collapsed') === '1';
          block.style.display = collapsed ? 'grid' : 'none';
          block.setAttribute('data-collapsed', collapsed ? '0' : '1');
          button.textContent = collapsed ? 'Hide quota' : 'View quota';
        });
      }
    };

    const loadAccounts = async () => {
      poolMeta.textContent = 'Loading accounts and quota...';
      const response = await fetch('/auth/grok-build/accounts', { headers: headers() });
      const payload = await response.json();
      if (!response.ok) {
        poolMeta.textContent = payload.error?.message || 'Could not load accounts.';
        accounts.innerHTML = '';
        return;
      }
      renderAccounts(payload);
    };

    const poll = async () => {
      if (!sessionId) return;
      const response = await fetch('/auth/grok-build/sessions/' + sessionId, { headers: headers() });
      const payload = await response.json();
      if (payload.status === 'pending') {
        setStatus('Waiting for OAuth callback...', null);
        return;
      }
      clearInterval(timer);
      if (payload.status === 'success') {
        latestAccount = payload.account;
        accountJson.value = JSON.stringify(payload.account, null, 2);
        result.classList.remove('hidden');
        if (payload.savedToPool) {
          setStatus('OAuth complete. Account auto-saved to pool.', 'ok');
          await loadAccounts();
          return;
        }
        if (payload.saveError) {
          setStatus('OAuth complete, but auto-save failed: ' + payload.saveError + ' — use Save to account file.', 'err');
          return;
        }
        // Fallback: try client-side save when server could not (writable pool available).
        try {
          const saveResponse = await fetch('/auth/grok-build/accounts', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ account: payload.account })
          });
          const saveBody = await saveResponse.json();
          if (saveResponse.ok) {
            setStatus('OAuth complete. Account auto-saved to pool.', 'ok');
            renderAccounts(saveBody);
            return;
          }
          setStatus('OAuth complete. Credential received — click Save to account file. (' +
            (saveBody.error?.message || 'auto-save unavailable') + ')', 'err');
        } catch {
          setStatus('OAuth complete. Credential received — click Save to account file.', null);
        }
        return;
      }
      setStatus(payload.error || 'Login failed.', 'err');
    };

    const openLoginUrl = (url) => {
      // Prefer a new tab; if the browser blocks it, fall back to same-tab navigation.
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (opened) return 'tab';
      try {
        // last-chance popup attempt without features string (some blockers treat features as popup)
        const retry = window.open(url, '_blank');
        if (retry) return 'tab';
      } catch {}
      return 'blocked';
    };

    const startLoginSession = async (openMode = 'tab') => {
      clearInterval(timer);
      result.classList.add('hidden');
      latestAccount = undefined;
      oauthButton.disabled = true;
      setStatus('Creating OAuth session...', null);
      const response = await fetch('/auth/grok-build/sessions', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ group: groupInput.value.trim() || 'default' })
      });
      const payload = await response.json();
      oauthButton.disabled = false;
      if (!response.ok) {
        setStatus(payload.error?.message || 'Could not create OAuth session.', 'err');
        return;
      }
      sessionId = payload.id;
      normalLink.href = payload.url;
      normalLink.classList.remove('hidden');
      privateButton.disabled = false;
      timer = setInterval(poll, 1500);

      if (openMode === 'manual') {
        setStatus('OAuth session ready. Click Open login URL (or private login), then finish xAI authorization.', null);
        return;
      }

      const how = openLoginUrl(payload.url);
      if (how === 'tab') {
        setStatus('Login page opened. Finish xAI authorization, then return here.', 'ok');
        return;
      }
      setStatus('Popup blocked — click the Open login URL button below to continue.', 'err');
      // Focus the visible fallback link for one-click open.
      try { normalLink.focus(); } catch {}
    };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      await startLoginSession('tab');
    });

    oauthButton.addEventListener('click', async () => {
      await startLoginSession('tab');
    });

    privateButton.addEventListener('click', async () => {
      if (!sessionId) return;
      setStatus('Opening private browser window...', null);
      await fetch('/auth/grok-build/sessions/' + sessionId + '/open-private', {
        method: 'POST',
        headers: headers()
      });
      await poll();
    });

    importCliButton.addEventListener('click', async () => {
      setStatus('Importing credentials from grok login...', null);
      const response = await fetch('/auth/grok-build/import-cli', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ group: groupInput.value.trim() || 'default' })
      });
      const payload = await response.json();
      if (!response.ok) {
        setStatus(payload.error?.message || 'Could not import grok login.', 'err');
        return;
      }
      setStatus('Imported grok login credentials.', 'ok');
      renderAccounts(payload);
    });

    exportJsonButton.addEventListener('click', async () => {
      setStatus('Exporting accounts JSON...', null);
      const response = await fetch('/auth/grok-build/accounts/export', { headers: headers() });
      const text = await response.text();
      if (!response.ok) {
        let message = 'Could not export accounts.';
        try { message = JSON.parse(text).error?.message || message; } catch {}
        setStatus(message, 'err');
        return;
      }
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'grok-accounts.json';
      link.click();
      URL.revokeObjectURL(url);
      importJsonArea.value = text;
      setStatus('Exported accounts JSON (download started).', 'ok');
    });

    importFileInput.addEventListener('change', async () => {
      const file = importFileInput.files?.[0];
      if (!file) return;
      importJsonArea.value = await file.text();
      setStatus('Loaded ' + file.name + '. Click Import JSON to apply.', null);
      importFileInput.value = '';
    });

    importJsonButton.addEventListener('click', async () => {
      let parsed;
      try {
        parsed = JSON.parse(importJsonArea.value);
      } catch {
        setStatus('Import JSON is not valid JSON.', 'err');
        return;
      }
      setStatus('Importing accounts JSON...', null);
      const response = await fetch('/auth/grok-build/accounts/import', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          importMode: importModeSelect.value === 'replace' ? 'replace' : 'merge',
          data: parsed
        })
      });
      const payload = await response.json();
      if (!response.ok) {
        setStatus(payload.error?.message || 'Could not import accounts JSON.', 'err');
        return;
      }
      setStatus('Imported accounts JSON (' + importModeSelect.value + ').', 'ok');
      renderAccounts(payload);
    });

    copyButton.addEventListener('click', async () => {
      await navigator.clipboard.writeText(accountJson.value);
      setStatus('Copied account JSON.', 'ok');
    });

    saveButton.addEventListener('click', async () => {
      if (!latestAccount) return;
      setStatus('Saving account...', null);
      const response = await fetch('/auth/grok-build/accounts', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ account: latestAccount })
      });
      const payload = await response.json();
      if (!response.ok) {
        setStatus(payload.error?.message || 'Could not save account.', 'err');
        return;
      }
      setStatus('Account saved.', 'ok');
      renderAccounts(payload);
    });

    showKeyButton.addEventListener('click', () => {
      apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password';
    });

    copyKeyButton.addEventListener('click', async () => {
      const value = apiKeyInput.value.trim();
      if (!value) {
        setStatus('Enter the proxy API key first.', 'err');
        return;
      }
      await navigator.clipboard.writeText(value);
      setStatus('Proxy API key copied.', 'ok');
    });

    copyProxyButton.addEventListener('click', async () => {
      renderProxyConfig();
      await navigator.clipboard.writeText(proxyConfig.value);
      setStatus('Client proxy config copied.', 'ok');
    });

    refreshButton.addEventListener('click', loadAccounts);
    apiKeyInput.addEventListener('change', () => {
      persistKey();
      void loadAccounts();
    });
    apiKeyInput.addEventListener('input', persistKey);

    const savedKey = localStorage.getItem(KEY_STORAGE);
    apiKeyInput.value = savedKey || 'local-client-key';
    persistKey();

    unlockForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      setUnlockStatus('Unlocking...', null);
      const response = await fetch('/auth/grok-build/unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: adminPasswordInput?.value || '' }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setUnlockStatus(payload.error?.message || 'Unlock failed.', 'err');
        return;
      }
      applyDeploySummary(payload);
      setUnlockStatus('Admin unlocked.', 'ok');
      setStatus('Admin unlocked.', 'ok');
      await loadAccounts();
    });

    lockAdminButton?.addEventListener('click', async () => {
      const response = await fetch('/auth/grok-build/lock', { method: 'POST' });
      const payload = await response.json().catch(() => ({}));
      applyDeploySummary({ ...payload, adminUnlocked: false, adminPasswordRequired: true });
      setStatus('Admin locked.', null);
      setUnlockStatus('Password required for management actions.', null);
      if (adminPasswordInput) adminPasswordInput.value = '';
      accounts.innerHTML = '';
      poolMeta.textContent = 'Unlock admin to load accounts.';
    });

    void (async () => {
      const response = await fetch('/auth/grok-build/proxy');
      const payload = await response.json().catch(() => ({}));
      if (response.ok) {
        applyDeploySummary(payload);
        proxyMeta.textContent = payload.usingDefaultKey
          ? 'Using default proxy API key: local-client-key (set GROK_BUILD_API_KEY to override).'
          : 'Custom proxy API key is configured on the server. Enter the same key here and for all clients.';
        if (payload.usingDefaultKey && payload.defaultApiKey && !savedKey) {
          apiKeyInput.value = payload.defaultApiKey;
          persistKey();
        }
        if (passwordRequired && !unlocked) {
          poolMeta.textContent = 'Unlock admin to load accounts and quota.';
          return;
        }
      } else {
        proxyMeta.textContent = 'Could not load proxy settings.';
      }
      await loadAccounts();
    })();
  </script>
</body>
</html>`,
    {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
  );
}

function loginSessionJson(session: LoginSession) {
  if (session.status === 'success') {
    return Response.json({
      status: session.status,
      group: session.group,
      account: session.account,
      savedToPool: session.savedToPool === true,
      ...(session.saveError ? { saveError: session.saveError } : {}),
    });
  }
  if (session.status === 'failed') {
    return Response.json({
      status: session.status,
      group: session.group,
      error: session.error,
    });
  }
  return Response.json({
    status: session.status,
    group: session.group,
    url: session.url,
    instructions: session.instructions,
    expiresAt: session.expiresAt,
  });
}

async function accountPoolPayload(env: AnthropicApiEnvironment) {
  const pool = resolveAccountPool(env);
  return {
    mode: pool.mode,
    source: pool.source ?? null,
    sourcePath: pool.sourcePath ?? null,
    cliAuthPath: grokCliAuthPath(env),
    writable: pool.source === 'accounts-file' && !!pool.sourcePath,
    canImportCli: pool.source === 'accounts-file' && !!pool.sourcePath,
    canImportJson: pool.source === 'accounts-file' && !!pool.sourcePath,
    canExportJson: pool.accounts.length > 0,
    canLogout: pool.source === 'accounts-file' || pool.source === 'grok-cli',
    canUseCli: pool.accounts.some(
      (account) => !account.disabled && (!!account.access || !!account.refresh),
    ),
    accounts: await accountSummariesWithQuota(pool, env),
  };
}

async function accountPoolJson(env: AnthropicApiEnvironment) {
  return Response.json(await accountPoolPayload(env));
}

function exportAccountsJson(env: AnthropicApiEnvironment) {
  const pool = resolveAccountPool(env);
  if (pool.accounts.length === 0) {
    throw new AnthropicApiError(404, 'invalid_request_error', 'No accounts to export.');
  }
  const payload = exportAccountPoolJson(pool);
  return new Response(`${JSON.stringify(payload, null, 2)}\n`, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="grok-accounts-${new Date().toISOString().slice(0, 10)}.json"`,
    },
  });
}

async function importAccountsJson(request: Request, env: AnthropicApiEnvironment) {
  const body = await requestJson(request);
  if (!isRecord(body) && !Array.isArray(body)) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      'Import body must be JSON accounts or a pool object.',
    );
  }

  const importMode =
    isRecord(body) && body.importMode === 'replace' ? ('replace' as const) : ('merge' as const);
  const source =
    isRecord(body) && (isRecord(body.data) || Array.isArray(body.data)) ? body.data : body;

  try {
    importAccountsToPoolFile(env, source, { mode: importMode });
  } catch (cause) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  return Response.json(await accountPoolPayload(env));
}

function accountFromAdminPayload(value: unknown): GrokAccount {
  const payload = isRecord(value) && isRecord(value.account) ? value.account : value;
  if (!isRecord(payload)) {
    throw new AnthropicApiError(400, 'invalid_request_error', '`account` must be an object.');
  }

  const access = textField(payload.access);
  const refresh = textField(payload.refresh);
  const expires = numberField(payload.expires);
  const tokenEndpoint = textField(payload.tokenEndpoint);
  if (!access && !refresh) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      '`account.access` or `account.refresh` is required.',
    );
  }

  return {
    id: textField(payload.id) ?? `xai-${new Date().toISOString()}`,
    group: textField(payload.group) ?? 'default',
    priority: numberField(payload.priority) ?? 0,
    disabled: payload.disabled === true,
    ...(access ? { access } : {}),
    ...(refresh ? { refresh } : {}),
    ...(expires !== undefined ? { expires } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

async function saveAdminAccount(request: Request, env: AnthropicApiEnvironment) {
  saveAccountToPoolFile(env, accountFromAdminPayload(await requestJson(request)));
  return Response.json(await accountPoolPayload(env));
}

async function removeAdminAccount(request: Request, env: AnthropicApiEnvironment) {
  const body = await requestJson(request);
  const payload = isRecord(body) && isRecord(body.account) ? body.account : body;
  if (!isRecord(payload) || !textField(payload.id)) {
    throw new AnthropicApiError(400, 'invalid_request_error', '`id` is required to log out.');
  }
  try {
    removeAccountFromPoolFile(env, {
      id: textField(payload.id) ?? '',
      group: textField(payload.group),
    });
  } catch (cause) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  return Response.json(await accountPoolPayload(env));
}

async function importCliAuthAccount(request: Request, env: AnthropicApiEnvironment) {
  const body = await requestJson(request);
  const group =
    isRecord(body) && typeof body.group === 'string' && body.group.trim()
      ? body.group.trim()
      : 'default';
  try {
    importGrokCliAuthToPoolFile(env, group);
  } catch (cause) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  return Response.json(await accountPoolPayload(env));
}

async function useAccountAsCliLogin(request: Request, env: AnthropicApiEnvironment) {
  const body = await requestJson(request);
  const payload = isRecord(body) && isRecord(body.account) ? body.account : body;
  if (!isRecord(payload) || !textField(payload.id)) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      '`id` is required to activate a CLI login account.',
    );
  }
  try {
    const activated = await activateAccountAsCliLogin(env, {
      id: textField(payload.id) ?? '',
      group: textField(payload.group),
    });
    return Response.json({
      ...(await accountPoolPayload(env)),
      activated,
    });
  } catch (cause) {
    throw new AnthropicApiError(
      400,
      'invalid_request_error',
      cause instanceof Error ? cause.message : String(cause),
    );
  }
}

async function createLoginSession(request: Request, env: AnthropicApiEnvironment = process.env) {
  cleanupLoginSessions();
  const body = await requestJson(request);
  const group =
    isRecord(body) && typeof body.group === 'string' && body.group.trim()
      ? body.group.trim()
      : 'default';
  const oauthSession = await beginGrokBuildOAuth('open-grok-build-api');
  const id = crypto.randomUUID();
  const session: LoginSession = {
    id,
    group,
    url: oauthSession.url,
    instructions: oauthSession.instructions,
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + LOGIN_SESSION_TTL_MS,
  };
  loginSessions.set(id, session);

  void oauthSession.finish().then(
    async (credentials) => {
      const profile =
        credentials.email || credentials.sub
          ? {
              email: typeof credentials.email === 'string' ? credentials.email : undefined,
              name: typeof credentials.name === 'string' ? credentials.name : undefined,
              sub: typeof credentials.sub === 'string' ? credentials.sub : undefined,
            }
          : await fetchGrokUserProfile(credentials.access).catch(() => undefined);
      const account = accountFromOAuthCredentials(
        {
          access: credentials.access,
          refresh: credentials.refresh,
          expires: credentials.expires,
          tokenEndpoint: credentials.tokenEndpoint as string | undefined,
          ...(profile?.email ? { email: profile.email } : {}),
          ...(profile?.name ? { name: profile.name } : {}),
          ...(profile?.sub ? { sub: profile.sub } : {}),
        },
        group,
      );
      // Auto-save into the accounts pool when a writable accounts file is configured.
      try {
        const pool = resolveAccountPool(env);
        if (pool.source === 'accounts-file' && pool.sourcePath) {
          saveAccountToPoolFile(env, account);
          session.savedToPool = true;
        }
      } catch (cause) {
        session.saveError = cause instanceof Error ? cause.message : String(cause);
      }
      session.status = 'success';
      session.account = account;
      session.expiresAt = Date.now() + LOGIN_SESSION_TTL_MS;
    },
    (cause: unknown) => {
      session.status = 'failed';
      session.error = cause instanceof Error ? cause.message : String(cause);
      session.expiresAt = Date.now() + LOGIN_SESSION_TTL_MS;
    },
  );

  return Response.json({
    id,
    group,
    url: session.url,
    instructions: session.instructions,
    openPrivateUrl: `/auth/grok-build/sessions/${id}/open-private`,
  });
}

function privateBrowserCommand(url: string) {
  if (platform() === 'darwin') {
    return {
      command: 'open',
      args: ['-na', 'Google Chrome', '--args', '--incognito', url],
      label: 'Google Chrome Incognito',
    };
  }
  if (platform() === 'linux') {
    return {
      command: 'google-chrome',
      args: ['--incognito', url],
      label: 'Google Chrome Incognito',
    };
  }
  return undefined;
}

function openPrivateBrowser(url: string) {
  const command = privateBrowserCommand(url);
  if (!command) {
    return Response.json(
      {
        opened: false,
        message:
          'Private browser launch is supported on macOS and Linux. Use the login URL manually.',
      },
      { status: 501 },
    );
  }

  const child = spawn(command.command, command.args, { detached: true, stdio: 'ignore' });
  child.unref();
  return Response.json({ opened: true, target: command.label });
}

function loginSessionId(pathname: string) {
  return pathname.match(/^\/auth\/grok-build\/sessions\/([^/]+)(?:\/open-private)?$/)?.[1];
}

function handleLoginSessionRoute(request: Request, pathname: string) {
  cleanupLoginSessions();
  const id = loginSessionId(pathname);
  const session = id ? loginSessions.get(id) : undefined;
  if (!session) {
    return anthropicErrorResponse(404, `Login session not found: ${id ?? pathname}.`);
  }
  if (request.method === 'POST' && pathname.endsWith('/open-private')) {
    return openPrivateBrowser(session.url);
  }
  if (request.method === 'GET') return loginSessionJson(session);
  return anthropicErrorResponse(404, `Route not found: ${request.method} ${pathname}.`);
}

async function fetchUpstreamResponses(
  request: Request,
  options: AnthropicApiHandlerOptions,
  payload: Record<string, unknown>,
  pool: GrokAccountPool,
) {
  const model = typeof payload.model === 'string' ? payload.model : '';
  const env = options.env ?? process.env;
  const group = accountGroupFromHeaders(request.headers, env);
  const attempts = new Map<string, number>();
  let lastResponse: Response | undefined;
  let lastError: unknown;

  for (const _ of Array.from({ length: requestRetryLimit(env) })) {
    const account = selectAccount(pool, group, attempts, accountRetryLimit(env));
    if (!account) break;

    attempts.set(accountKey(account), (attempts.get(accountKey(account)) ?? 0) + 1);

    let token: string | undefined;
    try {
      token = await accountToken(pool, account);
    } catch (cause) {
      lastError = cause;
      continue;
    }
    if (!token) continue;

    const hasInputImage = payloadHasInputImage(payload);
    const headers = grokResponsesHeaders(
      token,
      model,
      hasInputImage ? undefined : sessionIdFromHeaders(request.headers),
    );
    if (payload.stream === true) headers.set('accept', 'text/event-stream');

    const response = await (options.fetch ?? fetch)(upstreamResponsesUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (hasInputImage && !response.ok) {
      const imageError = await unsupportedImageModelResponse(response);
      if (imageError?.unsupported) {
        const fallbackModel = imageFallbackModel(env);
        if (fallbackModel !== model) {
          const fallbackPayload: Record<string, unknown> = { ...payload, model: fallbackModel };
          const fallbackHeaders = grokResponsesHeaders(token, fallbackModel);
          if (fallbackPayload.stream === true) fallbackHeaders.set('accept', 'text/event-stream');
          const fallbackResponse = await (options.fetch ?? fetch)(upstreamResponsesUrl(), {
            method: 'POST',
            headers: fallbackHeaders,
            body: JSON.stringify(fallbackPayload),
          });
          return { model: fallbackModel, response: fallbackResponse };
        }
      }
      if (imageError) return { model, response: responseFromText(response, imageError.text) };
    }

    if (!shouldRetryWithAnotherAccount(response)) return { model, response };
    lastResponse = response;
  }

  if (lastResponse) return { model, response: lastResponse };
  if (lastError) throw lastError;

  throw new AnthropicApiError(
    401,
    'authentication_error',
    group
      ? `No Grok Build account is configured for group "${group}".`
      : 'GROK_BUILD_OAUTH_TOKEN, GROK_BUILD_ACCESS_TOKEN, GROK_BUILD_ACCOUNTS, or GROK_BUILD_ACCOUNTS_FILE is required.',
  );
}

function eventStreamResponse(body: ReadableStream<Uint8Array>) {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  });
}

function responseFromText(response: Response, text: string) {
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function imageFallbackModel(env: AnthropicApiEnvironment) {
  return env.GROK_BUILD_IMAGE_MODEL?.trim() || 'grok-build';
}

async function unsupportedImageModelResponse(response: Response) {
  if (response.status !== 400) return undefined;
  const text = await response.text();
  return {
    text,
    unsupported: /Image inputs are not supported by this model/i.test(text),
  };
}

async function responseFromUpstream(
  request: Request,
  options: AnthropicApiHandlerOptions,
  payload: Record<string, unknown>,
  pool: GrokAccountPool,
  conversionOptions: ToolUseConversionOptions,
  stream: (
    body: ReadableStream<Uint8Array>,
    model: string,
    options: ToolUseConversionOptions,
  ) => ReadableStream<Uint8Array>,
  json: (body: unknown, model: string, options: ToolUseConversionOptions) => unknown,
) {
  const { model, response } = await fetchUpstreamResponses(request, options, payload, pool);

  if (!response.ok) return upstreamErrorResponse(response);
  if (payload.stream !== true) {
    return Response.json(json(await response.json(), model, conversionOptions));
  }
  if (!response.body) {
    return anthropicErrorResponse(502, 'Upstream Grok Build stream response had no body.');
  }
  return eventStreamResponse(stream(response.body, model, conversionOptions));
}

async function handleWebSearchMessages(
  request: Request,
  options: AnthropicApiHandlerOptions,
  body: unknown,
) {
  const env = options.env ?? process.env;
  const inputTokens = countAnthropicTokens(body).input_tokens;
  const pool = resolveAccountPool(env);

  if (pool.accounts.length > 0 && env.GROK_BUILD_WEB_SEARCH_PROVIDER !== 'external') {
    const payload = nativeWebSearchResponsesPayload(body, request.headers, options.cwd);
    const { response } = await fetchUpstreamResponses(request, options, payload, pool);
    if (response.ok) {
      return webSearchAnthropicResponseFromGrok(body, await response.json(), { inputTokens });
    }

    if (env.GROK_BUILD_WEB_SEARCH_PROVIDER === 'grok') return upstreamErrorResponse(response);
    await response.text();
  }

  return webSearchAnthropicResponse(body, {
    env,
    fetch: options.fetch,
    inputTokens,
  });
}

async function handleMessages(request: Request, options: AnthropicApiHandlerOptions) {
  const body = await requestJson(request);
  if (isWebSearchOnlyRequest(body)) {
    return handleWebSearchMessages(request, options, body);
  }

  const pool = resolveAccountPool(options.env ?? process.env);
  if (pool.accounts.length === 0) {
    return anthropicErrorResponse(
      401,
      'No Grok credentials configured. Run `grok login`, set GROK_BUILD_ACCOUNTS_FILE, or open /auth/grok-build/login.',
      'authentication_error',
    );
  }

  const conversionOptions = { allowedToolNames: anthropicToolNamesFromRequest(body) };
  const payload = anthropicMessagesToResponsesPayload(body, request.headers, {
    cwd: options.cwd,
  });
  return responseFromUpstream(
    request,
    options,
    payload,
    pool,
    conversionOptions,
    responsesStreamToAnthropicSse,
    responsesJsonToAnthropicMessage,
  );
}

async function handleChatCompletions(request: Request, options: AnthropicApiHandlerOptions) {
  const pool = resolveAccountPool(options.env ?? process.env);
  if (pool.accounts.length === 0) {
    return anthropicErrorResponse(
      401,
      'No Grok credentials configured. Run `grok login`, set GROK_BUILD_ACCOUNTS_FILE, or open /auth/grok-build/login.',
      'authentication_error',
    );
  }

  const body = await requestJson(request);
  const conversionOptions = { allowedToolNames: openAIToolNamesFromRequest(body) };
  const payload = anthropicMessagesToResponsesPayload(
    openAIChatCompletionToAnthropicMessages(body),
    request.headers,
    { cwd: options.cwd },
  );
  return responseFromUpstream(
    request,
    options,
    payload,
    pool,
    conversionOptions,
    responsesStreamToOpenAIChatCompletionsSse,
    responsesJsonToOpenAIChatCompletion,
  );
}

export async function handleAnthropicApiRequest(
  request: Request,
  options: AnthropicApiHandlerOptions = {},
) {
  try {
    const pathname = normalizedPath(request);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (request.method === 'GET' && pathname === '/health') {
      return Response.json({
        ok: true,
        type: 'open-grok-build-anthropic-api',
        proxy: {
          basePath: '/v1',
          auth: 'api_key',
          header: 'x-api-key or Authorization: Bearer',
        },
      });
    }

    if (request.method === 'GET' && pathname === '/auth/grok-build/login') {
      return loginPage();
    }

    if (request.method === 'GET' && pathname === '/auth/grok-build/proxy') {
      const env = options.env ?? process.env;
      const key = resolveProxyApiKey(env);
      const security = deploySecuritySummary(env);
      const unlocked = !security.adminPasswordRequired || !adminUnlockError(request, env);
      return Response.json({
        basePath: '/v1',
        // Only reveal whether the default key is active — never echo custom secrets.
        apiKeyRequired: true,
        usingDefaultKey: key === DEFAULT_PROXY_API_KEY,
        defaultApiKey: key === DEFAULT_PROXY_API_KEY ? DEFAULT_PROXY_API_KEY : null,
        header: 'x-api-key',
        bearer: true,
        ...security,
        adminUnlocked: unlocked,
      });
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/unlock') {
      const env = options.env ?? process.env;
      const expected = resolveAdminPassword(env);
      if (!expected) {
        return Response.json({
          unlocked: true,
          ...deploySecuritySummary(env),
          adminUnlocked: true,
          message: 'Admin password is not configured (default open).',
        });
      }
      const body = await requestJson(request);
      const password = isRecord(body) && typeof body.password === 'string' ? body.password : '';
      if (!passwordsMatch(password, expected)) {
        return anthropicErrorResponse(401, 'Invalid admin password.', 'authentication_error');
      }
      const token = createAdminSessionToken(env);
      return Response.json(
        {
          unlocked: true,
          ...deploySecuritySummary(env),
          adminUnlocked: true,
        },
        {
          headers: {
            'set-cookie': adminSessionCookieHeader(token, env),
          },
        },
      );
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/lock') {
      const env = options.env ?? process.env;
      return Response.json(
        {
          unlocked: false,
          ...deploySecuritySummary(env),
          adminUnlocked: false,
        },
        {
          headers: {
            'set-cookie': clearAdminSessionCookieHeader(env),
          },
        },
      );
    }

    const env = options.env ?? process.env;
    const authError = clientAuthError(request, env);
    if (authError) return authError;

    // Management routes optionally require admin unlock when password is set.
    // /v1 clients continue to use only the proxy API key.
    if (pathname.startsWith('/auth/grok-build/')) {
      const unlockError = adminUnlockError(request, env);
      if (unlockError) return unlockError;
    }

    if (request.method === 'GET' && pathname === '/auth/grok-build/accounts') {
      return accountPoolJson(env);
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/accounts') {
      return saveAdminAccount(request, options.env ?? process.env);
    }

    if (request.method === 'DELETE' && pathname === '/auth/grok-build/accounts') {
      return removeAdminAccount(request, options.env ?? process.env);
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/import-cli') {
      return importCliAuthAccount(request, options.env ?? process.env);
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/accounts/use-cli') {
      return useAccountAsCliLogin(request, options.env ?? process.env);
    }

    if (request.method === 'GET' && pathname === '/auth/grok-build/accounts/export') {
      return exportAccountsJson(options.env ?? process.env);
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/accounts/import') {
      return importAccountsJson(request, options.env ?? process.env);
    }

    if (request.method === 'POST' && pathname === '/auth/grok-build/sessions') {
      return createLoginSession(request, options.env ?? process.env);
    }

    if (pathname.startsWith('/auth/grok-build/sessions/')) {
      return handleLoginSessionRoute(request, pathname);
    }

    if (request.method === 'GET' && pathname === '/v1/models') {
      return Response.json(anthropicModelsPayload());
    }

    if (request.method === 'POST' && routeIsCountTokens(pathname)) {
      return Response.json(countAnthropicTokens(await requestJson(request)));
    }

    if (request.method === 'POST' && routeIsMessages(pathname)) {
      return handleMessages(request, options);
    }

    if (request.method === 'POST' && routeIsChatCompletions(pathname)) {
      return handleChatCompletions(request, options);
    }

    return anthropicErrorResponse(404, `Route not found: ${request.method} ${pathname}.`);
  } catch (cause) {
    if (cause instanceof AnthropicApiError) {
      return anthropicErrorResponse(cause.status, cause.message, cause.type);
    }
    return anthropicErrorResponse(
      500,
      cause instanceof Error ? cause.message : 'Unexpected server error.',
    );
  }
}

function nodeRequestBody(req: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function nodeHeaders(req: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
      continue;
    }
    if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

async function webRequestFromNode(req: IncomingMessage, host: string, port: number) {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);
  return new Request(url, {
    method,
    headers: nodeHeaders(req),
    body: method === 'GET' || method === 'HEAD' ? undefined : await nodeRequestBody(req),
  });
}

async function writeWebResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });

  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  while (true) {
    const result = await reader.read();
    if (result.done) break;
    res.write(result.value);
  }
  res.end();
}

function serverListen(server: Server, host: string, port: number) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

export async function startAnthropicApiServer(options: AnthropicApiServerOptions = {}) {
  const env = options.env ?? process.env;
  const host = options.host ?? resolveApiHost(env);
  const port = options.port ?? Number.parseInt(env.GROK_BUILD_API_PORT || '8990', 10);

  const server = createServer(async (req, res) => {
    try {
      await writeWebResponse(
        res,
        await handleAnthropicApiRequest(await webRequestFromNode(req, host, port), options),
      );
    } catch (cause) {
      await writeWebResponse(
        res,
        anthropicErrorResponse(
          500,
          cause instanceof Error ? cause.message : 'Unexpected server error.',
        ),
      );
    }
  });

  await serverListen(server, host, port);
  return {
    server,
    host,
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
