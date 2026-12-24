#!/usr/bin/env node
// gx-demo: the demo agent's ready-made tools (run demo PRD, "The demo agent"). The runner copies
// this file into the demo work folder before the agent starts, so the agent writes only what is
// specific to the change (the steps of a flow) and never the boilerplate around it.
//
//   node gx-demo.mjs wait <url> [--timeout 180]
//   node gx-demo.mjs record --title "<title>" [--url <base url>] [--slow 250] <flow.mjs>
//   node gx-demo.mjs api --title "<title>" [-X POST] [-H "name: value"]... [-d <body> | --json <body>] <url>
//   node gx-demo.mjs cli --title "<title>" [--cwd <dir>] -- <command> [args...]
//   node gx-demo.mjs manifest --plan "<plan>" [--mocked "<text>"]... [--problem "<text>"]...
//
// `record`, `api` and `cli` each add one entry to `<work folder>/.gx-demo/` (an entry with the same
// title replaces the earlier one), and `manifest` prints the whole manifest from those entries.
// Dependency-free: Node 18+ and the globally installed `playwright` (through NODE_PATH).

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PARTS = join(HERE, '.gx-demo');
const VIDEOS = join(HERE, 'videos');
/** Response bodies longer than this are cut. */
const MAX_BODY = 4000;
/** Response headers that only add noise to an example. */
const NOISY_HEADERS = new Set([
  'date',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'etag',
  'vary',
  'x-powered-by',
  'content-length',
  'access-control-allow-origin',
]);

function fail(message) {
  console.error(`gx-demo: ${message}`);
  process.exit(1);
}

/** `--name value` pairs (repeatable ones as lists), `-X`/`-H`/`-d` short forms, the rest positional; everything after `--` stays as is. */
function parseArgs(argv, repeatable = []) {
  const short = { '-X': 'method', '-H': 'header', '-d': 'data' };
  const opts = { _: [], rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      opts.rest = argv.slice(i + 1);
      break;
    }
    const key = short[arg] ?? (arg.startsWith('--') ? arg.slice(2) : null);
    if (key === null) {
      opts._.push(arg);
      continue;
    }
    const value = argv[++i];
    if (value === undefined) fail(`${arg} needs a value`);
    if (repeatable.includes(key)) (opts[key] ??= []).push(value);
    else opts[key] = value;
  }
  return opts;
}

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'flow';

function readParts(kind) {
  const file = join(PARTS, `${kind}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
}

/** Adds `entry` to the kind's list, replacing an entry with the same title. */
function savePart(kind, entry) {
  mkdirSync(PARTS, { recursive: true });
  const list = readParts(kind).filter((e) => e.title !== entry.title);
  list.push(entry);
  writeFileSync(join(PARTS, `${kind}.json`), JSON.stringify(list, null, 2));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until `url` answers with any status below 500. */
async function wait(args) {
  const opts = parseArgs(args);
  const url = opts._[0] ?? fail('wait: give the URL');
  const timeoutMs = Number(opts.timeout ?? 180) * 1000;
  const started = Date.now();
  let last = 'no answer';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (res.status < 500) {
        console.log(
          `ready: ${url} answered ${res.status} after ${Math.round((Date.now() - started) / 1000)}s`,
        );
        return;
      }
      last = `status ${res.status}`;
    } catch (err) {
      last = err.cause?.code ?? err.message;
    }
    await sleep(1000);
  }
  fail(
    `wait: ${url} did not answer within ${timeoutMs / 1000}s (last: ${last})`,
  );
}

/** Runs a flow module in a fresh recorded browser and saves the video. */
async function record(args) {
  const opts = parseArgs(args);
  const flowFile = opts._[0] ?? fail('record: give the flow file');
  const title = opts.title ?? fail('record: give --title');
  const slowMo = Number(opts.slow ?? 250);
  const require = createRequire(join(HERE, 'noop.js'));
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    fail(
      'record: the playwright package is not installed (it should be, through NODE_PATH)',
    );
  }
  const flow = (await import(pathToFileURL(resolve(flowFile)).href)).default;
  if (typeof flow !== 'function')
    fail(
      `record: ${flowFile} must \`export default async ({ page }) => { ... }\``,
    );

  const name = slug(title);
  const rawDir = join(VIDEOS, `.raw-${name}`);
  rmSync(rawDir, { recursive: true, force: true });
  const browser = await chromium.launch({ headless: true, slowMo });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: rawDir, size: { width: 1280, height: 720 } },
    ...(opts.url ? { baseURL: opts.url } : {}),
  });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));
  page.on(
    'console',
    (msg) => msg.type() === 'error' && consoleErrors.push(msg.text()),
  );

  let current = '(start)';
  const helpers = {
    page,
    context,
    /** Holds still so the viewer can see the result (default 1.2s). */
    pause: (ms = 1200) => page.waitForTimeout(ms),
    /** Names the next part of the flow, for the error message when it fails. */
    step: async (label, fn) => {
      current = label;
      console.log(`step: ${label}`);
      if (fn) await fn();
    },
    /** Types like a person would. */
    type: (locator, text) =>
      (typeof locator === 'string'
        ? page.locator(locator)
        : locator
      ).pressSequentially(text, { delay: 60 }),
  };

  let error = null;
  try {
    await flow(helpers);
    await page.waitForTimeout(800);
  } catch (err) {
    error = err;
    await page
      .screenshot({ path: join(HERE, `${name}-error.png`) })
      .catch(() => {});
  }
  const video = page.video();
  await context.close();
  await browser.close();

  if (error) {
    console.error(
      `gx-demo: record: the flow failed at step "${current}" on ${page.url()}`,
    );
    console.error(
      String(error.message ?? error)
        .split('\n')
        .slice(0, 8)
        .join('\n'),
    );
    console.error(`screenshot: ${join(HERE, `${name}-error.png`)}`);
    if (consoleErrors.length)
      console.error(
        `page errors:\n- ${consoleErrors.slice(0, 5).join('\n- ')}`,
      );
    rmSync(rawDir, { recursive: true, force: true });
    process.exit(1);
  }
  const raw = video
    ? await video.path()
    : readdirSync(rawDir).map((f) => join(rawDir, f))[0];
  const file = join(VIDEOS, `${name}.webm`);
  renameSync(raw, file);
  rmSync(rawDir, { recursive: true, force: true });
  savePart('videos', { title, file });
  console.log(`recorded: ${file}`);
  if (consoleErrors.length)
    console.log(
      `page errors during the flow (check them; a real one goes under problems):\n- ${consoleErrors.slice(0, 5).join('\n- ')}`,
    );
}

