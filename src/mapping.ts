import type { JsonObject } from '@sloppy-plugins/sdk';

export interface NativeEvent {
  type: string;
  data: JsonObject;
  agentId?: string;
}
interface Choice {
  id: string;
  label: string;
  value: unknown;
}
interface Response {
  value_type: string;
  choices: Choice[];
  allow_custom: boolean;
  minimum?: number;
  maximum?: number;
}
interface Question {
  id: string;
  title: string;
  description: string;
  required: boolean;
  response: Response;
}
interface Body {
  type: string;
  parameters: JsonObject;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}
function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}
function choice(id: string, label: string, value: unknown): Choice {
  return { id, label, value };
}
function response(value_type: string, choices: Choice[] = [], allow_custom = true): Response {
  return { value_type, choices, allow_custom };
}
function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`Missing ${name}`);
  return value;
}

export function schemaQuestions(value: unknown): Question[] | undefined {
  const schema = object(value);
  const properties = object(schema?.properties);
  if (!properties || Object.keys(properties).length === 0 || Object.keys(properties).length > 32)
    return undefined;
  const questions: Question[] = [];
  for (const [id, value] of Object.entries(properties)) {
    const field = object(value);
    if (!field) return undefined;
    const kind = text(field.type, 'object');
    const options = kind === 'array' ? object(field.items) : field;
    const choices: Choice[] = [];
    if (options && 'enum' in options) {
      if (!Array.isArray(options.enum)) return undefined;
      for (const [i, value] of options.enum.entries()) {
        const names = Array.isArray(field.enumNames) ? field.enumNames : [];
        choices.push(
          choice(`option-${i}`, text(names[i], text(value, JSON.stringify(value))), value),
        );
      }
    } else if (options && (kind === 'array' ? 'anyOf' : 'oneOf') in options) {
      const variants = options[kind === 'array' ? 'anyOf' : 'oneOf'];
      if (!Array.isArray(variants)) return undefined;
      for (const [i, value] of variants.entries()) {
        const variant = object(value);
        if (!variant || !('const' in variant)) return undefined;
        choices.push(
          choice(
            `option-${i}`,
            text(variant.title, text(variant.const, JSON.stringify(variant.const))),
            variant.const,
          ),
        );
      }
    }
    let value_type: string;
    if (choices.length) value_type = kind === 'array' ? 'multi_choice' : 'single_choice';
    else {
      const types: Record<string, string> = {
        string: 'text',
        number: 'number',
        integer: 'number',
        boolean: 'boolean',
        object: 'json',
        array: 'json',
      };
      if (!types[kind]) return undefined;
      value_type = types[kind];
    }
    const spec = response(
      value_type,
      choices,
      choices.length === 0 || ['string', 'array'].includes(kind),
    );
    if (typeof field.minimum === 'number') spec.minimum = field.minimum;
    if (typeof field.maximum === 'number') spec.maximum = field.maximum;
    questions.push({
      id,
      title: text(field.title, id),
      description: text(field.description),
      required: Array.isArray(schema?.required) && schema.required.includes(id),
      response: spec,
    });
  }
  return questions;
}

function writeOperation(prompt: JsonObject): string {
  const edits = Array.isArray(prompt.fileEdits) ? prompt.fileEdits : [];
  const edit = edits
    .map(object)
    .find((edit) =>
      [object(edit?.before)?.path, object(edit?.after)?.path].includes(prompt.fileName),
    );
  if (edit) {
    if (!object(edit.before)) return 'create';
    if (!object(edit.after)) return 'delete';
    return object(edit.before)?.path === object(edit.after)?.path ? 'edit' : 'rename';
  }
  const diff = text(prompt.diff);
  if (/^--- \/dev\/null(?:\r?$|\t)/m.test(diff)) return 'create';
  if (/^\+\+\+ \/dev\/null(?:\r?$|\t)/m.test(diff)) return 'delete';
  return 'edit';
}

