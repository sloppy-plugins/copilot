import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { SloppySession, type JsonObject } from '@sloppy-plugins/sdk';
import { CopilotBridge, type NativeHost } from './index.js';
import type { NativeEvent } from './mapping.js';
import { relayEndpoint, startNotificationRelay } from './notification-relay.js';
import { copilotDiagnostics } from './diagnostics.js';

function channel(socket: Socket, receive: (message: JsonObject) => void) {
  let input = '';
  socket.setEncoding('utf8');
  socket.on('data', (part: string) => {
    input += part;
    if (Buffer.byteLength(input) > 2 * 1024 * 1024) {
      socket.destroy(new Error('Copilot bridge message exceeds 2 MiB'));
      return;
    }
    let newline;
    while ((newline = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      try {
        const message: unknown = JSON.parse(line);
        if (!message || typeof message !== 'object' || Array.isArray(message))
          throw new Error('Invalid Copilot bridge message');
        receive(message as JsonObject);
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  });
  return (message: JsonObject) => socket.write(JSON.stringify(message) + '\n');
}

export async function startCopilotHost(
  file: string,
  session = new SloppySession({
    pluginId: 'copilot',
    application: 'sloppy',
  }),
) {
  const bridges = new Map<
    string,
    {
      bridge: CopilotBridge;
      invoke: NativeHost['invoke'];
      socket: Socket;
    }
  >();
  const relay = await startNotificationRelay(file, session, (socket, sessionId) => {
    const pending = new Map<
      string,
      {
        resolve: (result: { success: boolean }) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let entry = bridges.get(sessionId);
    const send = channel(socket, (message) => {
      if (message.type === 'event') {
        const event = message.event as NativeEvent;
        if (
          !event ||
          typeof event.type !== 'string' ||
          !event.data ||
          typeof event.data !== 'object'
        )
          throw new Error('Invalid native Copilot event');
        entry!.bridge.handle(event);
      } else if (message.type === 'reply' && typeof message.id === 'string') {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (typeof message.error === 'string') request.reject(new Error(message.error));
        else request.resolve({ success: message.success === true });
      } else throw new Error('Unknown Copilot bridge message');
    });
    const invoke: NativeHost['invoke'] = (kind, requestId, response) =>
      new Promise((resolve, reject) => {
        if (socket.destroyed) {
          reject(new Error('Copilot extension is disconnected'));
          return;
        }
        const id = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('Copilot native response timed out'));
        }, 10_000);
        pending.set(id, { resolve, reject, timer });
        send({ type: 'invoke', id, kind, requestId, response });
      });
    if (entry) {
      entry.socket.destroy();
      entry.socket = socket;
      entry.invoke = invoke;
    } else {
      const host: NativeHost = {
        sessionId,
        invoke: (...args) => bridges.get(sessionId)!.invoke(...args),
      };
      entry = { bridge: new CopilotBridge(host, session), invoke, socket };
      bridges.set(sessionId, entry);
    }
    socket.on('close', () => {
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('Copilot extension disconnected during response delivery'));
      }
      pending.clear();
    });
    send({ type: 'ready' });
  });
  return {
    session,
    async close() {
      for (const entry of bridges.values()) entry.bridge.close(false);
      session.close();
      await relay.close();
    },
  };
}

export async function attachCopilotHost(file: string, native: NativeHost) {
  const endpoint = await relayEndpoint(file);
  const socket = createConnection({ host: '127.0.0.1', port: endpoint.port });
  const events = new EventEmitter();
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => socket.destroy(new Error('Copilot bridge attachment timed out')),
      3_000,
    );
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      reject(new Error('Copilot bridge disconnected'));
      events.emit('disconnected');
    });
    const send = channel(socket, (message) => {
      if (message.type === 'ready') {
        clearTimeout(timer);
        resolve();
      } else if (message.type === 'invoke') {
        if (
          typeof message.id !== 'string' ||
          typeof message.kind !== 'string' ||
          typeof message.requestId !== 'string'
        )
          throw new Error('Invalid Copilot response invocation');
        void native.invoke(message.kind, message.requestId, message.response).then(
          (result) => send({ type: 'reply', id: message.id, success: result.success }),
          (error) => send({ type: 'reply', id: message.id, error: String(error) }),
        );
      } else throw new Error('Unknown Copilot host message');
    });
    socket.on('connect', () =>
      send({ token: endpoint.token, attach: true, sessionId: native.sessionId }),
    );
  });
  await ready;
  socket.on('error', (error) => copilotDiagnostics.record('bridge_connection', error));
  return {
    handle(event: NativeEvent) {
      if (socket.destroyed) throw new Error('Copilot bridge is disconnected');
      socket.write(JSON.stringify({ type: 'event', event }) + '\n');
    },
    close() {
      socket.destroy();
    },
    events,
  };
}
