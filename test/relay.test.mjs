import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { relayNotification, startNotificationRelay } from '../dist/index.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sloppy-relay-'));
  const file = join(directory, 'relay.json');
  const items = [];
  const session = {
    online: true,
    send(content) {
      items.push(content);
      return { created: Promise.resolve(content) };
    },
  };
  const relay = await startNotificationRelay(file, session);
  t.after(async () => {
    await relay.close();
    await rm(directory, { recursive: true });
  });
  return { file, session, items };
}

test('notification hooks reuse one session, suppress dialogs, and retain updates', async (t) => {
  const { file, items } = await setup(t);
  await Promise.all([
    relayNotification(file, { notification_type: 'agent_update', message: 'First update' }),
    relayNotification(file, { notification_type: 'agent_update', message: 'Second update' }),
    relayNotification(file, { notification_type: 'permission_prompt', message: 'Duplicate' }),
    relayNotification(file, { notification_type: 'elicitation_dialog', message: 'Duplicate' }),
    relayNotification(file, { notification_type: 'agent_completed', message: 'Subagent finished' }),
    relayNotification(file, { notification_type: 'agent_idle', message: 'Subagent idle' }),
  ]);
  assert.deepEqual(items.map((item) => item.message).sort(), ['First update', 'Second update']);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('relay rejects wrong credentials without creating a bubble', async (t) => {
  const { file, items } = await setup(t);
  const endpoint = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...endpoint, token: '0'.repeat(64) }));
  await assert.rejects(relayNotification(file, { message: 'Not authenticated' }), /credentials/);
  assert.equal(items.length, 0);
});

test('relay reports service disconnect and delivery failures without another session', async (t) => {
  const { file, session, items } = await setup(t);
  session.online = false;
  session.lastError = 'Connection interrupted';
  await assert.rejects(
    relayNotification(file, { message: 'Offline' }),
    (error) => error.code === 'service_unavailable' && /Connection interrupted/.test(error.message),
  );
  assert.equal(items.length, 0);
  session.online = true;
  session.send = () => ({ created: Promise.reject(new Error('Service refused update')) });
  await assert.rejects(relayNotification(file, { message: 'Failed' }), /Service refused update/);
});
test('notification hook stays silent when Sloppy is offline', async (t) => {
  const { file, session, items } = await setup(t);
  session.online = false;
  session.lastError = 'Sloppy is not running; waiting for it to start';
  const hook = spawn(
    process.execPath,
    [fileURLToPath(new URL('../dist/hook.mjs', import.meta.url))],
    {
      env: { ...process.env, SLOPPY_COPILOT_RELAY_FILE: file },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stdout = '',
    stderr = '';
  hook.stdout.on('data', (part) => {
    stdout += part;
  });
  hook.stderr.on('data', (part) => {
    stderr += part;
  });
  const ended = once(hook, 'exit');
  hook.stdin.end(JSON.stringify({ message: 'Offline update' }));
  const [code] = await ended;
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(stdout, '{}\n'); // Required empty hook result, not TUI output.
  assert.equal(items.length, 0);
});

test('hook waits for extension startup without opening its own session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sloppy-relay-start-'));
  const file = join(directory, 'relay.json');
  const delivery = relayNotification(file, { message: 'Startup update' });
  await new Promise((resolve) => setTimeout(resolve, 75));
  const items = [];
  const relay = await startNotificationRelay(file, {
    online: true,
    send(content) {
      items.push(content);
      return { created: Promise.resolve(content) };
    },
  });
  t.after(async () => {
    await relay.close();
    await rm(directory, { recursive: true });
  });
  await delivery;
  assert.equal(items[0].message, 'Startup update');
});