function bodyText(text, contentType) {
  if (!text) return null;
  let out = text;
  if (contentType?.includes('json')) {
    try {
      out = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
  }
  return out.length > MAX_BODY
    ? `${out.slice(0, MAX_BODY)}\n… (${out.length - MAX_BODY} more characters)`
    : out;
}

/** Sends one real request and keeps it, with its response, as an API example. */
async function api(args) {
  const opts = parseArgs(args, ['header']);
  const url = opts._[0] ?? fail('api: give the URL');
  const title = opts.title ?? fail('api: give --title');
  const headers = {};
  for (const h of opts.header ?? []) {
    const at = h.indexOf(':');
    if (at < 1) fail(`api: header "${h}" isn't "name: value"`);
    headers[h.slice(0, at).trim().toLowerCase()] = h.slice(at + 1).trim();
  }
  let body = opts.data ?? null;
  if (opts.json !== undefined) {
    body = opts.json;
    headers['content-type'] ??= 'application/json';
  }
  const method = (
    opts.method ?? (body === null ? 'GET' : 'POST')
  ).toUpperCase();
  const res = await fetch(url, {
    method,
    headers,
    body: body ?? undefined,
    redirect: 'manual',
  }).catch((err) =>
    fail(`api: ${method} ${url} failed: ${err.cause?.code ?? err.message}`),
  );
  const contentType = res.headers.get('content-type') ?? '';
  const resHeaders = Object.fromEntries(
    [...res.headers].filter(([k]) => !NOISY_HEADERS.has(k)),
  );
  const entry = {
    title,
    request: { method, url, headers, body },
    response: {
      status: res.status,
      headers: resHeaders,
      body: bodyText(await res.text(), contentType),
    },
  };
  savePart('api', entry);
  console.log(`${method} ${url} → ${res.status}`);
  console.log(entry.response.body ?? '(no body)');
}

/** Runs one command and keeps it, with its output, as a CLI example. */
async function cli(args) {
  const opts = parseArgs(args);
  const title = opts.title ?? fail('cli: give --title');
  if (opts.rest.length === 0) fail('cli: give the command after --');
  const command = opts.rest.join(' ');
  const output = await new Promise((done) => {
    let out = '';
    const child = spawn(
      opts.rest.length === 1 ? 'sh' : opts.rest[0],
      opts.rest.length === 1 ? ['-c', opts.rest[0]] : opts.rest.slice(1),
      {
        cwd: opts.cwd ? resolve(opts.cwd) : process.cwd(),
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      },
    );
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (err) => done(`${out}${err.message}`));
    child.on('close', (code) =>
      done(code === 0 ? out : `${out}\n(exit code ${code})`),
    );
  });
  const text = output.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  const kept =
    text.length > MAX_BODY
      ? `${text.slice(0, MAX_BODY)}\n… (${text.length - MAX_BODY} more characters)`
      : text;
  savePart('cli', { title, command, output: kept });
  console.log(kept);
}

/** Prints the whole manifest, from every kept entry. */
function manifest(args) {
  const opts = parseArgs(args, ['mocked', 'problem']);
  const plan = opts.plan ?? fail('manifest: give --plan');
  const videos = readParts('videos').filter((v) => existsSync(v.file));
  console.log(
    JSON.stringify(
      {
        plan,
        videos,
        api: readParts('api'),
        cli: readParts('cli'),
        mocked: opts.mocked ?? [],
        problems: opts.problem ?? [],
      },
      null,
      2,
    ),
  );
}

const commands = { wait, record, api, cli, manifest };
const [command, ...rest] = process.argv.slice(2);
if (!commands[command]) {
  console.error(
    'usage: node gx-demo.mjs wait|record|api|cli|manifest ... (see the top of the file)',
  );
  process.exit(2);
}
await commands[command](rest);
