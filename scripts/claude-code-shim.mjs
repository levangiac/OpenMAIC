#!/usr/bin/env node
// Experimental, local-only: exposes the installed `claude` CLI (your own Claude Code
// login) as an OpenAI-compatible /v1/chat/completions endpoint, for personal testing.
//
//   node scripts/claude-code-shim.mjs            # listens on 127.0.0.1:8787
//   pnpm dev:claude                              # shim + `next dev` together
//
// Declare it in openmaic.yml as an `openai-compatible` provider with
// baseUrl http://127.0.0.1:8787/v1.
//
// Supports: real token streaming (SSE), images (data: and http(s) URLs),
// response_format json_object / json_schema (as instructions), reasoning_effort,
// cancellation (a closed request kills its CLI process), a bounded queue,
// rate-limit (429) mapping and GET /health.
// Not supported: tool calling (`tools` is ignored, the model answers in text),
// max_tokens, temperature (a high one becomes a style hint), n > 1.
// Each request spends your Claude plan allowance. Not for sharing or production.
//
// Environment:
//   SHIM_PORT         (8787)
//   SHIM_CONCURRENCY  (6)        CLI processes at once; the rest wait in a queue
//   SHIM_TIMEOUT_MS   (600000)   per request, queue wait excluded
//   SHIM_TOKEN        ('')       optional bearer token the caller must send
//   SHIM_EFFORT       ('')       low | medium | high | xhigh | max; overrides the request's
//                                reasoning_effort. Unset = request's, else the CLI default.
//   SHIM_MODEL        ('')       force one model for every request
//   SHIM_FALLBACK_MODEL ('')     passed to --fallback-model when the main model is busy
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.SHIM_PORT || 8787);
const HOST = '127.0.0.1';
const MAX_CONCURRENT = Number(process.env.SHIM_CONCURRENCY || 6);
// Matches the app's sceneContent deadline (lib/server/generation/run/deadline.ts).
const TIMEOUT_MS = Number(process.env.SHIM_TIMEOUT_MS || 600_000);
const TOKEN = process.env.SHIM_TOKEN || '';
const FORCE_EFFORT = process.env.SHIM_EFFORT || '';
const FORCE_MODEL = process.env.SHIM_MODEL || '';
const FALLBACK_MODEL = process.env.SHIM_FALLBACK_MODEL || '';
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const KEEPALIVE_MS = 15_000;
const MAX_BODY_BYTES = 50 * 1024 * 1024;
// Neutral cwd so the CLI does not pick up any project CLAUDE.md.
const CWD = mkdtempSync(join(tmpdir(), 'claude-shim-'));

// --- concurrency --------------------------------------------------------------

let active = 0;
const queue = []; // { resolve, reject }
const children = new Set();

/** Waits for a free slot; rejects if `signal` aborts while queued. */
function acquire(signal) {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    queue.push(waiter);
    signal.addEventListener(
      'abort',
      () => {
        const i = queue.indexOf(waiter);
        if (i >= 0) {
          queue.splice(i, 1);
          reject(new ShimError(499, 'request closed while queued'));
        }
      },
      { once: true },
    );
  });
}
function release() {
  const next = queue.shift();
  if (next) next.resolve();
  else active--;
}

// --- plan usage -------------------------------------------------------------

let rateLimit = null; // last rate_limit_event.rate_limit_info from the CLI
let warnedAt = 0;
function noteRateLimit(info) {
  rateLimit = { ...info, seenAt: new Date().toISOString() };
  const u = Number(info?.utilization);
  if (Number.isFinite(u) && u >= 0.8 && u - warnedAt >= 0.05) {
    warnedAt = u;
    console.warn(
      `  ! plan usage ${(u * 100).toFixed(0)}% of the ${info.rateLimitType || 'current'} limit` +
        (info.resetsAt ? `, resets ${new Date(info.resetsAt * 1000).toISOString()}` : ''),
    );
  }
}

// --- request translation ------------------------------------------------------

class ShimError extends Error {
  constructor(status, message, type = 'server_error') {
    super(message);
    this.status = status;
    this.type = type;
  }
}

