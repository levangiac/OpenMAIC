#!/usr/bin/env node
// Experimental, local-only: runs the claude-code shim and `pnpm dev` together,
// with prefixed output, and stops both when either exits or on Ctrl+C.
//
//   pnpm dev:claude
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SHIM_URL = `http://127.0.0.1:${process.env.SHIM_PORT || 8787}/health`;

function run(name, color, cmd, args) {
  // Own process group, so stopping it also stops what it started (pnpm -> next dev).
  const child = spawn(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    detached: true,
  });
  const tag = `\x1b[${color}m[${name}]\x1b[0m `;
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) =>
      process.stdout.write(tag + line + '\n'),
    );
  }
  return child;
}

async function shimAlreadyRunning() {
  try {
    const r = await fetch(SHIM_URL, { signal: AbortSignal.timeout(1000) });
    return r.ok;
  } catch {
    return false;
  }
}

const procs = [];
if (await shimAlreadyRunning()) {
  console.log(`shim already running at ${SHIM_URL}; starting the app only`);
} else {
  procs.push(run('shim', '35', process.execPath, ['scripts/claude-code-shim.mjs']));
}
procs.push(run('app', '36', 'pnpm', ['dev']));

function killGroup(p, signal) {
  try {
    process.kill(-p.pid, signal);
  } catch {
    // already gone
  }
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) killGroup(p, 'SIGTERM');
  setTimeout(() => {
    for (const p of procs) killGroup(p, 'SIGKILL');
    process.exit(code);
  }, 3000);
}
for (const p of procs) p.on('exit', (code) => stop(code ?? 0));
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
