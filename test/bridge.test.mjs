import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  CopilotBridge,
  nativeResponse,
  notification,
  notificationUpdate,
  schemaQuestions,
} from '../dist/index.js';

const turn = () => new Promise(setImmediate);
const event = (type, data = {}) => ({ type, data: { requestId: 'r1', ...data } });
const permission = (prompt = {}) =>
  event('permission.requested', {
    promptRequest: {
      kind: 'shell',
      fullCommandText: 'git status',
      ...prompt,
    },
  });

class Session extends EventEmitter {
  online = true;
  items = new Map();
  acknowledgements = [];
  closed = false;
  send(content) {
    const id = `bubble-${this.items.size + 1}`;
    const item = { id, ...content, state: 'pending' };
    this.items.set(id, item);
    return Object.assign(new Promise(() => {}), { id, created: Promise.resolve(item) });
  }
  async acknowledge(id, status, message) {
    this.acknowledgements.push({ id, status, message });
    const item = this.items.get(id);
    if (status === 'rejected') item.state = 'pending';
    return item;
  }
  async resolve(id, answer) {
    const item = this.items.get(id);
    item.state = 'resolved';
    item.resolution = { answer };
    return item;
  }
  async get(id) {
    return this.items.get(id);
  }
  close() {
    this.closed = true;
  }
  submit(answer) {
    const item = this.items.values().next().value;
    Object.assign(item, { state: 'submitted', resolution: { answer } });
    this.emit('notification', item);
  }
}
function setup(invoke = async () => ({ success: true })) {
  const calls = [],
    logs = [],
    sloppy = new Session();
  const native = {
    sessionId: 'native-session',
    invoke: (...args) => {
      calls.push(args);
      return invoke(...args);
    },
  };
  const bridge = new CopilotBridge(native, sloppy, (message) => logs.push(message));
  return { bridge, sloppy, calls, logs };
}

test('main completion is shown before background work goes idle and is not duplicated later', () => {
  const { bridge, sloppy } = setup();
  bridge.handle({
    type: 'assistant.message',
    data: { content: 'Main task complete', phase: 'response' },
  });
  bridge.handle({
    type: 'assistant.message',
    agentId: 'child',
    data: { content: 'Child complete' },
  });
  bridge.handle({ type: 'assistant.idle', agentId: 'child', data: {} });
  assert.equal(sloppy.items.size, 0);
  bridge.handle({ type: 'assistant.idle', data: {} });
  assert.equal(sloppy.items.size, 1);
  assert.equal(sloppy.items.get('bubble-1').message, 'Main task complete');
  assert.equal(sloppy.items.get('bubble-1').title, 'Copilot finished');
  bridge.handle({ type: 'session.idle', data: {} });
  bridge.handle({ type: 'assistant.idle', data: {} });
  assert.equal(sloppy.items.size, 1);
});

test('subagent metadata, tool commentary, interruptions and restart cannot create completion noise', () => {
  for (const events of [
    [
      { type: 'assistant.message', data: { content: 'Child', parentToolCallId: 'task' } },
      { type: 'assistant.idle', data: {} },
    ],
    [
      {
        type: 'assistant.message',
        data: { content: 'Running a tool', toolRequests: [{ name: 'bash' }] },
      },
      { type: 'assistant.idle', data: {} },
    ],
    [
      { type: 'assistant.message', data: { content: 'Commentary', phase: 'commentary' } },
      { type: 'assistant.idle', data: {} },
    ],
    [
      { type: 'assistant.message', data: { content: 'Interrupted' } },
      { type: 'assistant.idle', data: { aborted: true } },
      { type: 'session.idle', data: {} },
    ],
    [
      { type: 'assistant.message', data: { content: 'Old answer' } },
      { type: 'user.message', data: {} },
      { type: 'session.idle', data: {} },
    ],
  ]) {
    const { bridge, sloppy } = setup();
    for (const event of events) bridge.handle(event);
    assert.equal(sloppy.items.size, 0);
  }
  const { bridge, sloppy } = setup();
  bridge.handle({ type: 'assistant.message', data: { content: 'Before restart' } });
  sloppy.emit('session_lost');
  bridge.handle({ type: 'session.idle', data: {} });
  assert.equal(sloppy.items.size, 0);
});

