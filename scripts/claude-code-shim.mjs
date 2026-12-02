#!/usr/bin/env node
// Experimental, local-only: exposes the installed `claude` CLI (your own Claude Code
// login) as an OpenAI-compatible /v1/chat/completions endpoint, for personal testing.
//
//   node scripts/claude-code-shim.mjs            # listens on 127.0.0.1:8787
//
// Limits: no tool calling, no images, "streaming" is one chunk after the CLI finishes,
// and each request spends your Claude plan allowance. Not for sharing or production.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.SHIM_PORT || 8787);
const HOST = '127.0.0.1';
const MAX_CONCURRENT = Number(process.env.SHIM_CONCURRENCY || 6); // room for 2 runs x PARALLEL_SCENE_CONCURRENCY=3
const TIMEOUT_MS = Number(process.env.SHIM_TIMEOUT_MS || 600_000); // matches the app's sceneContent deadline
const TOKEN = process.env.SHIM_TOKEN || ''; // optional bearer check
// Unset = the CLI's own default. A high effort makes large outputs (interactive
// scenes) slow enough to hit the app's per-step deadline.
const EFFORT = process.env.SHIM_EFFORT || ''; // low | medium | high | xhigh | max
const FORCE_MODEL = process.env.SHIM_MODEL || ''; // e.g. claude-opus-5-5: overrides the requested model
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
// Neutral cwd so the CLI does not pick up any project CLAUDE.md.
const CWD = mkdtempSync(join(tmpdir(), 'claude-shim-'));

let active = 0;
const waiters = [];
async function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return;
  }
  await new Promise((r) => waiters.push(r));
  active++;
}
function release() {
  active--;
  waiters.shift()?.();
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p?.type === 'text' ? p.text : p?.type === 'image_url' ? '[image omitted]' : ''))
      .join('\n');
  }
  return '';
}

function buildPrompt(body) {
  const system = [];
  const turns = [];
  for (const m of body.messages || []) {
    const t = textOf(m.content);
    if (m.role === 'system' || m.role === 'developer') system.push(t);
    else if (m.role === 'assistant') turns.push(`Assistant: ${t}`);
    else turns.push(`User: ${t}`);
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
    system.push('Be original and vivid: prefer fresh examples, analogies and varied phrasing over generic wording.');
  }
  const prompt =
    turns.length === 1 && turns[0].startsWith('User: ')
      ? turns[0].slice(6)
      : turns.join('\n\n') + '\n\nAssistant:';
  return { system: system.join('\n\n'), prompt };
}

function runClaude({ system, prompt, model }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--model',
      model,
      '--output-format',
      'json',
      '--tools',
      '',
      ...(EFFORT ? ['--effort', EFFORT] : []),
      '--no-session-persistence',
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--system-prompt',
      system || 'You are a helpful assistant.',
    ];
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // force the logged-in plan, never an API key
    delete env.ANTHROPIC_AUTH_TOKEN;
    const child = spawn('claude', args, { cwd: CWD, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`claude CLI timed out after ${TIMEOUT_MS}ms`));
    }, TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j.is_error) return reject(new Error(String(j.result || 'claude CLI error')));
        resolve(j);
      } catch {
        reject(new Error(`claude CLI exit ${code}: ${(err || out).slice(0, 500)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

createServer(async (req, res) => {
  const url = req.url || '';
  console.log(`${new Date().toISOString()} ${req.method} ${url}`);
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    return send(res, 401, { error: { message: 'unauthorized', type: 'invalid_request_error' } });
  }
  if (req.method === 'GET' && url.startsWith('/v1/models')) {
    return send(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({ id, object: 'model', created: 0, owned_by: 'claude-code' })),
    });
  }
  if (req.method !== 'POST' || !url.startsWith('/v1/chat/completions')) {
    return send(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
  }
  let raw = '';
  for await (const c of req) raw += c;
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: { message: 'invalid JSON', type: 'invalid_request_error' } });
  }
  const model = FORCE_MODEL || body.model || MODELS[0];
  const { system, prompt } = buildPrompt(body);
  await acquire();
  const started = Date.now();
  try {
    const r = await runClaude({ system, prompt, model });
    const text = String(r.result ?? '');
    const u = r.usage || {};
    const usage = {
      prompt_tokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
      completion_tokens: u.output_tokens || 0,
    };
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    console.log(`  -> ${model} ok in ${Date.now() - started}ms, ${text.length} chars`);
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.write(chunk({ role: 'assistant', content: '' }, null));
      res.write(chunk({ content: text }, null));
      res.write(chunk({}, 'stop'));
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
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage,
      });
    }
  } catch (e) {
    console.error('  -> error:', e.message);
    send(res, 502, { error: { message: e.message, type: 'server_error' } });
  } finally {
    release();
  }
}).listen(PORT, HOST, () => console.log(`claude-code shim on http://${HOST}:${PORT}/v1 (cwd ${CWD})`));
