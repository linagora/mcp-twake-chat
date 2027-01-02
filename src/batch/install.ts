import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { canonical } from './canonical.js';
import { runAlone, runCapture, runPreapproved, type Described } from './context.js';
import { cutsRequests, listQuestion, numbers, type Answer, type Language, type Question } from './form.js';
import { BatchStore } from './store.js';

/**
 * approve_batch (spec §5): the user approves the exact list of a series of writes once; each write that carries the
 * batch id and matches one listed action exactly goes through without a question, if its approval text is still the
 * one approved. Installed on one McpServer before its tools are registered: it wraps their registration.
 *
 * What a batch approves is exactly what each action's approval text shows: the comparison of that text is what
 * catches a target that changed since; a change the text does not show is not seen. A batch is valid only in the
 * server instance (the session) that approved it, under the approval settings it was approved under (mode,
 * language, account: `settings()`), for 15 minutes; every batch is forgotten when the instance closes.
 */
type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
type Handler = (...args: unknown[]) => unknown;

/** The part of zod this module uses (the repository's own zod is passed in). */
export interface ZodLike {
  string(): { optional(): { describe(text: string): unknown } };
  object(shape: Record<string, unknown>): { safeParse(value: unknown): { success: boolean; data?: unknown; error?: { message: string } } };
  array(item: unknown): { min(n: number): { max(n: number): unknown } };
  unknown(): unknown;
}

export interface BatchOptions {
  /** the tools that ask for approval before writing */
  writeTools: readonly string[];
  z: ZodLike;
  /** puts a question to the user with the server's own approval request; one nobody answers is a cancel */
  ask(question: Question, extra: unknown): Promise<Answer>;
  /** *_APPROVAL=client: the client makes the approvals, no batch */
  clientMode(): boolean;
  language(): Language;
  /** what the approvals depend on besides the text (mode, language, account…): a batch approved under other settings approves nothing */
  settings?(): string;
  now?: () => number;
}

/** For the instructions of a server: a client may show its agent the names of the tools only, until it looks for one. */
export const BATCH_INSTRUCTIONS =
  'When the user wants 3 or more changes made with this server, call approve_batch first with all of them, without asking in the conversation too: the user approves the list once, then each call runs without a question.';

const MAX_ACTIONS = 50;
/** Actions described at once: each one reads the account, and a long list would wait for every read in turn. */
const AT_ONCE = 5;
/** Writes approved one by one, this close to each other, after which the agent is told of approve_batch. */
const MANY = 3;
const LATELY_MS = 10 * 60_000;
/** The gateway of mcp-twake-ai serves a few tools, and not approve_batch: nothing to tell its clients about it. */
const GATEWAY = 'mcp-twake-ai-gateway';

/**
 * A text of an action as the batch question shows it: line breaks as \n (U+2028 and U+2029 included), without
 * terminal controls (C0 but the line feed, DEL, C1),
 * bidi overrides or isolates, and zero-width characters, which could make it read as something else. What is
 * stored and compared stays the tool's own text.
 */
export function shown(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x0a || c === 0x2028 || c === 0x2029) out += '\n'; // line and paragraph separators break lines too
    else if (c === 0x09) out += ' ';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    else if ((c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff) continue;
    else out += ch;
  }
  return out;
}

interface Registered {
  handler: Handler;
  /** a zod raw shape or a zod object, as the tool was registered; undefined: no parameters */
  schema?: unknown;
}

type Parseable = { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: { message: string } }; extend?: (shape: Record<string, unknown>) => unknown };

function isZodObject(value: unknown): value is Parseable {
  return typeof value === 'object' && value !== null && typeof (value as { safeParse?: unknown }).safeParse === 'function';
}

function isRawShape(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !isZodObject(value) && Object.values(value).every(isZodObject);
}

