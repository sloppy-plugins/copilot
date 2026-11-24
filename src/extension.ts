import type { CopilotSession } from '@microsoft/copilot-sdk';
import { attachCopilotHost } from './index.js';
import { copilotDiagnostics } from './diagnostics.js';
import type { NativeEvent } from './mapping.js';

export const joinOptions = {
  // Abstain explicitly so the host continues delivering native permission events.
  permissions: { onRequest: () => ({ kind: 'no-result' as const }) },
};
type RPC = CopilotSession['rpc'];
async function main() {
  const { joinSession } = await import('@microsoft/copilot-sdk/extension');
  const session = await joinSession(joinOptions);
  const relayFile = process.env.SLOPPY_COPILOT_RELAY_FILE;
  if (!relayFile) throw new Error('Copilot notification relay is not configured');
  const bridge = await attachCopilotHost(relayFile, {
    sessionId: session.sessionId,
    invoke: async (kind, requestId, response) => {
      // Response values come from the plugin's own choices or validated Sloppy form answers.
      if (kind === 'permission')
        return session.rpc.permissions.handlePendingPermissionRequest({
          requestId,
          result: response as Parameters<
            RPC['permissions']['handlePendingPermissionRequest']
          >[0]['result'],
        });
      if (kind === 'user_input')
        return session.rpc.ui.handlePendingUserInput({
          requestId,
          response: response as Parameters<RPC['ui']['handlePendingUserInput']>[0]['response'],
        });
      if (kind === 'elicitation')
        return session.rpc.ui.handlePendingElicitation({
          requestId,
          result: response as Parameters<RPC['ui']['handlePendingElicitation']>[0]['result'],
        });
      throw new Error(`Unknown native response kind: ${kind}`);
    },
  });
  function forward(event: NativeEvent) {
    try {
      bridge.handle(event);
    } catch (error) {
      copilotDiagnostics.record('bridge_connection', error);
    }
  }
  let stopped = false;
  const preparing = new Map<string, object>();
  session.on((event) => {
    if (
      [
        'assistant.message',
        'assistant.idle',
        'session.idle',
        'user.message',
        'assistant.turn_start',
        'session.error',
      ].includes(event.type)
    ) {
      const data = event.data as Record<string, unknown>;
      // Keep prompts, tool arguments and encrypted reasoning out of this relay.
      forward({
        type: event.type,
        agentId: event.agentId,
        data:
          event.type === 'assistant.message'
            ? {
                content:
                  typeof data.content === 'string'
                    ? [...data.content].slice(0, 12_000).join('')
                    : '',
                phase: data.phase,
                hasToolRequests: Array.isArray(data.toolRequests) && data.toolRequests.length > 0,
                parentToolCallId: data.parentToolCallId,
              }
            : { aborted: data.aborted, parentToolCallId: data.parentToolCallId },
      });
      return;
    }
    if (!/^(permission|user_input|elicitation)\.(requested|completed)$/.test(event.type)) return;
    const forwarded = { type: event.type, data: { ...event.data } };
    if (event.type === 'permission.completed') preparing.delete(event.data.requestId);
    if (
      event.type !== 'permission.requested' ||
      !event.data.promptRequest ||
      !['commands', 'write'].includes(event.data.promptRequest.kind) ||
      !('canOfferSessionApproval' in event.data.promptRequest) ||
      !event.data.promptRequest.canOfferSessionApproval
    ) {
      forward(forwarded);
      return;
    }
    const requestId = event.data.requestId;
    preparing.set(requestId, forwarded);
    void (async () => {
      let permissionContext;
      try {
        const { primary } = await session.rpc.permissions.paths.list();
        const location = await session.rpc.permissions.locations.resolve({
          workingDirectory: primary,
        });
        permissionContext = { ...location, workingDirectory: primary };
      } catch (error) {
        copilotDiagnostics.record('permission_scope', error);
        permissionContext = { unavailable: true };
      }
      if (stopped || preparing.get(requestId) !== forwarded) return;
      preparing.delete(requestId);
      forward({ ...forwarded, data: { ...forwarded.data, permissionContext } });
    })().catch((error) => copilotDiagnostics.record('extension', error));
  });
  const close = () => {
    if (stopped) return;
    stopped = true;
    preparing.clear();
    bridge.close();
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
}

void main().catch((error) => {
  copilotDiagnostics.record('extension', error);
  process.exit(1);
});
