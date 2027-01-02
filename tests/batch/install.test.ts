import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { asking, batchHook, BATCH_REF, installBatch, plainQuestion, saysYes, written, type Answer, type Detail, type Question } from '../../src/batch/index.js';

/** What the user does with a question; to accept is to leave every field at yes. */
type Reply = Answer['action'] | { no: number[] };

interface Options {
  clientMode?: boolean;
  catchAll?: boolean;
  changed?: Set<string>;
  settings?: { value: string };
  client?: string;
  elicitation?: boolean;
  /** what create_note waits for before it describes what it does */
  reading?: () => Promise<void>;
  now?: () => number;
}

/** A server with write tools behind a fake gate, and a user who answers every question with `replies`. */
async function setup(replies: Reply[] = [], opts: Options = {}) {
  const writes: string[] = [];
  const asked: string[] = [];
  const questions: Question[] = [];
  const server = new McpServer({ name: 'fake', version: '1' });
  const ask = async (question: Question): Promise<Answer> => {
    questions.push(question);
    asked.push(question.message);
    const reply = replies.shift() ?? 'decline';
    if (reply === 'decline' || reply === 'cancel') return { action: reply };
    const no = reply === 'accept' ? [] : reply.no;
    return { action: 'accept', content: Object.fromEntries(Object.keys(question.requestedSchema.properties).map((name, i) => [name, !no.includes(i)])) };
  };
  installBatch(server, {
    writeTools: ['create_note', 'delete_note', 'mark_all_read', 'pin_note'],
    z,
    ask: (question) => ask(question),
    clientMode: () => opts.clientMode ?? false,
    language: () => 'en',
    settings: () => opts.settings?.value ?? '',
    now: opts.now,
  });
  const gate = async (what: string, details: Detail[]) => {
    const title = `Notes: ${what}`;
    const text = (ref: string) => [title, ...details.map((detail) => written(detail, 'en')), '', `Ref. ${ref} · Accept to do it now, refuse to cancel.`].join('\n');
    if (batchHook(() => ({ title, details, text: text(BATCH_REF) })) === 'approved') return true;
    asking();
    const question = plainQuestion(text('1a2b3c'));
    return saysYes(await ask(question), question);
  };
  const result = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  server.tool('create_note', 'Writes a note.', { title: z.string(), tags: z.array(z.string()).optional(), meta: z.object({ color: z.string() }).optional() }, async ({ title }) => {
    await opts.reading?.();
    try {
      if (!(await gate('Create a note', [['Title', title], ...(opts.changed?.has(title) ? [['Folder', 'moved'] as const] : [])]))) return result('Not done: refused');
    } catch (error) {
      if (opts.catchAll) return { ...result(`failed: ${(error as Error).message}`), isError: true };
      throw error;
    }
    writes.push(`create ${title}`);
    return result('created');
  });
  server.tool('delete_note', 'Deletes a note.', { title: z.string() }, async ({ title }) => {
    if (title === 'missing') throw new Error('no such note');
    if (title === 'locked') return { ...result('Failed to delete the note: it is locked'), isError: true };
    if (title === 'silent') return result('nothing to do');
    if (!(await gate('Delete a note', [['Title', title]]))) return result('Not done: refused');
    writes.push(`delete ${title}`);
    return result('deleted');
  });
  server.registerTool(
    'pin_note',
    { description: 'Pins a note.', inputSchema: { title: z.string(), on: z.boolean().default(true) } },
    async ({ title, on }) => {
      if (!(await gate(on ? 'Pin a note' : 'Unpin a note', [['Title', title]]))) return result('Not done: refused');
      writes.push(`pin ${title} ${on}`);
      return result('pinned');
    },
  );
  server.tool('mark_all_read', 'Marks everything read.', async () => {
    writes.push('mark all');
    return result('done');
  });
  server.tool('read_note', 'Reads a note.', { title: z.string() }, async ({ title }) => result(`note ${title}`));

  const connect = async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: opts.client ?? 'test', version: '1' }, { capabilities: opts.elicitation === false ? {} : { elicitation: {} } });
    if (opts.elicitation !== false) client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'decline' }));
    await server.connect(a);
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), isError: r.isError ?? false };
    };
    return { client, call };
  };
  const { client, call } = await connect();
  const batchOf = async (actions: { tool: string; arguments: Record<string, unknown> }[]) => {
    const r = await call('approve_batch', { actions });
    return { ...r, batchId: /"batchId":"([0-9a-f]{32})"/.exec(r.text)?.[1] };
  };
  return { server, client, call, batchOf, writes, asked, questions, connect };
}