test('the extension abstains from permissions and does not spawn a second bridge', async () => {
  const source = await readFile(new URL('../dist/extension.mjs', import.meta.url), 'utf8');
  assert.match(source, /kind: "no-result"/);
  assert.doesNotMatch(source, /child_process|__session|SLOPPY_EXECUTABLE/);
  const hook = await readFile(new URL('../dist/hook.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(hook, /new SloppySession/);
  assert.match(hook, /SLOPPY_COPILOT_RELAY_FILE/);
});
test('observing native requests never submits a decision; duplicates are suppressed', () => {
  const { bridge, sloppy, calls } = setup();
  bridge.handle(permission());
  bridge.handle(permission());
  bridge.handle(permission({ resolvedByHook: true }));
  assert.equal(sloppy.items.size, 1);
  assert.deepEqual(calls, []);
});
test('only an explicit proposal reaches native RPC; acceptance is not completion', async () => {
  const { bridge, sloppy, calls } = setup();
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['reject'] });
  await turn();
  assert.deepEqual(calls, [['permission', 'r1', { kind: 'reject' }]]);
  assert.equal(sloppy.acknowledgements[0].status, 'accepted');
  assert.equal(sloppy.items.get('bubble-1').state, 'submitted');
  bridge.handle(event('permission.completed', { result: { kind: 'reject' } }));
  await turn();
  assert.equal(sloppy.items.get('bubble-1').state, 'resolved');
  bridge.handle(permission());
  assert.equal(sloppy.items.size, 1);
});
test('native rejection reopens the proposal and a second answer can be sent', async () => {
  let accepted = false;
  const { bridge, sloppy, calls } = setup(async () => ({ success: accepted }));
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['reject'] });
  await turn();
  assert.equal(sloppy.items.get('bubble-1').state, 'pending');
  accepted = true;
  sloppy.submit({ selected_choice_ids: ['approve-once'] });
  await turn();
  assert.equal(calls.length, 2);
  assert.equal(sloppy.acknowledgements[1].status, 'accepted');
});
test('native completion wins a race with a late RPC acknowledgement', async () => {
  let finish;
  const { bridge, sloppy } = setup(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['reject'] });
  bridge.handle(event('permission.completed', { result: { kind: 'approve-once' } }));
  await turn();
  finish({ success: false });
  await turn();
  assert.deepEqual(sloppy.items.get('bubble-1').resolution.answer.value, { kind: 'approve-once' });
  assert.deepEqual(sloppy.acknowledgements, []);
});
test('completion before permission-context lookup finishes fences the delayed request', () => {
  const { bridge, sloppy, calls } = setup();
  bridge.handle(event('permission.completed', { result: { kind: 'approved' } }));
  bridge.handle(permission({ canOfferSessionApproval: true, commandIdentifiers: ['rm'] }));
  assert.equal(sloppy.items.size, 0);
  assert.deepEqual(calls, []);
});
test('RPC errors are visible and reject the proposal without inventing completion', async () => {
  const { bridge, sloppy, logs } = setup(async () => {
    throw new Error('Connection lost');
  });
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['reject'] });
  await turn();
  assert.match(logs[0], /Connection lost/);
  assert.match(sloppy.acknowledgements[0].message, /Connection lost/);
  assert.equal(sloppy.items.get('bubble-1').state, 'pending');
});
test('disconnected requests remain native-only and closing stops stale controls', async () => {
  const { bridge, sloppy, calls, logs } = setup();
  sloppy.online = false;
  bridge.handle(permission());
  assert.equal(sloppy.items.size, 0);
  assert.deepEqual(logs, []);
  sloppy.online = true;
  bridge.handle(permission());
  bridge.close();
  sloppy.submit({ selected_choice_ids: ['reject'] });
  await turn();
  assert.deepEqual(calls, []);
  assert.equal(sloppy.closed, true);
});
test('expected disconnects stay silent while unexpected errors are reported', () => {
  const { sloppy, logs } = setup();
  const error = 'Sloppy is not running; waiting for it to start';
  for (let i = 0; i < 3; i++)
    sloppy.emit('status', { online: false, error, code: 'service_unavailable' });
  assert.deepEqual(logs, []);
  sloppy.emit('status', { online: true, error: null });
  sloppy.emit('status', { online: false, error, code: 'service_unavailable' });
  assert.equal(logs.length, 0);
  sloppy.emit('status', { online: false, error: 'Discovery access denied' });
  assert.equal(logs.at(-1), 'Service connection: Discovery access denied');
});
test('session loss during response acknowledgement does not write a terminal error', async () => {
  const { bridge, sloppy, logs } = setup();
  sloppy.acknowledge = async () => {
    throw Object.assign(new Error('Sloppy restarted'), { code: 'session_lost' });
  };
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['approve-once'] });
  await turn();
  assert.deepEqual(logs, []);
});
test('dismissal does not answer the native request', async () => {
  const { bridge, sloppy, calls } = setup();
  bridge.handle(permission());
  const item = sloppy.items.get('bubble-1');
  item.state = 'cancelled';
  sloppy.emit('notification', item);
  bridge.handle(permission());
  await turn();
  assert.equal(sloppy.items.size, 1);
  assert.deepEqual(calls, []);
});
test('session loss fences a settled proposal and its late native completion', async () => {
  let finish;
  const { bridge, sloppy } = setup(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  bridge.handle(permission());
  sloppy.submit({ selected_choice_ids: ['reject'] });
  sloppy.emit('session_lost', new Error('Service restarted'));
  bridge.handle(event('permission.completed', { result: { kind: 'approve-once' } }));
  finish({ success: true });
  await turn();
  assert.equal(sloppy.items.get('bubble-1').state, 'submitted');
  assert.deepEqual(sloppy.acknowledgements, []);
});
test('permission bodies preserve command, diff, resources, warnings, and scoped approval', () => {
  const command = notification(
    permission({
      canOfferSessionApproval: true,
      commandIdentifiers: ['git status'],
      warning: 'Check this',
      requestSandboxBypass: true,
    }),
    's',
  );
  assert.equal(command.bubble.type, 'command');
  assert.match(command.message, /Check this.*outside the sandbox/s);
  assert.deepEqual(command.response.choices[1].value.approval.commandIdentifiers, ['git status']);
  for (const [diff, operation] of [
    ['--- /dev/null\n+++ b/x', 'create'],
    ['--- a/x\n+++ /dev/null', 'delete'],
    ['changed', 'edit'],
  ]) {
    const write = notification(
      permission({ kind: 'write', fileName: 'x', diff, canOfferSessionApproval: true }),
      's',
    );
    assert.equal(write.bubble.parameters.files[0].operation, operation);
    assert.equal(write.response.choices[1].value.approval.kind, 'write');
  }
  assert.equal(
    notification(permission({ kind: 'read', path: '/tmp/x' }), 's').bubble.parameters.resources[0]
      .name,
    '/tmp/x',
  );
  const tool = notification(
    permission({ kind: 'mcp', toolName: 'list', args: { title: '你好'.repeat(10_000) } }),
    's',
  );
  assert.equal(tool.bubble.type, 'report');
  assert.match(tool.bubble.parameters.sections[1].body, /preview truncated/);
  assert.doesNotMatch(tool.bubble.parameters.sections[1].body, /\ufffd/);
});
test('user-input choices and custom answers retain native freeform semantics', () => {
  const input = event('user_input.requested', {
    question: 'Database?',
    choices: ['SQLite', 'Postgres'],
    allowFreeform: false,
  });
  const content = notification(input, 's');
  assert.equal(content.bubble.parameters.questions[0].response.allow_custom, false);
  assert.deepEqual(nativeResponse(input, content, { value: { answer: 'SQLite' } }), {
    answer: 'SQLite',
    wasFreeform: false,
  });
  assert.deepEqual(nativeResponse(input, content, { value: { answer: 'Other' } }), {
    answer: 'Other',
    wasFreeform: true,
  });
});
test('command approvals retain exact identifiers and the native repo scope', () => {
  const request = permission({
    kind: 'commands',
    canOfferSessionApproval: true,
    commandIdentifiers: ['rm'],
  });
  request.data.permissionContext = {
    workingDirectory: '/Projects/sloppy/subdirectory',
    locationKey: '/Projects/sloppy',
    locationType: 'repo',
  };
  const content = notification(request, 's');
  assert.equal(content.bubble.parameters.working_directory, '/Projects/sloppy/subdirectory');
  assert.deepEqual(
    content.response.choices.map((c) => c.id),
    ['approve-once', 'approve-for-location', 'reject'],
  );
  assert.equal(content.response.choices[1].label, 'Always allow rm in this repo');
  assert.deepEqual(
    nativeResponse(request, content, { selected_choice_ids: ['approve-for-location'] }),
    {
      kind: 'approve-for-location',
      locationKey: '/Projects/sloppy',
      approval: { kind: 'commands', commandIdentifiers: ['rm'] },
    },
  );
  request.data.permissionContext = { unavailable: true };
  assert.deepEqual(
    notification(request, 's').response.choices.map((c) => c.id),
    ['approve-once', 'reject'],
  );
});
test('path approvals distinguish exact session memory and structured access mode', () => {
  for (const mode of ['read', 'write', 'shell']) {
    const request = permission({ kind: 'path', paths: ['/tmp/example.log'], accessKind: mode });
    const content = notification(request, 's');
    assert.equal(content.title, 'Allow path access');
    assert.deepEqual(content.bubble.parameters.resources, [
      { kind: 'path', name: '/tmp/example.log', access: '', access_mode: mode },
    ]);
    assert.equal(content.response.choices[1].label, 'Remember this path for this session');
    assert.deepEqual(
      nativeResponse(request, content, { selected_choice_ids: ['approve-for-session'] }),
      {
        kind: 'approve-for-session',
      },
    );
  }
  assert.throws(
    () => notification(permission({ kind: 'path', paths: [], accessKind: 'shell' }), 's'),
    /explicit paths/,
  );
  assert.throws(
    () => notification(permission({ kind: 'path', paths: ['/tmp/x'], accessKind: 'other' }), 's'),
    /Unknown path access mode/,
  );
});
test('write snapshots determine operation without treating new contents as creation', () => {
  const fileName = '/Projects/sloppy/example.swift';
  const before = { path: fileName, content: '' },
    after = { path: fileName, content: 'updated' };
  for (const [fileEdits, operation, intention = 'Update file'] of [
    [[{ before, after }], 'edit'],
    [[{ before, after }], 'edit', 'Edit file'],
    [[{ before, after }], 'edit', 'Edit file.'],
    [[{ after }], 'create'],
    [[{ before }], 'delete'],
    [[{ before, after: { ...after, path: '/Projects/sloppy/renamed.swift' } }], 'rename'],
  ]) {
    const content = notification(
      permission({
        kind: 'write',
        fileName,
        intention,
        newFileContents: 'updated',
        fileEdits,
        diff: '@@ -0,0 +1 @@\n+updated',
      }),
      's',
    );
    assert.equal(content.bubble.parameters.files[0].operation, operation);
    assert.equal(content.message, '');
  }
  assert.equal(
    notification(
      permission({
        kind: 'write',
        fileName,
        newFileContents: 'updated',
        diff: '--- a/example.swift\n+++ b/example.swift\n@@ -1 +1 @@\n-old\n+new',
      }),
      's',
    ).bubble.parameters.files[0].operation,
    'edit',
  );
});
test('elicitation fields preserve labels, required flags, types, limits, and custom values', () => {
  const schema = {
    required: ['reader', 'areas'],
    properties: {
      reader: { type: 'string', oneOf: [{ const: 'proxy', title: 'Independent proxy' }] },
      areas: { type: 'array', items: { anyOf: [{ const: 'effects', title: 'Effects' }] } },
      enabled: { type: 'boolean' },
      limit: { type: 'number', minimum: 1, maximum: 5 },
    },
  };
  const questions = schemaQuestions(schema);
  assert.equal(questions[0].response.choices[0].label, 'Independent proxy');
  assert.equal(questions[0].required, true);
  assert.equal(questions[0].response.allow_custom, true);
  assert.equal(questions[1].response.value_type, 'multi_choice');
  assert.equal(questions[2].response.value_type, 'boolean');
  assert.equal(questions[3].response.maximum, 5);
  const input = event('elicitation.requested', { message: 'Configure', requestedSchema: schema });
  const content = notification(input, 's');
  assert.deepEqual(
    nativeResponse(input, content, { value: { reader: 'proxy', areas: ['effects'] } }),
    { action: 'accept', content: { reader: 'proxy', areas: ['effects'] } },
  );
  assert.deepEqual(nativeResponse(input, content, { selected_choice_ids: ['cancel'] }), {
    action: 'cancel',
  });
});
test('unsupported schema unions fall back to explicit JSON; URL authentication never opens a browser', () => {
  const input = event('elicitation.requested', {
    message: 'Complex',
    requestedSchema: {
      properties: { value: { type: 'string', oneOf: [{ type: 'string', pattern: '^a' }] } },
    },
  });
  const content = notification(input, 's');
  assert.equal(content.bubble.parameters.questions[0].id, 'content');
  assert.deepEqual(nativeResponse(input, content, { value: { content: { value: 'answer' } } }), {
    action: 'accept',
    content: { value: 'answer' },
  });
  const url = notification(
    event('elicitation.requested', { mode: 'url', url: 'https://example.test', message: 'Log in' }),
    's',
  );
  assert.equal(url.bubble.type, 'resources');
  assert.match(url.bubble.parameters.resources[0].access, /does not open URLs/);
});
test('notification hooks suppress duplicate dialogs but retain informational updates', () => {
  for (const notification_type of ['permission_prompt', 'elicitation_dialog'])
    assert.equal(notificationUpdate({ notification_type }), undefined);
  assert.equal(notificationUpdate({ message: 'Finished' }).message, 'Finished');
});