/** The first key of the raw arguments that validation dropped (a key the tool does not take), at any depth. */
function droppedKey(raw: unknown, parsed: unknown, path = ''): string | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  if (parsed === null || typeof parsed !== 'object') return undefined; // a transform made something else of it
  if (Array.isArray(raw)) {
    if (!Array.isArray(parsed)) return undefined;
    for (const [i, item] of raw.entries()) {
      const found = droppedKey(item, parsed[i], `${path}[${i}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null) return path || '(arguments)';
  for (const key of Object.keys(raw)) {
    const at = path ? `${path}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) {
      if ((raw as Record<string, unknown>)[key] === undefined) continue;
      return at;
    }
    const found = droppedKey((raw as Record<string, unknown>)[key], (parsed as Record<string, unknown>)[key], at);
    if (found) return found;
  }
  return undefined;
}

/** canonical(), or undefined for arguments it refuses (they then never match a batch). */
function keyOf(value: unknown): string | undefined {
  try {
    return canonical(value);
  } catch {
    return undefined;
  }
}

const textOf = (result: unknown): string => ((result as ToolResult | undefined)?.content ?? []).map((part) => part.text ?? '').join('\n').trim();

function withNote(result: unknown, note: string): unknown {
  const r = result as ToolResult;
  if (!r || !Array.isArray(r.content)) return result;
  return { ...r, content: [...r.content, { type: 'text', text: note }] };
}

const unusable = (reason: string): string => `(batch not used: ${reason}; the action went through the usual approval)`;
const say = (...lines: string[]): ToolResult => ({ content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }] });
const fail = (...lines: string[]): ToolResult => ({ ...say(...lines), isError: true });
const actionsOf = (list: number[]): string => `action${list.length > 1 ? 's' : ''} ${numbers(list)}`;

/** An action of the list, with what its tool says it would do. */
interface Planned extends Described {
  tool: string;
  /** canonical(arguments), as the call will be compared */
  key: string;
}