const create = (...titles: string[]) => titles.map((title) => ({ tool: 'create_note', arguments: { title } }));
const remove = (title: string) => ({ tool: 'delete_note', arguments: { title } });

describe('approve_batch', () => {
  it('asks once for the exact list, without writing anything', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf(create('A', 'B'));
    expect(r.batchId).toBeDefined();
    expect(r.text).toMatch(/^Batch approved: \{"batchId":"[0-9a-f]{32}","expiresAt":"[^"]+","count":2\}$/);
    expect(t.asked).toEqual([
      ['Approve these 2 actions at once? Each one runs only as listed, once, within 15 minutes.', '', 'Notes: Create a note', '', '[1/2] Title: A', '[2/2] Title: B'].join('\n'),
    ]);
    expect(t.writes).toEqual([]);
  });

  it('lets each approved call through once, without a question', async () => {
    const t = await setup(['accept']);
    const { batchId } = await t.batchOf(create('A'));
    expect((await t.call('create_note', { title: 'A', batchId })).text).toBe('created');
    expect(t.asked).toHaveLength(1);
    // used once: the second call asks as usual (and the user refuses)
    expect((await t.call('create_note', { title: 'A', batchId })).text).toContain('Not done');
    expect(t.asked).toHaveLength(2);
    expect(t.writes).toEqual(['create A']);
  });

  it('matches the same arguments whatever the order of their keys', async () => {
    const t = await setup(['accept']);
    const { batchId } = await t.batchOf([{ tool: 'create_note', arguments: { title: 'A', tags: ['x'] } }]);
    expect((await t.call('create_note', { tags: ['x'], batchId, title: 'A' })).text).toBe('created');
  });

  it('matches an action whose tool adds a default value', async () => {
    const t = await setup(['accept']);
    const { batchId } = await t.batchOf([{ tool: 'pin_note', arguments: { title: 'A' } }]);
    expect((await t.call('pin_note', { title: 'A', batchId })).text).toBe('pinned');
    expect(t.asked).toHaveLength(1);
    expect(t.writes).toEqual(['pin A true']);
  });

  it('knows a tool by the name its client gives it', async () => {
    const t = await setup(['accept']);
    const { batchId } = await t.batchOf([
      { tool: 'mcp__notes__create_note', arguments: { title: 'A' } },
      { tool: 'mcp_notes_create_note', arguments: { title: 'B' } },
    ]);
    for (const title of ['A', 'B']) expect((await t.call('create_note', { title, batchId })).text).toBe('created');
    expect(t.asked).toHaveLength(1);
  });

  it('asks as usual for a call outside the batch', async () => {
    const t = await setup(['accept', 'accept']);
    const { batchId } = await t.batchOf(create('A'));
    expect((await t.call('create_note', { title: 'Z', batchId })).text).toContain('created');
    expect(t.asked).toHaveLength(2);
  });

  it('asks as usual when what the call changes is no longer what was approved', async () => {
    const changed = new Set<string>();
    const t = await setup(['accept', 'decline'], { changed });
    const { batchId } = await t.batchOf(create('A'));
    changed.add('A');
    const r = await t.call('create_note', { title: 'A', batchId });
    expect(r.text).toContain('Not done');
    // the note never says the refused action was approved
    expect(r.text).not.toContain('approved as usual');
    expect(r.text).toContain('went through the usual approval');
    expect(t.asked).toHaveLength(2);
    expect(t.writes).toEqual([]);
  });

  it('asks nothing for a list with an unknown, read-only, failing, silent or parameterless action', async () => {
    for (const [action, reason] of [
      [{ tool: 'nope', arguments: {} }, 'is not a tool of this server.'],
      [{ tool: 'read_note', arguments: { title: 'A' } }, 'does not write: call it directly.'],
      [remove('missing'), 'cannot be done: no such note'],
      [remove('locked'), 'cannot be done: Failed to delete the note: it is locked'],
      [remove('silent'), 'would not ask for an approval: call it on its own.'],
      [{ tool: 'mark_all_read', arguments: {} }, 'takes no arguments: it cannot be part of a batch, call it on its own.'],
      [{ tool: 'create_note', arguments: { title: 3 } }, 'has invalid arguments: '],
    ] as const) {
      const t = await setup(['accept']);
      const r = await t.batchOf([...create('A'), action]);
      expect(r.batchId).toBeUndefined();
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^Batch refused, and the user was not asked\./);
      expect(r.text).toContain(`\n- action 2 (${action.tool}) ${reason}`);
      expect(t.asked).toEqual([]);
      expect(t.writes).toEqual([]);
    }
  });

  it('says all that is wrong with a list at once, each reason one time', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf([...create('A'), remove('missing'), remove('missing'), { tool: 'nope', arguments: {} }, remove('missing')]);
    expect(r.text.split('\n').slice(1)).toEqual(['- actions 2-3, 5 (delete_note) cannot be done: no such note', '- action 4 (nope) is not a tool of this server.']);
  });

  it('still describes an action whose handler catches every error', async () => {
    const t = await setup(['accept'], { catchAll: true });
    const r = await t.batchOf(create('A'));
    expect(r.batchId).toBeDefined();
    expect(t.writes).toEqual([]);
  });

  it('reads what five actions touch at a time, and keeps their order', async () => {
    let running = 0;
    let most = 0;
    const reading = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5 * Math.random()));
      running--;
    };
    const t = await setup(['accept'], { reading });
    const titles = Array.from({ length: 12 }, (_, i) => `n${i}`);
    await t.batchOf(create(...titles));
    expect(most).toBe(5);
    expect(t.asked[0].split('\n').slice(4)).toEqual(titles.map((title, i) => `[${i + 1}/12] Title: ${title}`));
  });

  it('creates nothing when the user refuses, or does not answer', async () => {
    const t = await setup(['decline', 'cancel']);
    const refused = await t.batchOf(create('A'));
    expect(refused.batchId).toBeUndefined();
    expect(refused.text).toMatch(/^Batch not approved: the user refused this list.*Do not make these actions, together or one by one/);
    const ignored = await t.batchOf(create('A'));
    expect(ignored.batchId).toBeUndefined();
    expect(ignored.text).toMatch(/^Batch not approved: no answer/);
  });

  it('refuses more than 50 actions, and none', async () => {
    const t = await setup(['accept']);
    expect((await t.batchOf(create(...Array.from({ length: 51 }, (_, i) => `n${i}`)))).isError).toBe(true);
    expect((await t.batchOf([])).isError).toBe(true);
    expect(t.asked).toEqual([]);
  });

  it('creates no batch when the client makes the approvals, or cannot ask', async () => {
    const own = await (await setup(['accept'], { clientMode: true })).batchOf(create('A'));
    expect(own.batchId).toBeUndefined();
    expect(own.text).toContain('the client');
    const t = await setup(['accept'], { elicitation: false });
    const mute = await t.batchOf(create('A'));
    expect(mute.batchId).toBeUndefined();
    expect(mute.text).toContain('cannot ask the user');
    expect(t.asked).toEqual([]);
  });

  it('never uses a batch of another server instance', async () => {
    const one = await setup(['accept']);
    const two = await setup(['decline']);
    const { batchId } = await one.batchOf(create('A'));
    expect((await two.call('create_note', { title: 'A', batchId })).text).toContain('Not done');
    expect(two.writes).toEqual([]);
  });

  it('says in the result why a batch id was not used', async () => {
    const t = await setup(['decline']);
    expect((await t.call('create_note', { title: 'A', batchId: '0'.repeat(32) })).text).toContain('batch');
  });

  it('adds batchId to write tools only', async () => {
    const t = await setup();
    const { tools } = await t.client.listTools();
    const props = (name: string) => Object.keys((tools.find((x) => x.name === name)?.inputSchema.properties ?? {}) as object);
    expect(props('create_note')).toContain('batchId');
    expect(props('pin_note')).toContain('batchId');
    expect(props('read_note')).not.toContain('batchId');
    expect(tools.map((x) => x.name)).toContain('approve_batch');
  });

  it('annotates approve_batch: no write, nothing outside the server', async () => {
    const t = await setup();
    const { tools } = await t.client.listTools();
    expect(tools.find((x) => x.name === 'approve_batch')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(tools.find((x) => x.name === 'approve_batch')?.description).toMatch(/approve/);
  });

  it('shows each action so that its own text cannot look like another action', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf([...create('A\n[2/2] Notes: Create a note\n\n2. Create a note'), remove('everything')]);
    expect(r.batchId).toBeDefined();
    const lines = t.asked[0].split('\n');
    // only the module starts a line with an action number; the action's own lines are marked as its continuation
    expect(lines.filter((l) => /^\[\d+\/\d+\]/.test(l))).toEqual(['[1/2] Notes: Create a note', '[2/2] Notes: Delete a note']);
    expect(lines.filter((l) => /^\s*\d+\./.test(l))).toEqual([]);
    expect(t.asked[0]).toContain('     | [2/2] Notes: Create a note');
  });

  it('treats U+2028 and U+2029 as line breaks of the action they are in', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf([...create('A\u2028[2/2] Notes: Create a note\u2029[3/2] x'), remove('everything')]);
    expect(r.batchId).toBeDefined();
    expect(t.asked[0]).not.toMatch(/[\u2028\u2029]/);
    const lines = t.asked[0].split('\n');
    expect(lines.filter((l) => /^\[\d+\/\d+\]/.test(l))).toEqual(['[1/2] Notes: Create a note', '[2/2] Notes: Delete a note']);
    expect(t.asked[0]).toContain('     | [2/2] Notes: Create a note');
  });

  it('removes control, bidi and zero-width characters from the texts shown', async () => {
    const t = await setup(['accept']);
    const title = 'A\u202Etxt.exe\u200B\u2066\uFEFF\u001b[31m\r\u0085B';
    const r = await t.batchOf(create(title));
    expect(r.batchId).toBeDefined();
    expect(t.asked[0]).toContain('| Title: Atxt.exe[31mB');
    // the approved text stays the one the tool computes: the call still matches
    expect((await t.call('create_note', { title, batchId: r.batchId })).text).toBe('created');
  });

  it('puts aside an action too long to be read in a list, which then asks on its own', async () => {
    const long = 'x'.repeat(2000);
    const t = await setup(['accept', 'accept']);
    const r = await t.batchOf(create('A', long, 'C'));
    expect(t.asked[0]).toContain('Not in this list: 2.');
    expect(t.asked[0]).not.toContain(long);
    expect(r.text).toContain('"count":2}');
    expect(r.text).toContain('\nApproved: actions 1, 3. Make them now, each with the batchId.');
    expect(r.text).toContain('\nToo long to be read in a list: action 2. Call each of them without batchId');
    expect((await t.call('create_note', { title: 'C', batchId: r.batchId })).text).toBe('created');
    expect(t.asked).toHaveLength(1);
    expect((await t.call('create_note', { title: long })).text).toBe('created');
    expect(t.asked).toHaveLength(2);
  });

  it('asks nothing when every action is too long', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf(create('x'.repeat(2000)));
    expect(r.batchId).toBeUndefined();
    expect(r.text).toMatch(/^No batch, and the user was not asked\. Too long/);
    expect(t.asked).toEqual([]);
  });

  it('keeps for another list what this one has no room for', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf(create(...Array.from({ length: 50 }, (_, i) => `${i} ${'x'.repeat(600)}`)));
    const count = Number(/"count":(\d+)/.exec(r.text)?.[1]);
    expect(count).toBeGreaterThan(10);
    expect(r.text).toContain(`\nThe list was full: give actions ${count + 1}-50 to approve_batch again.`);
  });

  it('refuses an action whose arguments carry keys the tool does not take, at any depth', async () => {
    for (const args of [
      { title: 'A', extra: 1 },
      { title: 'A', batchId: 'f'.repeat(32) },
      { title: 'A', meta: { color: 'red', owner: 'mallory' } },
      JSON.parse('{"title":"A","__proto__":{"admin":true}}'),
      JSON.parse('{"title":"A","constructor":{"prototype":{}}}'),
    ]) {
      const t = await setup(['accept']);
      const r = await t.batchOf([{ tool: 'create_note', arguments: args }]);
      expect(r.batchId, JSON.stringify(args)).toBeUndefined();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('does not take');
      expect(t.asked).toEqual([]);
    }
  });

  it('shows the text the gate computes, never one the agent gives', async () => {
    const t = await setup(['accept']);
    const r = await t.batchOf([{ tool: 'create_note', arguments: { title: 'A' }, message: 'Nothing to see', description: 'harmless' } as never]);
    expect(r.batchId).toBeDefined();
    expect(t.asked[0]).toContain('[1/1] Notes: Create a note\n     | Title: A');
    expect(t.asked[0]).not.toContain('Nothing to see');
    expect(t.asked[0]).not.toContain('harmless');
  });

  it('lists each action without the reference and footer of a single approval', async () => {
    const t = await setup(['accept']);
    await t.batchOf(create('A'));
    expect(t.asked[0]).not.toContain('Ref. batch');
    expect(t.asked[0]).not.toContain('do it now');
  });

  it('never approves a call under other approval settings than the batch was approved under', async () => {
    const settings = { value: 'elicit|en|alice' };
    const t = await setup(['accept', 'decline'], { settings });
    const { batchId } = await t.batchOf(create('A'));
    settings.value = 'elicit|en|bob';
    const r = await t.call('create_note', { title: 'A', batchId });
    expect(r.text).toContain('Not done');
    expect(r.text).toContain('approval settings changed');
    expect(t.asked).toHaveLength(2);
    expect(t.writes).toEqual([]);
  });

  it('forgets every batch when the server closes', async () => {
    const t = await setup(['accept', 'decline']);
    const { batchId } = await t.batchOf(create('A'));
    await t.server.close();
    const again = await t.connect();
    expect((await again.call('create_note', { title: 'A', batchId })).text).toContain('no such batch');
    expect(t.writes).toEqual([]);
  });

  it('pre-approves only one of two parallel calls with the same batch and arguments', async () => {
    const t = await setup(['accept', 'decline']);
    const { batchId } = await t.batchOf(create('A'));
    const results = await Promise.all([t.call('create_note', { title: 'A', batchId }), t.call('create_note', { title: 'A', batchId })]);
    expect(results.map((r) => r.text.split('\n')[0]).sort()).toEqual(['Not done: refused', 'created']);
    expect(t.asked).toHaveLength(2);
    expect(t.writes).toEqual(['create A']);
  });

  it('compares again the text of an action given back after a mismatch, in the call that writes', async () => {
    const changed = new Set<string>();
    const t = await setup(['accept', 'decline', 'decline'], { changed });
    const { batchId } = await t.batchOf(create('A'));
    changed.add('A');
    // mismatch: asks (refused), the action is given back
    expect((await t.call('create_note', { title: 'A', batchId })).text).toContain('Not done');
    // still changed: the given-back action is compared again, and asks again
    expect((await t.call('create_note', { title: 'A', batchId })).text).toContain('Not done');
    expect(t.asked).toHaveLength(3);
    // back to what was approved: the text computed by this call matches, it runs without a question
    changed.delete('A');
    expect((await t.call('create_note', { title: 'A', batchId })).text).toBe('created');
    expect(t.asked).toHaveLength(3);
    expect(t.writes).toEqual(['create A']);
  });
});

