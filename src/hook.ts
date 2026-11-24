import { SloppyError, type JsonObject } from '@sloppy-plugins/sdk';
import { notificationUpdate } from './mapping.js';
import { relayNotification } from './notification-relay.js';
import { copilotDiagnostics } from './diagnostics.js';

async function main() {
  let input = '';
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > 2 * 1024 * 1024)
      throw new Error('Copilot notification exceeds 2 MiB');
  }
  const payload: unknown = JSON.parse(input);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('Copilot notification must be an object');
  const content = notificationUpdate(payload as JsonObject);
  if (content) {
    try {
      const file = process.env.SLOPPY_COPILOT_RELAY_FILE;
      if (!file) throw new Error('Copilot notification relay is not configured');
      await relayNotification(file, payload as JsonObject);
    } catch (error) {
      if (!(
        error instanceof SloppyError &&
        ['service_unavailable', 'session_lost', 'closed'].includes(error.code)
      ))
        copilotDiagnostics.record('notification_hook', error);
    }
  }
}

try {
  await main();
} catch (error) {
  copilotDiagnostics.record('notification_hook', error);
}
process.stdout.on('error', (error) => copilotDiagnostics.record('notification_hook', error));
process.stdout.write('{}\n');