function permissionBody(prompt: JsonObject, context?: JsonObject): Body {
  const kind = text(prompt.kind);
  if (['commands', 'shell'].includes(kind) && text(prompt.fullCommandText))
    return {
      type: 'command',
      parameters: {
        command: prompt.fullCommandText,
        working_directory:
          typeof prompt.workingDirectory === 'string'
            ? prompt.workingDirectory
            : typeof context?.workingDirectory === 'string'
              ? context.workingDirectory
              : null,
      },
    };
  if (kind === 'write') {
    const diff = text(prompt.diff);
    return {
      type: 'diff',
      parameters: {
        files: [
          {
            path: requiredText(prompt.fileName, 'file write path'),
            operation: writeOperation(prompt),
            diff,
          },
        ],
      },
    };
  }
  if (kind === 'path') {
    const mode = requiredText(prompt.accessKind, 'path access mode');
    if (!['read', 'write', 'shell'].includes(mode))
      throw new Error(`Unknown path access mode: ${mode}`);
    if (
      !Array.isArray(prompt.paths) ||
      prompt.paths.length === 0 ||
      !prompt.paths.every(
        (path): path is string => typeof path === 'string' && path.trim().length > 0,
      )
    )
      throw new Error('Path permission needs explicit paths');
    const names = prompt.paths;
    return {
      type: 'resources',
      parameters: {
        resources: names.map((name) => ({
          kind: 'path',
          name,
          access: '',
          access_mode: mode,
        })),
      },
    };
  }
  if (['mcp', 'custom-tool'].includes(kind) && prompt.args != null) {
    const argumentsText = JSON.stringify(prompt.args, null, 2);
    const bytes = Buffer.from(argumentsText);
    let body = argumentsText;
    if (bytes.length > 16_000) {
      let boundary = 16_000;
      while ((bytes[boundary] & 0xc0) === 0x80) boundary--;
      body =
        bytes.subarray(0, boundary).toString() +
        '\n... [preview truncated; inspect full arguments in the terminal]';
    }
    return {
      type: 'report',
      parameters: {
        sections: [
          {
            heading: 'Tool invocation',
            body:
              kind === 'mcp'
                ? `${text(prompt.serverName)} / ${text(prompt.toolName)}\n${text(prompt.toolTitle)}`
                : `${text(prompt.toolName)}\n${text(prompt.toolDescription)}`,
            code: false,
          },
          { heading: 'Arguments', body, code: true },
        ],
      },
    };
  }
  const resources: Record<string, [string, string, string]> = {
    read: ['file', text(prompt.path), 'Read'],
    url: ['network', text(prompt.url), 'Fetch'],
    mcp: ['tool', `${text(prompt.serverName)} / ${text(prompt.toolName)}`, text(prompt.toolTitle)],
    'custom-tool': ['tool', text(prompt.toolName), text(prompt.toolDescription)],
    memory: ['capability', text(prompt.fact), text(prompt.subject)],
  };
  const [scope, name, access] = resources[kind] ?? [
    'capability',
    kind || 'Agent permission',
    text(prompt.intention),
  ];
  return {
    type: 'resources',
    parameters: {
      resources: [
        {
          kind: scope,
          name: name || 'Requested resource',
          access,
        },
      ],
    },
  };
}