function resolveModel(requested) {
  if (FORCE_MODEL) return FORCE_MODEL;
  const m = String(requested || '').toLowerCase();
  if (MODELS.includes(m) || m.startsWith('claude-')) return m;
  if (m.includes('opus')) return 'claude-opus-5-5';
  if (m.includes('haiku')) return 'claude-haiku-5-5';
  return MODELS[0];
}

function resolveEffort(body) {
  if (FORCE_EFFORT) return FORCE_EFFORT;
  const e = String(body.reasoning_effort || body.reasoning?.effort || '').toLowerCase();
  if (e === 'minimal' || e === 'none') return 'low';
  return EFFORTS.has(e) ? e : '';
}

/** One OpenAI content part as Anthropic content blocks. */
function partToBlocks(p) {
  if (typeof p === 'string') return [{ type: 'text', text: p }];
  if (p?.type === 'text') return [{ type: 'text', text: p.text ?? '' }];
  if (p?.type === 'image_url') {
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
    const data = /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(url || '');
    if (data)
      return [{ type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } }];
    if (/^https?:\/\//i.test(url || '')) return [{ type: 'image', source: { type: 'url', url } }];
  }
  return [{ type: 'text', text: '[unsupported content omitted]' }];
}

function contentBlocks(content) {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (Array.isArray(content)) return content.flatMap(partToBlocks);
  return [];
}

function plainText(content) {
  return contentBlocks(content)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/**
 * The system prompt and a single user message for the CLI. The CLI takes one
 * user turn, so an earlier conversation is replayed as a labelled transcript
 * inside it; images stay in place as image blocks.
 */
function buildRequest(body) {
  const system = [];
  const turns = [];
  for (const m of body.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      system.push(plainText(m.content));
      continue;
    }
    let blocks = contentBlocks(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls
        .map((c) => `${c.function?.name}(${c.function?.arguments ?? ''})`)
        .join('\n');
      blocks = [...blocks, { type: 'text', text: `[called tools]\n${calls}` }];
    }
    turns.push({
      role: m.role === 'tool' ? 'tool' : m.role === 'assistant' ? 'assistant' : 'user',
      blocks,
    });
  }

  const rf = body.response_format;
  if (rf?.type === 'json_object') {
    system.push('Respond with a single valid JSON object only. No prose, no code fences.');
  } else if (rf?.type === 'json_schema') {
    system.push(
      'Respond with a single valid JSON value only, no prose and no code fences, ' +
        'matching this JSON Schema:\n' +
        JSON.stringify(rf.json_schema?.schema ?? rf.json_schema ?? {}),
    );
  }
  // The CLI has no temperature flag, so a high temperature becomes a style hint.
  if (typeof body.temperature === 'number' && body.temperature >= 0.8) {
    system.push(
      'Be original and vivid: prefer fresh examples, analogies and varied phrasing over generic wording.',
    );
  }

  let content;
  if (turns.length === 1 && turns[0].role === 'user') {
    content = turns[0].blocks;
  } else {
    const label = { user: 'User', assistant: 'Assistant', tool: 'Tool result' };
    content = [];
    for (const t of turns) {
      content.push({ type: 'text', text: `${label[t.role]}:` });
      content.push(...t.blocks);
    }
    content.push({ type: 'text', text: 'Assistant:' });
  }
  if (!content.length) content = [{ type: 'text', text: '(empty message)' }];
  return {
    system: system.filter(Boolean).join('\n\n') || 'You are a helpful assistant.',
    message: { type: 'user', message: { role: 'user', content } },
    jsonMode: rf?.type === 'json_object' || rf?.type === 'json_schema',
  };
}

// --- CLI process --------------------------------------------------------------

function errorStatus(result, text) {
  const s = Number(result?.api_error_status);
  if (s === 429 || /rate limit|usage limit|limit reached|overloaded/i.test(text)) return 429;
  if (s === 401 || s === 403 || /log ?in|authenticat|unauthori/i.test(text)) return 401;
  if (s >= 400 && s < 500) return 400;
  return 502;
}