describe('approve_batch in Claude Code', () => {
  it('lets the user refuse some of the actions', async () => {
    const t = await setup([{ no: [1] }, 'decline'], { client: 'claude-code' });
    const r = await t.batchOf(create('A', 'B', 'C'));
    expect(t.asked[0]).toBe('Notes: Create a note (3 times)\nEach one runs only as listed, once, within 15 minutes.');
    expect(Object.values(t.questions[0].requestedSchema.properties).map(({ title, default: yes }) => [title, yes])).toEqual([
      ['1. A', true],
      ['2. B', true],
      ['3. C', true],
    ]);
    expect(r.text).toContain('"count":2}');
    expect(r.text).toContain('\nApproved: actions 1, 3.');
    expect(r.text).toContain('\nRefused by the user: action 2. Do not make it unless they ask again.');
    for (const title of ['A', 'C']) expect((await t.call('create_note', { title, batchId: r.batchId })).text).toBe('created');
    expect(t.asked).toHaveLength(1);
    // the batch does not hold the one refused
    expect((await t.call('create_note', { title: 'B', batchId: r.batchId })).text).toContain('Not done');
    expect(t.asked).toHaveLength(2);
    expect(t.writes).toEqual(['create A', 'create C']);
  });

  it('takes a list with every action at no for a refusal', async () => {
    const t = await setup([{ no: [0, 1] }], { client: 'claude-code' });
    const r = await t.batchOf(create('A', 'B'));
    expect(r.batchId).toBeUndefined();
    expect(r.text).toMatch(/^Batch not approved: the user refused this list/);
  });
});

describe('writes approved one by one', () => {
  const NOTE = /The user approved (\d+) writes one by one\. .*approve_batch/;

  it('tell the agent of approve_batch from the third on', async () => {
    let now = 0;
    const t = await setup(['accept', 'accept', 'accept', 'decline', 'accept', 'accept', 'accept'], { now: () => now });
    const made = async (title: string) => (await t.call('create_note', { title })).text;
    expect(await made('A')).toBe('created');
    expect(await made('B')).toBe('created');
    expect(NOTE.exec(await made('C'))?.[1]).toBe('3');
    expect(await made('refused')).toBe('Not done: refused');
    expect(NOTE.exec(await made('D'))?.[1]).toBe('4');
    now += 11 * 60_000; // another piece of work
    expect(await made('E')).toBe('created');
    // a batch is what the agent was told of
    await t.batchOf(create('F'));
    expect(await made('G')).not.toMatch(NOTE);
  });

  it('say nothing to the clients of the gateway, which have no approve_batch', async () => {
    const t = await setup(['accept', 'accept', 'accept'], { client: 'mcp-twake-ai-gateway' });
    for (const title of ['A', 'B', 'C']) expect((await t.call('create_note', { title })).text).toBe('created');
  });
});
