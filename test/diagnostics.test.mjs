import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CopilotDiagnostics, startNotificationRelay } from '../dist/index.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sloppy-copilot-logs-'));
  t.after(() => rm(directory, { recursive: true }));
  return {
    directory,
    file: join(directory, 'connection.json'),
    logs: join(directory, 'logs', 'client-sessions'),
    env: {
      ...process.env,
      HOME: directory,
      XDG_DATA_HOME: directory,
      APPDATA: directory,
      SLOPPY_CONNECTION_FILE: join(directory, 'connection.json'),
    },
  };
}

test('direct launcher invocation gives the supported command without a stack trace', async (t) => {
  const f = await fixture(t);
  const env = { ...f.env };
  delete env.SLOPPY_EXECUTION_ID;
  delete env.SLOPPY_EXECUTION_DIR;
  const result = await run([fileURLToPath(new URL('../dist/launch.mjs', import.meta.url))], {
    env,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /sloppy copilot/);
  assert.match(result.stderr, /running its launcher directly/);
  assert.ok(!result.stderr.includes('at main'));
});

test('missing Copilot CLI is reported visibly with an installation action', async (t) => {
  const f = await fixture(t);
  const execution = join(f.directory, 'execution');
  const bin = join(f.directory, 'empty-bin');
  await mkdir(execution);
  await mkdir(bin);
  const result = await run([fileURLToPath(new URL('../dist/launch.mjs', import.meta.url))], {
    env: {
      ...f.env,
      PATH: bin,
      SLOPPY_EXECUTION_ID: randomUUID(),
      SLOPPY_EXECUTION_DIR: execution,
    },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /'copilot' command was not found/);
  assert.match(result.stderr, /copilot --version/);
  assert.equal(result.stdout, '');
});

async function run(args, options = {}, input) {
  const child = spawn(process.execPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (part) => (stdout += part));
  child.stderr.on('data', (part) => (stderr += part));
  const ended = once(child, 'exit');
  child.stdin.end(input);
  const [code] = await ended;
  return { code, stdout, stderr };
}

async function records(directory) {
  return (
    await Promise.all(
      (await readdir(directory))
        .filter((name) => name.endsWith('.log'))
        .map(async (name) =>
          (await readFile(join(directory, name), 'utf8')).trim().split('\n').map(JSON.parse),
        ),
    )
  ).flat();
}

test('the default bridge logs ECONNREFUSED without writing stdout or stderr', async (t) => {
  const f = await fixture(t);
  const file = join(f.logs, `${randomUUID()}.log`);
  const entry = new URL('../dist/index.js', import.meta.url).href;
  const result = await run(
    [
      '--input-type=module',
      '-e',
      `
        import { EventEmitter } from 'node:events';
        import { CopilotBridge } from ${JSON.stringify(entry)};
        const session = new EventEmitter();
        session.diagnosticFile = ${JSON.stringify(file)};
        session.close = () => {};
        const bridge = new CopilotBridge({ sessionId: 'native', invoke: async () => ({ success: true }) }, session);
        for (let i = 0; i < 3; i++) session.emit('status', {
          online: false, error: 'connect ECONNREFUSED DO_NOT_LOG_REQUEST_CONTENT'
        });
        bridge.close();
      `,
    ],
    { env: f.env },
  );
  assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
  const content = await readFile(file, 'utf8');
  const lines = content.trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'adapter_error');
  assert.equal(lines[0].level, 'error');
  assert.deepEqual(lines[0].detail, {
    component: 'copilot',
    operation: 'bridge',
    code: 'ECONNREFUSED',
  });
  assert.ok(!content.includes('DO_NOT_LOG_REQUEST_CONTENT'));
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('diagnostic write failures remain observable without a terminal fallback', async (t) => {
  const f = await fixture(t);
  const file = join(f.directory, 'logs', 'not-a-log-file.log');
  await mkdir(file, { recursive: true });
  const diagnostics = new CopilotDiagnostics({ diagnosticFile: file });
  const failures = [];
  diagnostics.on('diagnostic_error', (error) => failures.push(error));
  diagnostics.record('bridge', new Error('connect ECONNREFUSED'));
  assert.equal(diagnostics.diagnosticError?.code, 'diagnostic_error');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].message, 'Cannot write private Copilot diagnostic log');
  await rm(file, { recursive: true });
  diagnostics.record('bridge', new Error('connect ECONNREFUSED'));
  assert.equal(diagnostics.diagnosticError, null);
  assert.equal(failures.length, 1);
  const record = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(record.event, 'adapter_error');
  assert.equal(record.detail.code, 'ECONNREFUSED');
});

test('hook failures use only the log and required empty hook response', async (t) => {
  const f = await fixture(t);
  const file = join(f.directory, 'relay.json');
  const relay = await startNotificationRelay(file, {
    online: true,
    send() {
      return { created: Promise.reject(new Error('connect ECONNREFUSED')) };
    },
  });
  try {
    const hook = fileURLToPath(new URL('../dist/hook.mjs', import.meta.url));
    for (const input of [JSON.stringify({ message: 'An update' }), 'invalid-json']) {
      const result = await run(
        [hook],
        { env: { ...f.env, SLOPPY_COPILOT_RELAY_FILE: file } },
        input,
      );
      assert.deepEqual(result, { code: 0, stdout: '{}\n', stderr: '' });
    }
    const lines = await records(f.logs);
    assert.ok(lines.some((line) => line.detail.code === 'ECONNREFUSED'));
    assert.ok(lines.every((line) => line.detail.operation === 'notification_hook'));
  } finally {
    await relay.close();
  }
});

test('packaged entry-point startup failures never print a Node stack trace', async (t) => {
  const f = await fixture(t);
  const bundle = join(f.directory, 'bundle');
  await cp(new URL('../dist', import.meta.url), bundle, { recursive: true });
  await writeFile(join(bundle, 'package.json'), '{"type":"module"}');
  const env = { ...f.env };
  delete env.SLOPPY_EXECUTION_DIR;
  delete env.SLOPPY_EXECUTION_ID;
  for (const name of ['launch', 'extension']) {
    const result = await run([join(bundle, `${name}.mjs`)], { cwd: f.directory, env });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    if (name === 'launch') assert.match(result.stderr, /Start this plugin with `sloppy copilot`/);
    else assert.equal(result.stderr, '');
    assert.ok(!result.stderr.includes('at main'));
  }
  assert.deepEqual((await records(f.logs)).map((line) => line.detail.operation).sort(), [
    'extension',
    'launcher',
  ]);
});

test(
  'launcher preserves native Copilot streams while a real refused service connection is logged',
  { skip: process.platform === 'win32', timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
    await writeFile(
      f.file,
      JSON.stringify({
        protocol_version: 1,
        service: 'SloppyService',
        instance_id: randomUUID(),
        token: 'a'.repeat(64),
        base_url: `https://127.0.0.1:${port}`,
      }),
    );
    const bin = join(f.directory, 'bin');
    const execution = join(f.directory, 'execution');
    await mkdir(bin);
    await mkdir(execution);
    await writeFile(
      join(bin, 'copilot'),
      `#!${process.execPath}
        const { readdirSync, readFileSync } = require('node:fs');
        const { join } = require('node:path');
        (async () => {
        const { attachCopilotHost } = await import(${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)});
        const bridge = await attachCopilotHost(process.env.SLOPPY_COPILOT_RELAY_FILE, {
          sessionId: 'native-test-session', invoke: async () => ({ success: true })
        });
        process.stdout.write('COPILOT_TUI_START\\n');
        process.stderr.write('COPILOT_NATIVE_STDERR\\n');
        const deadline = Date.now() + 8000;
        const timer = setInterval(() => {
          try {
            const directory = ${JSON.stringify(f.logs)};
            const logged = readdirSync(directory).some(file =>
              file.endsWith('.log') && readFileSync(join(directory, file), 'utf8').includes('"code":"ECONNREFUSED"'));
            if (logged) {
              clearInterval(timer);
              bridge.close();
              process.stdout.write('COPILOT_TUI_END\\n');
            }
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          if (Date.now() >= deadline) {
            clearInterval(timer);
            bridge.close();
            process.exitCode = 2;
          }
        }, 25);
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `,
      { mode: 0o700 },
    );
    const result = await run([fileURLToPath(new URL('../dist/launch.mjs', import.meta.url))], {
      cwd: f.directory,
      env: {
        ...f.env,
        PATH: bin + delimiter + process.env.PATH,
        SLOPPY_EXECUTION_ID: randomUUID(),
        SLOPPY_EXECUTION_DIR: execution,
      },
    });
    assert.deepEqual(result, {
      code: 0,
      stdout: 'COPILOT_TUI_START\nCOPILOT_TUI_END\n',
      stderr: 'COPILOT_NATIVE_STDERR\n',
    });
    assert.ok(
      (await records(f.logs)).some(
        (line) => line.event === 'transport_error' && line.detail.code === 'ECONNREFUSED',
      ),
    );
  },
);
