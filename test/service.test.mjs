import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, cp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { X509Certificate } from 'node:crypto';
import test from 'node:test';
import { SloppyIdentity, SloppySession, certificateFingerprint } from '@sloppy-plugins/sdk';
import { CopilotBridge, startCopilotHost } from '../dist/index.js';

async function wait(predicate, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Condition timed out');
}

test(
  'Copilot uses real owned SDK operations, rejection, completion, dismissal, and restart fencing',
  { skip: !process.env.SLOPPY_SDK_SERVICE_BINARY, timeout: 25_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'sloppy-copilot-sdk-'));
    const file = join(directory, 'connection.json');
    const identity = new SloppyIdentity({
      application: 'sloppy',
      pluginId: 'copilot',
      directory: join(directory, 'client'),
    });
    const fingerprint = await identity.fingerprint();
    await writeFile(
      join(directory, 'client-trust.json'),
      JSON.stringify({
        version: 1,
        allow_remote_clients: false,
        ignore_unknown_clients: false,
        trusted_clients: {
          [fingerprint]: {
            fingerprint,
            name: 'Copilot test',
            first_seen_at_ms: Date.now(),
            last_connected_at_ms: Date.now(),
            address: '127.0.0.1',
          },
        },
        rejected_clients: {},
      }),
    );
    const manifest = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
    await writeFile(
      join(directory, 'bubble-plugins.json'),
      JSON.stringify([{ plugin: manifest.plugin, enabled: true, builtin: false }]),
    );
    let serverFingerprint;
    let server, relay, session;
    async function stop() {
      if (server && server.exitCode === null && server.signalCode === null) {
        const ended = once(server, 'exit');
        server.kill();
        await ended;
      }
    }
    async function start() {
      server = spawn(
        process.env.SLOPPY_SDK_SERVICE_BINARY,
        ['--port', '0', '--connection-file', file],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      server.stderr.on('data', (data) => {
        stderr += data;
      });
      await wait(async () => {
        assert.equal(server.exitCode, null, stderr);
        try {
          const connection = JSON.parse(await readFile(file, 'utf8'));
          return connection.instance_id !== oldInstance && connection;
        } catch (error) {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      });
      const serverIdentity = JSON.parse(
        await readFile(join(directory, 'service-identity', 'identity.json'), 'utf8'),
      );
      serverFingerprint = certificateFingerprint(
        new X509Certificate(serverIdentity.certificate_pem).raw,
      );
    }
    let oldInstance;
    t.after(async () => {
      session?.close();
      if (relay) await relay.close();
      await stop();
      await rm(directory, { recursive: true });
    });
    await start();
    session = new SloppySession({
      pluginId: 'copilot',
      descriptor: manifest.plugin,
      pluginVersion: manifest.plugin.version,
      application: 'sloppy',
      connectionFile: file,
      identityDirectory: identity.directory,
      confirmServer: (service) => service.fingerprint === serverFingerprint,
      retryDelayMs: 50,
      maxRetryDelayMs: 100,
    });
    const calls = [],
      logs = [];
    let accepts = false;
    const bridge = new CopilotBridge(
      {
        sessionId: 'native',
        invoke: async (...args) => {
          calls.push(args);
          return { success: accepts };
        },
      },
      session,
      (message) => logs.push(message),
    );
    t.after(() => bridge.close());
    await session.ready;
    const permission = (requestId) => ({
      type: 'permission.requested',
      data: {
        requestId,
        promptRequest: { kind: 'shell', fullCommandText: 'git status' },
      },
    });
    bridge.handle(permission('first'));
    const first = await wait(async () => (await session.list())[0]);
    assert.equal(first.session_id, session.sessionId);
    assert.equal(calls.length, 0);
    await session.answer(first.id, { selected_choice_ids: ['reject'] });
    await wait(async () => (await session.get(first.id)).state === 'pending');
    assert.deepEqual(calls[0], ['permission', 'first', { kind: 'reject' }]);
    accepts = true;
    await session.answer(first.id, { selected_choice_ids: ['approve-once'] });
    await wait(
      async () => (await session.get(first.id)).acknowledgements?.at(-1)?.status === 'accepted',
    );
    assert.equal((await session.get(first.id)).state, 'submitted');
    bridge.handle({
      type: 'permission.completed',
      data: { requestId: 'first', result: { kind: 'approve-once' } },
    });
    await wait(async () => (await session.get(first.id)).state === 'resolved');
    bridge.handle(permission('dismissed'));
    const dismissed = await wait(async () =>
      (await session.list()).find((item) => item.id !== first.id),
    );
    const count = calls.length;
    await session.dismiss(dismissed.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.length, count);
    bridge.handle(permission('stranded'));
    await wait(async () => (await session.list()).length === 3);
    logs.length = 0;
    oldInstance = session.instanceId;
    await stop();
    // Sloppy's graceful app shutdown also removes its discovery file.
    await rm(file, { force: true });
    await wait(() => !session.online);
    bridge.handle(permission('offline'));
    await wait(() => session.lastError?.includes('Enable Sloppy service server'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(logs, []);
    await start();
    await wait(() => session.online && session.instanceId !== oldInstance);
    assert.deepEqual(await session.list(), []);
    assert.deepEqual(logs, []);
    bridge.handle(permission('fresh'));
    await wait(async () => (await session.list()).length === 1);

    // Copy just the distribution, without node_modules, as the Rust launcher does.
    const bundle = join(directory, 'bundle');
    await cp(new URL('../dist', import.meta.url), bundle, { recursive: true });
    await writeFile(join(bundle, 'package.json'), '{"type":"module"}');
    const relayFile = join(directory, 'relay.json');
    relay = await startCopilotHost(relayFile, session);
    const hook = spawn(process.execPath, [join(bundle, 'hook.mjs')], {
      cwd: directory,
      env: { ...process.env, SLOPPY_CONNECTION_FILE: file, SLOPPY_COPILOT_RELAY_FILE: relayFile },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '',
      errors = '';
    hook.stdout.on('data', (data) => {
      output += data;
    });
    hook.stderr.on('data', (data) => {
      errors += data;
    });
    const ended = once(hook, 'exit');
    hook.stdin.end(
      JSON.stringify({ notification_type: 'agent_update', message: 'Finished safely' }),
    );
    const [code] = await ended;
    assert.equal(code, 0, errors);
    assert.equal(errors, '');
    assert.equal(output.trim(), '{}');
    const update = (await session.list()).find((item) => item.message === 'Finished safely');
    assert.ok(update, 'hook update belongs to the extension session');
    assert.equal(update.session_id, session.sessionId);

    // Copilot replaces the initial extension process when resuming a conversation.
    // Even a forced stop must retain the launch's one Sloppy session.
    const sessionID = session.sessionId;
    async function extensionProcess(create) {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { attachCopilotHost } from ${JSON.stringify(pathToFileURL(join(bundle, 'index.js')).href)};
        const bridge = await attachCopilotHost(${JSON.stringify(relayFile)}, {
          sessionId: 'restarted-native-session',
          async invoke(kind, requestId, response) {
            console.log('invoked');
            setImmediate(() => bridge.handle({ type: 'permission.completed', data: { requestId, result: response } }));
            return { success: true };
          }
        });
        if (${create}) bridge.handle({ type: 'permission.requested', data: {
          requestId: 'restart-permission', promptRequest: { kind: 'shell', fullCommandText: 'git status' }
        } });
        console.log('attached');
      `,
        ],
        {
          cwd: directory,
          env: { ...process.env, SLOPPY_CONNECTION_FILE: file },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '',
        errors = '';
      child.stdout.on('data', (part) => {
        output += part;
      });
      child.stderr.on('data', (part) => {
        errors += part;
      });
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await exited;
        }
      };
      t.after(stop);
      await wait(() => {
        assert.equal(child.exitCode, null, errors);
        return output.includes('\n');
      });
      return { stop, output: () => output };
    }
    const initial = await extensionProcess(true);
    const pending = await wait(async () =>
      (await session.list()).find((item) => item.origin?.session_id === 'restarted-native-session'),
    );
    await initial.stop();
    assert.equal(session.online, true, 'extension exit does not disconnect Sloppy');
    const resumed = await extensionProcess(false);
    assert.equal(session.sessionId, sessionID);
    await session.answer(pending.id, { selected_choice_ids: ['approve-once'] });
    await wait(async () => (await session.get(pending.id)).state === 'resolved');
    assert.match(resumed.output(), /invoked/);
    await resumed.stop();
    assert.equal(session.online, true);
    await relay.close();
    relay = undefined;
    assert.equal(session.online, false, 'execution owner shutdown closes the Sloppy session');
  },
);