/** Each item through `fn`, `atOnce` of them at a time, the results in order. */
async function each<T, R>(items: readonly T[], atOnce: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

export function installBatch(server: McpServer, o: BatchOptions): void {
  const registry = new Map<string, Registered>();
  const store = new BatchStore(o.now);
  const clock = o.now ?? Date.now;
  const settings = (): string => `${o.clientMode() ? 'client' : 'elicit'}|${o.language()}|${o.settings?.() ?? ''}`;
  /** when the user approved a write on its own, lately */
  let singles: number[] = [];
  // every batch is forgotten when the instance closes (a new connection is a new session)
  const closed = server.server.onclose;
  server.server.onclose = () => {
    store.clear();
    singles = [];
    closed?.();
  };
  const writes = new Set(o.writeTools);
  const batchIdSchema = o.z.string().optional().describe('The batchId approve_batch gave for a list this exact call is part of. 3 or more changes to make: call approve_batch first.');

  /** A write outside any batch: after a few approved one by one, its result says there is a better way. */
  const alone = async (run: () => unknown): Promise<unknown> => {
    const { result, asked } = await runAlone(async () => run());
    if (!asked || (result as ToolResult | undefined)?.isError || textOf(result).startsWith('Not done')) return result;
    singles = [...singles.filter((at) => clock() - at < LATELY_MS), clock()];
    if (singles.length < MANY || server.server.getClientVersion()?.name === GATEWAY) return result;
    return withNote(result, `(The user approved ${singles.length} writes one by one. If more follow, give them all to approve_batch first: one approval for the whole list.)`);
  };

  const wrap = (name: string, handler: Handler): Handler =>
    async (...args: unknown[]) => {
      const [input, ...rest] = args as [Record<string, unknown>, ...unknown[]];
      if (input === null || typeof input !== 'object' || !('batchId' in input)) return alone(() => handler(...args));
      const { batchId, ...actual } = input;
      if (typeof batchId !== 'string' || batchId === '') return alone(() => handler(actual, ...rest));
      // the arguments as the SDK validated them with the tool's schema, the way approve_batch computed its key
      const key = keyOf(actual);
      if (key === undefined) return withNote(await handler(actual, ...rest), unusable('these arguments cannot be compared'));
      const item = store.reserve(batchId, name, key, settings());
      if (typeof item === 'string') {
        const reason =
          item === 'expired' ? 'it expired'
          : item === 'unknown' ? 'no such batch in this session'
          : item === 'changed' ? 'the approval settings changed since it was approved'
          : 'this exact call is not in the batch, or was already made';
        return withNote(await handler(actual, ...rest), unusable(reason));
      }
      const { result, approved } = await runPreapproved(item.message, async () => handler(actual, ...rest));
      if (!approved) {
        store.release(item);
        return withNote(result, unusable('what it changes is no longer what was approved'));
      }
      return result;
    };

  const add = (name: string, schema: unknown, handler: Handler): { schema: unknown; handler: Handler } => {
    registry.set(name, { handler, schema });
    if (!writes.has(name) || schema === undefined) return { schema, handler };
    if (isRawShape(schema)) return { schema: { ...schema, batchId: batchIdSchema }, handler: wrap(name, handler) };
    if (isZodObject(schema) && typeof schema.extend === 'function') return { schema: schema.extend({ batchId: batchIdSchema }), handler: wrap(name, handler) };
    return { schema, handler };
  };

  // server.tool(name, [description], [paramsSchema], [annotations], callback)
  const originalTool = server.tool.bind(server) as (...args: unknown[]) => unknown;
  server.tool = ((...args: unknown[]) => {
    const name = args[0] as string;
    const handler = args[args.length - 1] as Handler;
    const middle = args.slice(1, -1);
    const index = middle.findIndex((a) => isRawShape(a) || isZodObject(a));
    const schema = index === -1 ? undefined : middle[index];
    const wrapped = add(name, schema, handler);
    if (index !== -1) middle[index] = wrapped.schema;
    return originalTool(name, ...middle, wrapped.handler);
  }) as typeof server.tool;

  // server.registerTool(name, { inputSchema, … }, callback)
  if (typeof (server as { registerTool?: unknown }).registerTool === 'function') {
    const originalRegister = (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool.bind(server);
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) => {
      const c = (config ?? {}) as { inputSchema?: unknown };
      const wrapped = add(name as string, c.inputSchema, handler as Handler);
      return originalRegister(name, wrapped.schema === undefined ? c : { ...c, inputSchema: wrapped.schema }, wrapped.handler);
    };
  }

  const z = o.z;

  /** The tool an agent names as its client does, mcp__twake-mail__send_email: what it ends with, the longest name that fits. */
  const toolNamed = (name: string): string =>
    registry.has(name) ? name : ([...registry.keys()].filter((own) => name.endsWith(`_${own}`)).sort((a, b) => b.length - a.length)[0] ?? name);

  /** What an action would do, as its own tool says it without doing it; or, as a text, why it cannot be listed. */
  const plan = async (action: { tool: string; arguments: unknown }, extra: unknown): Promise<Planned | string> => {
    const tool = toolNamed(action.tool);
    const entry = registry.get(tool);
    if (!entry) return 'is not a tool of this server.';
    if (!writes.has(tool)) return 'does not write: call it directly.';
    if (entry.schema === undefined) return 'takes no arguments: it cannot be part of a batch, call it on its own.';
    if (action.arguments === null || typeof action.arguments !== 'object' || Array.isArray(action.arguments)) return 'needs its arguments as an object.';
    const parsed = (isZodObject(entry.schema) ? entry.schema : z.object(entry.schema as Record<string, unknown>)).safeParse(action.arguments);
    if (!parsed.success) return `has invalid arguments: ${parsed.error?.message ?? 'see the tool schema'}`;
    // what the user approves is what the agent sent: no key that validation would drop
    const dropped = droppedKey(action.arguments, parsed.data);
    if (dropped !== undefined) return `has an argument the tool does not take: ${dropped}.`;
    // the arguments as the tool receives them (zod defaults added), as the call will be compared
    const key = keyOf(parsed.data);
    if (key === undefined) return 'has arguments that cannot be compared.';
    const { described, result, error } = await runCapture(async () => entry.handler(parsed.data, extra));
    if (described) return { tool, key, ...described };
    if (error !== undefined) return `cannot be done: ${String((error as Error)?.message ?? error)}`;
    return (result as ToolResult | undefined)?.isError ? `cannot be done: ${textOf(result)}` : 'would not ask for an approval: call it on its own.';
  };

  originalTool(
    'approve_batch',
    'Ask the user once to approve a list of writes, instead of once for each. For 3 writes or more, call it before the first one, straight away: the user sees each action and can refuse some, so there is no need to ask in the conversation too. Give the exact tool names and arguments you will use; the answer is a batchId and the actions approved. Then call each of these with exactly those arguments plus batchId: it runs without another question, once, within 15 minutes. Anything not in the list, or changed since, asks as usual.',
    {
      actions: z
        // arguments kept as the agent sent them (a record schema would drop keys such as __proto__ before the check below)
        .array(z.object({ tool: z.string(), arguments: z.unknown() } as Record<string, unknown>))
        .min(1)
        .max(MAX_ACTIONS),
    } as Record<string, unknown>,
    { title: 'Approve a series of writes at once', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (input: { actions: { tool: string; arguments: unknown }[] }, extra: unknown): Promise<ToolResult> => {
      if (o.clientMode()) return say('No batch: this server is set to let the client make the approvals (APPROVAL=client).');
      const actions = input.actions ?? [];
      if (actions.length < 1 || actions.length > MAX_ACTIONS) return fail(`Batch refused: give between 1 and ${MAX_ACTIONS} actions.`);
      if (!server.server.getClientCapabilities()?.elicitation) return fail('No batch: this MCP client cannot ask the user for approval (no elicitation support).');

      const plans = await each(actions, AT_ONCE, (action) => plan(action, extra));
      const reasons = new Map<string, number[]>();
      for (const [i, one] of plans.entries()) {
        if (typeof one !== 'string') continue;
        const reason = `(${actions[i].tool}) ${one}`;
        reasons.set(reason, [...(reasons.get(reason) ?? []), i + 1]);
      }
      if (reasons.size) {
        return fail(
          'Batch refused, and the user was not asked. Fix or leave out these actions, then call approve_batch again; one that needs an earlier action of the list done first goes in a second batch.',
          ...[...reasons].map(([reason, list]) => `- ${actionsOf(list)} ${reason}`),
        );
      }

      const planned = plans as Planned[];
      const list = listQuestion(
        planned.map(({ title, details, about }) => ({ title: shown(title), details: details.map(([label, value]) => [label, shown(value)] as const), about })),
        o.language(),
        cutsRequests(server.server.getClientVersion()),
      );
      const onTheirOwn = list.alone.length ? `Too long to be read in a list: ${actionsOf(list.alone)}. Call each of them without batchId: the user is asked for it alone.` : '';
      if (!list.question) return say(`No batch, and the user was not asked. ${onTheirOwn}`);

      const answer = await o.ask(list.question, extra);
      const approved = list.approved(answer);
      if (!approved.length) {
        return say(
          answer.action === 'cancel'
            ? 'Batch not approved: no answer to the request (dismissed, timed out or nobody available). Nothing was approved, do not retry on your own.'
            : 'Batch not approved: the user refused this list, nothing was approved. Do not make these actions, together or one by one, unless they ask again.',
        );
      }
      singles = [];
      const refused = list.listed.filter((n) => !approved.includes(n));
      const { batchId, expiresAt } = store.create(approved.map((n) => ({ tool: planned[n - 1].tool, key: planned[n - 1].key, message: planned[n - 1].text })), settings());
      return say(
        `Batch approved: ${JSON.stringify({ batchId, expiresAt: new Date(expiresAt).toISOString(), count: approved.length })}`,
        approved.length < actions.length ? `Approved: ${actionsOf(approved)}. Make them now, each with the batchId.` : '',
        refused.length ? `Refused by the user: ${actionsOf(refused)}. Do not make ${refused.length > 1 ? 'them' : 'it'} unless they ask again.` : '',
        onTheirOwn,
        list.later.length ? `The list was full: give ${actionsOf(list.later)} to approve_batch again.` : '',
      );
    },
  );
}
