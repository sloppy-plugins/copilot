import {
  SloppySession,
  type BubblePromise,
  type JsonObject,
  type Notification,
} from '@sloppy-plugins/sdk';
import { nativeResponse, notification, type NativeEvent } from './mapping.js';
import { CopilotDiagnostics } from './diagnostics.js';
export { notification, nativeResponse, schemaQuestions, notificationUpdate } from './mapping.js';
export { startNotificationRelay, relayNotification } from './notification-relay.js';
export { startCopilotHost, attachCopilotHost } from './host.js';
export { CopilotDiagnostics } from './diagnostics.js';

export interface NativeHost {
  sessionId: string;
  invoke(kind: string, requestId: string, response: unknown): Promise<{ success: boolean }>;
}
interface Pending {
  event: NativeEvent;
  content: JsonObject;
  bubble: BubblePromise;
  sent: boolean;
  completed: boolean;
}
function expectedDisconnect(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['closed', 'session_lost', 'service_unavailable'].includes(String(error.code))
  );
}
export class CopilotBridge {
  private pending = new Map<string, Pending>();
  private seen = new Set<string>();
  private stopped = false;
  private finalMessage: string | undefined;
  private connectionError: string | null = null;
  private report: (message: string) => void;

  constructor(
    private native: NativeHost,
    readonly sloppy = new SloppySession({ pluginId: 'copilot', application: 'sloppy' }),
    report?: (message: string) => void,
  ) {
    const diagnostics = new CopilotDiagnostics(sloppy);
    this.report = report ?? ((message) => diagnostics.record('bridge', message));
    sloppy.on('notification', (item: Notification) => {
      for (const [requestId, pending] of this.pending) {
        if (pending.bubble.id === item.id) {
          void this.observe(requestId, pending, item).catch((error) => {
            if (!expectedDisconnect(error)) this.report(String(error));
          });
          break;
        }
      }
    });
    sloppy.on('status', ({ online, error, code }) => {
      if (!online && error && code !== 'service_unavailable' && error !== this.connectionError)
        this.report(`Service connection: ${error}`);
      this.connectionError = online ? null : error;
    });
    sloppy.on('session_lost', () => {
      this.pending.clear();
      this.finalMessage = undefined;
    });
  }

  handle(event: NativeEvent): void {
    if (this.stopped) return;
    if (this.completion(event)) return;
    if (
      this.stopped ||
      !/^(permission|user_input|elicitation)\.(requested|completed)$/.test(event.type)
    )
      return;
    const requestId = event.data.requestId;
    if (typeof requestId !== 'string') {
      this.report('Native event is missing its request ID');
      return;
    }
    if (event.type.endsWith('.completed')) {
      this.remember(requestId);
      const pending = this.pending.get(requestId);
      if (!pending || pending.completed) return;
      pending.completed = true;
      const kind = event.type.split('.')[0];
      const value =
        kind === 'permission'
          ? event.data.result
          : kind === 'user_input'
            ? event.data.answer
            : { action: event.data.action, content: event.data.content ?? null };
      void pending.bubble.created
        .then(async () => {
          if (this.stopped || this.pending.get(requestId) !== pending) return;
          await this.sloppy.resolve(pending.bubble.id, { value, selected_choice_ids: [] });
        })
        .catch((error) => {
          if (!expectedDisconnect(error)) this.report(`Native completion: ${error}`);
        })
        .finally(() => {
          if (this.pending.get(requestId) === pending) this.pending.delete(requestId);
        });
      return;
    }
    if (
      event.data.resolvedByHook === true ||
      this.seen.has(requestId) ||
      this.pending.has(requestId)
    )
      return;
    if (!this.sloppy.online) {
      return;
    }
    try {
      const content = notification(event, this.native.sessionId);
      this.remember(requestId);
      const bubble = this.sloppy.send(content);
      const pending = { event, content, bubble, sent: false, completed: false };
      this.pending.set(requestId, pending);
      bubble.catch((error) => {
        if (this.pending.get(requestId) === pending) this.pending.delete(requestId);
        if (
          !expectedDisconnect(error) &&
          !(
            error instanceof Error &&
            'code' in error &&
            ['dismissed', 'closed'].includes(String(error.code))
          )
        )
          this.report(`Bubble ${requestId}: ${error}`);
      });
      bubble.created.catch((error) => {
        if (!expectedDisconnect(error)) this.report(`Creating bubble ${requestId}: ${error}`);
      });
    } catch (error) {
      this.report(`Mapping native request: ${error}`);
    }
  }

  private completion(event: NativeEvent): boolean {
    if (
      ![
        'assistant.message',
        'assistant.idle',
        'session.idle',
        'user.message',
        'assistant.turn_start',
        'session.error',
      ].includes(event.type)
    )
      return false;
    // Subagent output must neither notify nor replace the main agent's answer.
    if (event.agentId || event.data.parentToolCallId) return true;
    if (event.type === 'assistant.message') {
      const content = event.data.content;
      this.finalMessage =
        typeof content === 'string' &&
        event.data.hasToolRequests !== true &&
        !(Array.isArray(event.data.toolRequests) && event.data.toolRequests.length) &&
        !['commentary', 'thinking', 'analysis', 'reasoning'].includes(String(event.data.phase))
          ? [...content.trim()].slice(0, 12_000).join('')
          : undefined;
    } else if (event.type === 'assistant.idle' || event.type === 'session.idle') {
      const message = this.finalMessage;
      this.finalMessage = undefined;
      if (message && !event.data.aborted && this.sloppy.online) {
        try {
          const bubble = this.sloppy.send({
            kind: 'information',
            title: 'Copilot finished',
            message,
            requires_response: false,
            origin: {
              application: 'copilot',
              plugin: 'copilot',
              instance: 'sdk',
              session_id: this.native.sessionId,
            },
          });
          for (const work of [bubble, bubble.created])
            void work.catch((error) => {
              if (!expectedDisconnect(error)) this.report(`Completion notification: ${error}`);
            });
        } catch (error) {
          this.report(`Completion notification: ${error}`);
        }
      }
    } else this.finalMessage = undefined;
    return true;
  }

  private remember(requestId: string): void {
    this.seen.add(requestId);
    if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
  }

  private async observe(requestId: string, pending: Pending, item: Notification): Promise<void> {
    if (this.stopped || pending.completed) return;
    if (['resolved', 'cancelled'].includes(item.state)) {
      this.pending.delete(requestId);
      return;
    }
    if (item.state !== 'submitted' || pending.sent || !item.resolution) return;
    pending.sent = true;
    let success = false;
    let message: string | undefined;
    try {
      const reply = nativeResponse(pending.event, pending.content, item.resolution.answer);
      if (pending.completed || this.stopped || this.pending.get(requestId) !== pending) return;
      const result = await this.native.invoke(pending.event.type.split('.')[0], requestId, reply);
      success = result.success === true;
      if (!success)
        message = 'Copilot did not accept the response; answer in the terminal or try again.';
    } catch (error) {
      message = `Native response failed: ${error}`;
      this.report(message);
    }
    if (pending.completed || this.stopped || this.pending.get(requestId) !== pending) return;
    await this.sloppy.acknowledge(item.id, success ? 'accepted' : 'rejected', message);
    if (!success) {
      pending.sent = false;
      const current = await this.sloppy.get(item.id);
      if (this.pending.get(requestId) === pending) await this.observe(requestId, pending, current);
    }
  }

  close(closeSession = true): void {
    this.stopped = true;
    this.pending.clear();
    this.seen.clear();
    this.finalMessage = undefined;
    if (closeSession) this.sloppy.close();
  }
}
