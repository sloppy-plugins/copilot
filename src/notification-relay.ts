import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { SloppyError, type JsonObject, type SloppySession } from '@sloppy-plugins/sdk';
import { notificationUpdate } from './mapping.js';
import { copilotDiagnostics } from './diagnostics.js';

const limit = 2 * 1024 * 1024;
const timeout = 3_000;
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Copilot notification relay expects an object');
  return value as JsonObject;
}

export async function startNotificationRelay(
  file: string,
  session: SloppySession,
  attach?: (socket: Socket, sessionId: string) => void,
) {
  const token = randomBytes(32).toString('hex');
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', (error) => {
      copilotDiagnostics.record('notification_relay', error);
      socket.destroy();
    });
    socket.setTimeout(timeout, () => socket.destroy());
    let input = '';
    socket.setEncoding('utf8');
    const receive = (part: string) => {
      input += part;
      if (Buffer.byteLength(input) > limit) {
        socket.destroy();
        return;
      }
      if (!input.includes('\n')) return;
      socket.off('data', receive);
      void (async () => {
        try {
          const request = object(JSON.parse(input));
          if (request.token !== token) throw new Error('Invalid notification relay credentials');
          if (request.attach === true) {
            if (!attach || typeof request.sessionId !== 'string')
              throw new Error('Invalid Copilot extension attachment');
            socket.setTimeout(0);
            attach(socket, request.sessionId);
            return;
          }
          const content = notificationUpdate(object(request.payload));
          if (content) {
            if (!session.online)
              throw new SloppyError(
                'service_unavailable',
                session.lastError ?? 'Sloppy is disconnected',
              );
            await session.send(content).created;
          }
          socket.end('{"ok":true}\n');
        } catch (error) {
          socket.end(
            JSON.stringify({
              ok: false,
              error: String(error),
              ...(error instanceof SloppyError ? { code: error.code } : {}),
            }) + '\n',
          );
        }
      })();
    };
    socket.on('data', receive);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.on('error', (error) => copilotDiagnostics.record('notification_relay', error));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing relay address');
  try {
    await writeFile(file + '.tmp', JSON.stringify({ port: address.port, token }), { mode: 0o600 });
    await rename(file + '.tmp', file);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await unlink(file);
    },
  };
}

export async function relayEndpoint(file: string): Promise<{ port: number; token: string }> {
  const endpoint = object(JSON.parse(await readFile(file, 'utf8')));
  if (
    typeof endpoint.port !== 'number' ||
    !Number.isInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65535 ||
    typeof endpoint.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(endpoint.token)
  )
    throw new Error('Invalid Copilot notification relay endpoint');
  return { port: endpoint.port, token: endpoint.token };
}

export async function relayNotification(file: string, payload: JsonObject): Promise<void> {
  const deadline = Date.now() + timeout;
  let endpoint: JsonObject;
  for (;;) {
    try {
      endpoint = object(JSON.parse(await readFile(file, 'utf8')));
      break;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      if (Date.now() >= deadline)
        throw new Error('Copilot notification relay did not start', { cause: error });
      await delay(25);
    }
  }
  if (
    typeof endpoint.port !== 'number' ||
    !Number.isInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65535 ||
    typeof endpoint.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(endpoint.token)
  )
    throw new Error('Invalid Copilot notification relay endpoint');
  const port = endpoint.port;
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(
      () => socket.destroy(new Error('Copilot notification delivery timed out')),
      Math.max(1, deadline - Date.now()),
    );
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      reject(new Error('Copilot notification relay closed before acknowledgement'));
    });
    socket.on('connect', () =>
      socket.write(JSON.stringify({ token: endpoint.token, payload }) + '\n'),
    );
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', (part: string) => {
      reply += part;
      if (Buffer.byteLength(reply) > limit) {
        socket.destroy(new Error('Copilot notification relay response exceeds 2 MiB'));
        return;
      }
      if (!reply.includes('\n')) return;
      try {
        const result = object(JSON.parse(reply));
        if (result.ok !== true)
          throw new SloppyError(
            typeof result.code === 'string' ? result.code : 'delivery_error',
            String(result.error ?? 'Notification delivery failed'),
          );
        resolve();
        socket.destroy();
      } catch (error) {
        reject(error);
        socket.destroy();
      }
    });
  });
}