export function notification(event: NativeEvent, sessionId: string): JsonObject {
  const data = event.data;
  const kind = event.type.split('.')[0];
  let title: string;
  let message: string;
  let spec: Response;
  let bubble: Body;
  if (kind === 'permission') {
    const prompt = object(data.promptRequest) ?? object(data.permissionRequest);
    if (!prompt) throw new Error('Missing permission request');
    const context = object(data.permissionContext);
    title = prompt.kind === 'path' ? 'Allow path access' : 'Copilot requests permission';
    message =
      prompt.kind === 'write'
        ? /^(?:edit|update|create|delete|rename|write) files?\.?$/i.test(
            text(prompt.intention).trim(),
          )
          ? ''
          : text(prompt.intention)
        : prompt.kind === 'path'
          ? 'This action may read or write the following paths outside those currently allowed for this session.'
          : text(prompt.intention, 'Review the requested access before approving.');
    for (const key of ['warning', 'requestSandboxBypassReason'])
      if (text(prompt[key])) message += `${message ? '\n\n' : ''}${text(prompt[key])}`;
    if (prompt.requestSandboxBypass === true)
      message += `${message ? '\n\n' : ''}This requests access outside the sandbox.`;
    const choices = [
      choice('approve-once', 'Approve once', { kind: 'approve-once', approvedInteractively: true }),
      choice('reject', 'Reject', { kind: 'reject' }),
    ];
    const identifiers = Array.isArray(prompt.commandIdentifiers)
      ? prompt.commandIdentifiers
      : Array.isArray(prompt.commands)
        ? prompt.commands.flatMap((value) => {
            const command = object(value);
            return command && 'identifier' in command ? [command.identifier] : [];
          })
        : [];
    if (
      prompt.canOfferSessionApproval === true &&
      identifiers.length &&
      context?.unavailable !== true
    )
      choices.splice(
        1,
        0,
        choice(
          context ? 'approve-for-location' : 'approve-for-session',
          context
            ? `Always allow ${identifiers.join(', ')} in this ${context.locationType === 'repo' ? 'repo' : 'directory'}`
            : `Allow ${identifiers.join(', ')} for this session`,
          context
            ? {
                kind: 'approve-for-location',
                locationKey: requiredText(context.locationKey, 'permission location'),
                approval: { kind: 'commands', commandIdentifiers: identifiers },
              }
            : {
                kind: 'approve-for-session',
                approval: { kind: 'commands', commandIdentifiers: identifiers },
              },
        ),
      );
    if (
      prompt.kind === 'write' &&
      prompt.canOfferSessionApproval === true &&
      context?.unavailable !== true
    )
      choices.splice(
        1,
        0,
        choice(
          context ? 'approve-for-location' : 'approve-for-session',
          context
            ? `Always allow writes in this ${context.locationType === 'repo' ? 'repo' : 'directory'}`
            : 'Allow writes for this session',
          context
            ? {
                kind: 'approve-for-location',
                locationKey: requiredText(context.locationKey, 'permission location'),
                approval: { kind: 'write' },
              }
            : { kind: 'approve-for-session', approval: { kind: 'write' } },
        ),
      );
    if (prompt.kind === 'path')
      choices.splice(
        1,
        0,
        choice(
          'approve-for-session',
          Array.isArray(prompt.paths) && prompt.paths.length === 1
            ? 'Remember this path for this session'
            : 'Remember these paths for this session',
          { kind: 'approve-for-session' },
        ),
      );
    spec = response('single_choice', choices, false);
    bubble = permissionBody(prompt, context);
  } else if (kind === 'user_input') {
    title = 'Copilot requires input';
    const question = requiredText(data.question, 'native question');
    const choices = Array.isArray(data.choices)
      ? data.choices.flatMap((value, i) =>
          typeof value === 'string' ? [choice(`choice-${i + 1}`, value, value)] : [],
        )
      : [];
    const field = response(
      choices.length ? 'single_choice' : 'text',
      choices,
      typeof data.allowFreeform === 'boolean' ? data.allowFreeform : choices.length === 0,
    );
    bubble = {
      type: 'questionnaire',
      parameters: {
        questions: [
          { id: 'answer', title: question, description: '', required: true, response: field },
        ],
      },
    };
    spec = response('json');
    message = '';
  } else if (kind === 'elicitation') {
    title = 'Copilot requests input';
    message = requiredText(data.message, 'elicitation message');
    if (data.mode === 'url') {
      bubble = {
        type: 'resources',
        parameters: {
          resources: [
            {
              kind: 'network',
              name: requiredText(data.url, 'elicitation URL'),
              access:
                'Complete authentication in your browser; Sloppy does not open URLs automatically.',
            },
          ],
        },
      };
      spec = response(
        'single_choice',
        [
          choice('accept', 'I completed authentication', { action: 'accept' }),
          choice('decline', 'Decline', { action: 'decline' }),
          choice('cancel', 'Cancel', { action: 'cancel' }),
        ],
        false,
      );
    } else {
      bubble = {
        type: 'questionnaire',
        parameters: {
          questions: schemaQuestions(data.requestedSchema) ?? [
            {
              id: 'content',
              title: 'Structured response',
              description:
                'This schema needs a JSON value. Enter the requested content, not the entire event.',
              required: true,
              response: response('json'),
            },
          ],
        },
      };
      spec = response('json', [
        choice('decline', 'Decline', { action: 'decline' }),
        choice('cancel', 'Cancel', { action: 'cancel' }),
      ]);
    }
  } else throw new Error(`Unsupported native request type: ${kind}`);
  return {
    kind: kind === 'permission' ? 'approval' : 'question',
    title,
    message,
    details: event,
    origin: { application: 'sloppy', plugin: 'copilot', instance: 'sdk', session_id: sessionId },
    requires_response: true,
    response: spec,
    bubble,
  };
}

export function nativeResponse(
  event: NativeEvent,
  content: JsonObject,
  answer: JsonObject,
): unknown {
  const selected = Array.isArray(answer.selected_choice_ids) ? answer.selected_choice_ids : [];
  let value = answer.value;
  if (selected.length) {
    const spec = object(content.response);
    const choices = Array.isArray(spec?.choices) ? spec.choices : [];
    const selectedChoice = choices.find((item) => object(item)?.id === selected[0]);
    if (!selectedChoice) throw new Error('Answer selected an unknown choice');
    value = object(selectedChoice)?.value;
  }
  const kind = event.type.split('.')[0];
  if (kind === 'user_input') {
    const input = object(value)?.answer;
    if (typeof input !== 'string') throw new Error('Native input answer must be text');
    return {
      answer: input,
      wasFreeform: !Array.isArray(event.data.choices) || !event.data.choices.includes(input),
    };
  }
  if (kind === 'elicitation' && !selected.length)
    return {
      action: 'accept',
      content: schemaQuestions(event.data.requestedSchema) ? value : object(value)?.content,
    };
  return value;
}

export function notificationUpdate(payload: JsonObject): JsonObject | undefined {
  if (
    ['permission_prompt', 'elicitation_dialog', 'agent_completed', 'agent_idle'].includes(
      text(payload.notification_type),
    )
  )
    return undefined;
  return {
    kind: 'information',
    title: text(payload.title, 'Copilot notification'),
    message: text(payload.message, 'Native agent update'),
    details: payload,
    requires_response: false,
  };
}
