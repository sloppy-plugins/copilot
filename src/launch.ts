import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startCopilotHost } from './host.js';
import { copilotDiagnostics } from './diagnostics.js';

async function main() {
  const execution = process.env.SLOPPY_EXECUTION_DIR;
  if (!execution || !process.env.SLOPPY_EXECUTION_ID)
    throw new Error(
      'Start this plugin with `sloppy copilot`; running its launcher directly does not provide the required plugin environment.',
    );
  const distribution = dirname(fileURLToPath(import.meta.url));
  const plugin = join(execution, 'copilot');
  await mkdir(join(plugin, 'extensions', 'sloppy'), { recursive: true });
  await mkdir(join(plugin, 'hooks'));
  const launchDistribution = join(plugin, 'dist');
  await cp(distribution, launchDistribution, { recursive: true });
  await writeFile(join(plugin, 'package.json'), '{"type":"module"}');
  await writeFile(
    join(plugin, 'plugin.json'),
    JSON.stringify({
      name: 'sloppy-bridge',
      version: '0.1.0',
      description: 'Native Sloppy bridge',
      extensions: './extensions',
      hooks: './hooks/hooks.json',
    }),
  );
  await writeFile(
    join(plugin, 'extensions', 'sloppy', 'extension.mjs'),
    `import ${JSON.stringify(pathToFileURL(join(launchDistribution, 'extension.mjs')).href)};`,
  );
  await writeFile(
    join(plugin, 'hooks', 'hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: {
        notification: [
          {
            type: 'command',
            exec: process.execPath,
            args: [join(launchDistribution, 'hook.mjs')],
            timeoutSec: 5,
          },
        ],
      },
    }),
  );
  const relayFile = join(execution, 'notification-relay.json');
  const host = await startCopilotHost(relayFile);
  let child: ChildProcess | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    child = spawn(
      'copilot',
      [
        '--experimental',
        '--allow-tool=extension-permission-access(plugin:sloppy-bridge:sloppy)',
        '--plugin-dir',
        plugin,
        ...process.argv.slice(2),
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, SLOPPY_COPILOT_RELAY_FILE: relayFile },
      },
    );
    const [code, signal] = await once(child, 'exit');
    process.exitCode = typeof code === 'number' ? code : signal === 'SIGINT' ? 130 : 1;
  } finally {
    await host.close();
  }
}

void main().catch((error) => {
  copilotDiagnostics.record('launcher', error);
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const message =
    code === 'ENOENT' && error instanceof Error && 'path' in error && error.path === 'copilot'
      ? "Cannot start GitHub Copilot: the 'copilot' command was not found. Install GitHub Copilot CLI and make sure `copilot --version` works in this terminal."
      : code === 'EACCES' && error instanceof Error && 'path' in error && error.path === 'copilot'
        ? "Cannot start GitHub Copilot: the 'copilot' command is not executable. Check its file permissions and your PATH."
        : error instanceof Error
          ? error.message
          : String(error);
  process.stderr.write(`sloppy copilot: ${message}\n`);
  process.exitCode = 1;
});
