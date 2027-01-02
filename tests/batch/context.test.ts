import { describe, expect, it } from 'vitest';
import { asking, BatchCapture, batchHook, batchMode, runAlone, runCapture, runPreapproved, type Described } from '../../src/batch/context.js';

const saying = (text: string): Described => ({ title: 'Notes: Create a note', details: [['Title', 'A']], text });

describe('batchHook', () => {
  it('asks outside a batch', () => {
    expect(batchHook(() => saying('text'))).toBe('ask');
  });

  it('notes what the call would do and stops the tool in a capture', async () => {
    const writes: string[] = [];
    const r = await runCapture(async () => {
      batchHook(() => saying('Create A'));
      writes.push('written');
    });
    expect(r).toEqual({ described: saying('Create A') });
    expect(writes).toEqual([]);
  });

  it('still notes it when the handler catches the stop', async () => {
    const r = await runCapture(async () => {
      try {
        batchHook(() => saying('Create A'));
      } catch (error) {
        expect(error).toBeInstanceOf(BatchCapture);
        return 'a tool result';
      }
      return 'written';
    });
    expect(r).toEqual({ described: saying('Create A') });
  });

  it('gives what a handler answered, or threw, before asking for anything', async () => {
    const error = new Error('not found');
    expect(await runCapture(async () => 'done')).toEqual({ result: 'done' });
    expect(await runCapture(async () => Promise.reject(error))).toEqual({ error });
    const broken = () => {
      throw error; // what the call touches could not be read
    };
    expect(await runCapture(async () => batchHook(broken))).toEqual({ error });
  });

  it('approves a pre-approved call whose text did not change', async () => {
    const r = await runPreapproved('Create A', async () => batchHook(() => saying('Create A')));
    expect(r).toEqual({ result: 'approved', approved: true });
  });

  it('asks when the text changed', async () => {
    const r = await runPreapproved('Create A', async () => batchHook(() => saying('Create A (moved)')));
    expect(r).toEqual({ result: 'ask', approved: false });
  });

  it('approves only the first request of a pre-approved call', async () => {
    const r = await runPreapproved('Create A', async () => [batchHook(() => saying('Create A')), batchHook(() => saying('Create A'))]);
    expect(r.result).toEqual(['approved', 'ask']);
  });

  it('never approves a later request when the first one asked', async () => {
    const r = await runPreapproved('Create A', async () => [batchHook(() => saying('Create A (moved)')), batchHook(() => saying('Create A'))]);
    expect(r).toEqual({ result: ['ask', 'ask'], approved: false });
  });

  it('tells a gate whether it runs in a batch, so that it computes its text only then', async () => {
    expect(batchMode()).toBeUndefined();
    expect((await runAlone(async () => batchMode())).result).toBeUndefined();
    expect((await runPreapproved('x', async () => batchMode())).result).toBe('preapproved');
    let mode: string | undefined;
    await runCapture(async () => {
      mode = batchMode();
    });
    expect(mode).toBe('capture');
  });
});

describe('runAlone', () => {
  it('says whether the user was asked for the call', async () => {
    expect(await runAlone(async () => batchHook(() => saying('Create A')))).toEqual({ result: 'ask', asked: false });
    const r = await runAlone(async () => {
      asking();
      return 'done';
    });
    expect(r).toEqual({ result: 'done', asked: true });
  });

  it('is told of nothing outside a call', () => {
    expect(() => asking()).not.toThrow();
  });
});