/**
 * Runs one CLI turn. `onDelta(text)` receives text as it streams. Resolves with
 * the final result line; rejects with a ShimError.
 */
function runClaude({ system, message, model, effort, signal, onDelta }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--model',
      model,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools',
      '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--system-prompt',
      system,
      ...(effort ? ['--effort', effort] : []),
      ...(FALLBACK_MODEL ? ['--fallback-model', FALLBACK_MODEL] : []),
    ];
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // force the logged-in plan, never an API key
    delete env.ANTHROPIC_AUTH_TOKEN;
    const child = spawn('claude', args, { cwd: CWD, env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);

    let settled = false;
    let buf = '';
    let err = '';
    let result = null;
    let streamed = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const kill = () => {
      if (child.exitCode !== null || child.signalCode) return;
      child.kill('SIGTERM');
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 3000).unref();
    };
    const onAbort = () => {
      kill();
      finish(reject, new ShimError(499, 'request closed by the caller'));
    };
    const timer = setTimeout(() => {
      kill();
      finish(reject, new ShimError(504, `claude CLI timed out after ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });

    const handleLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === 'stream_event') {
        const d = ev.event;
        if (d?.type === 'content_block_delta' && d.delta?.type === 'text_delta' && d.delta.text) {
          streamed += d.delta.text;
          onDelta?.(d.delta.text);
        }
      } else if (ev.type === 'rate_limit_event') {
        noteRateLimit(ev.rate_limit_info);
      } else if (ev.type === 'result') {
        result = ev;
      }
    };
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on('data', (d) => {
      if (err.length < 4000) err += d;
    });
    child.stdin.on('error', () => {}); // the CLI may exit before reading all input
    child.on('error', (e) =>
      finish(reject, new ShimError(502, `cannot start claude CLI: ${e.message}`)),
    );
    child.on('close', (code) => {
      children.delete(child);
      if (buf) handleLine(buf);
      if (result && !result.is_error) {
        // The result carries the whole text; prefer it over the streamed copy.
        return finish(resolve, { ...result, result: result.result ?? streamed });
      }
      const text = String(result?.result || err || `claude CLI exited with code ${code}`).slice(
        0,
        1000,
      );
      finish(reject, new ShimError(errorStatus(result, text), text, 'upstream_error'));
    });
    child.stdin.end(JSON.stringify(message) + '\n');
  });
}

// --- HTTP ---------------------------------------------------------------------

function send(res, status, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sendError(res, status, message, type = 'server_error') {
  send(res, status, {
    error: { message, type, code: status === 429 ? 'rate_limit_exceeded' : null },
  });
}

function usageOf(r) {
  const u = r?.usage || {};
  const prompt =
    (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const completion = u.output_tokens || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(u.cache_read_input_tokens
      ? { prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens } }
      : {}),
  };
}

function finishReason(r) {
  return r?.stop_reason === 'max_tokens' ? 'length' : 'stop';
}

/** Strips one wrapping ```json fence, for callers that asked for JSON. */
function unfence(text) {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text);
  return m ? m[1] : text;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES)
      throw new ShimError(413, 'request body too large', 'invalid_request_error');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleChat(req, res, rid) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return sendError(
      res,
      e.status || 400,
      e.status ? e.message : 'invalid JSON',
      'invalid_request_error',
    );
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendError(res, 400, 'messages must be a non-empty array', 'invalid_request_error');
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    console.warn(`  [${rid}] tools are not supported; answering in text`);
  }

  const model = resolveModel(body.model);
  const effort = resolveEffort(body);
  const { system, message, jsonMode } = buildRequest(body);
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = !!body.stream;

  // Abort the CLI when the caller goes away before the answer is complete.
  const ac = new AbortController();
  let done = false;
  res.on('close', () => {
    if (!done) ac.abort();
  });

  const chunk = (delta, finish = null, extra = {}) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })}\n\n`;
  let keepalive = null;
  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(chunk({ role: 'assistant', content: '' }));
    // SSE comments keep proxies and idle timers alive while queued or thinking.
    keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
  }

  const queuedAt = Date.now();
  let startedAt = 0;
  let firstTokenAt = 0;
  try {
    await acquire(ac.signal);
    startedAt = Date.now();
    const wait = startedAt - queuedAt;
    console.log(
      `  [${rid}] ${model}${effort ? ` effort=${effort}` : ''}${stream ? ' stream' : ''}` +
        `${wait > 500 ? ` (queued ${wait} ms)` : ''} active=${active}/${MAX_CONCURRENT} queued=${queue.length}`,
    );
    let r;
    try {
      r = await runClaude({
        system,
        message,
        model,
        effort,
        signal: ac.signal,
        onDelta: (text) => {
          if (!firstTokenAt) firstTokenAt = Date.now();
          if (stream) res.write(chunk({ content: text }));
        },
      });
    } finally {
      release();
    }
    let text = String(r.result ?? '');
    if (jsonMode && !stream) text = unfence(text);
    const usage = usageOf(r);
    console.log(
      `  [${rid}] ok in ${Date.now() - startedAt} ms` +
        (firstTokenAt ? `, first token ${firstTokenAt - startedAt} ms` : '') +
        `, ${text.length} chars, ${usage.completion_tokens} out tokens`,
    );
    done = true;
    if (stream) {
      clearInterval(keepalive);
      res.write(chunk({}, finishReason(r)));
      if (body.stream_options?.include_usage) {
        res.write(
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    } else {
      send(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: text },
            finish_reason: finishReason(r),
          },
        ],
        usage,
      });
    }
  } catch (e) {
    done = true;
    clearInterval(keepalive);
    const status = e instanceof ShimError ? e.status : 500;
    if (status === 499) {
      console.log(`  [${rid}] cancelled: ${e.message}`);
      return res.end();
    }
    console.error(`  [${rid}] error ${status}: ${e.message}`);
    if (stream && res.headersSent) {
      res.write(
        `data: ${JSON.stringify({ error: { message: e.message, type: e.type || 'server_error', code: status } })}\n\n`,
      );
      return res.end('data: [DONE]\n\n');
    }
    sendError(res, status, e.message, e.type);
  }
}

let seq = 0;
const server = createServer(async (req, res) => {
  const url = (req.url || '').split('?')[0];
  const rid = (++seq).toString(36).padStart(3, '0');
  if (url !== '/health') console.log(`${new Date().toISOString()} [${rid}] ${req.method} ${url}`);
  if (TOKEN && url !== '/health' && req.headers.authorization !== `Bearer ${TOKEN}`) {
    return sendError(res, 401, 'unauthorized', 'invalid_request_error');
  }
  if (req.method === 'GET' && url === '/health') {
    return send(res, 200, {
      ok: true,
      active,
      queued: queue.length,
      maxConcurrent: MAX_CONCURRENT,
      rateLimit,
    });
  }
  if (req.method === 'GET' && url.startsWith('/v1/models')) {
    return send(res, 200, {
      object: 'list',
      data: MODELS.map((mid) => ({
        id: mid,
        object: 'model',
        created: 0,
        owned_by: 'claude-code',
      })),
    });
  }
  if (req.method === 'POST' && url.startsWith('/v1/chat/completions')) {
    return handleChat(req, res, rid);
  }
  sendError(res, 404, 'not found', 'invalid_request_error');
});

server.on('error', (e) => {
  console.error(
    e.code === 'EADDRINUSE' ? `port ${PORT} is already in use (another shim running?)` : e.message,
  );
  process.exit(1);
});

server.listen(PORT, HOST, () =>
  console.log(
    `claude-code shim on http://${HOST}:${PORT}/v1 (concurrency ${MAX_CONCURRENT}, timeout ${TIMEOUT_MS} ms` +
      `${FORCE_MODEL ? `, model ${FORCE_MODEL}` : ''}${FORCE_EFFORT ? `, effort ${FORCE_EFFORT}` : ''})`,
  ),
);

function shutdown() {
  for (const c of children) c.kill('SIGTERM');
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
