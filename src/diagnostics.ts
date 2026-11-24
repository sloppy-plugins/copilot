import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { basename, dirname, join } from 'node:path';
import {
  SessionLog,
  SloppyError,
  connectionPath,
  type DiagnosticDetail,
  type SloppySession,
} from '@sloppy-plugins/sdk';

const codes = [
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EACCES',
  'EPERM',
  'ENOENT',
  'EADDRINUSE',
  'EIO',
  'protocol_error',
  'plugin_version_mismatch',
  'discovery_error',
  'service_unavailable',
  'session_lost',
  'closed',
  'identity_error',
  'invalid_input',
  'server_trust_required',
  'server_identity_changed',
];

export class CopilotDiagnostics extends EventEmitter {
  private readonly id = randomUUID();
  diagnosticError: SloppyError | null = null;

  constructor(private readonly session?: Pick<SloppySession, 'diagnosticFile'>) {
    super();
  }

  record(operation: NonNullable<DiagnosticDetail['operation']>, error: unknown): void {
    try {
      const file = this.session?.diagnosticFile;
      const directory = file
        ? dirname(file)
        : join(dirname(connectionPath()), 'logs', 'client-sessions');
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const code =
        codes.find(
          (code) =>
            (error instanceof Error && 'code' in error && error.code === code) ||
            text.includes(code),
        ) ?? 'other';
      new SessionLog(directory, this.id).record(
        file ? basename(file, '.log') : this.id,
        'adapter_error',
        { component: 'copilot', operation, code },
      );
      this.diagnosticError = null;
    } catch {
      this.diagnosticError = new SloppyError(
        'diagnostic_error',
        'Cannot write private Copilot diagnostic log',
      );
      this.emit('diagnostic_error', this.diagnosticError);
    }
  }
}

export const copilotDiagnostics = new CopilotDiagnostics();
