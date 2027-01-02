import { AsyncLocalStorage } from 'node:async_hooks';
import type { Action } from './form.js';

/**
 * What the approval gate does inside a batch. In a capture (approve_batch describing a planned call) it notes what the
 * call would do and stops the tool before anything is written; for a call the user approved in a batch it lets the
 * first request through when its text is the one approved. Everywhere else it asks, as before.
 */
export const BATCH_REF = 'batch';

/** A write, as the gate describes it: what a list shows of it, and the whole text of its approval, compared again when the call is made. */
export interface Described extends Action {
  text: string;
}

export class BatchCapture extends Error {
  constructor() {
    super('approve_batch is describing this call: nothing is written');
    this.name = 'BatchCapture';
  }
}

type Context =
  | { mode: 'capture'; described?: Described }
  | { mode: 'preapproved'; expected: string; asked: boolean; used: boolean }
  /** a call outside any batch: whether the user was asked for it */
  | { mode: 'alone'; asked: boolean };

const store = new AsyncLocalStorage<Context>();

/** The batch this call runs in, if any: a gate whose text costs reads (an async description) computes it only then. */
export function batchMode(): 'capture' | 'preapproved' | undefined {
  const mode = store.getStore()?.mode;
  return mode === 'alone' ? undefined : mode;
}

export function batchHook(describe: () => Described): 'approved' | 'ask' {
  const context = store.getStore();
  if (!context || context.mode === 'alone') return 'ask';
  if (context.mode === 'capture') {
    context.described ??= describe();
    throw new BatchCapture();
  }
  // only the first request of the call can be the approved one, whatever its text
  if (context.asked) return 'ask';
  context.asked = true;
  if (describe().text !== context.expected) return 'ask';
  context.used = true;
  return 'approved';
}

/** The gate says it is about to ask the user for the call that runs. */
export function asking(): void {
  const context = store.getStore();
  if (context?.mode === 'alone') context.asked = true;
}

/** What a call would do, without doing it; or what it answered, or threw, before asking for anything. */
export async function runCapture<T>(fn: () => Promise<T>): Promise<{ described?: Described; result?: T; error?: unknown }> {
  const context: Context = { mode: 'capture' };
  const described = () => (context as { described?: Described }).described;
  try {
    const result = await store.run(context, fn);
    // a tool that catches every error, the stop included, still described what it would do
    return described() ? { described: described() } : { result };
  } catch (error) {
    return described() ? { described: described() } : { error };
  }
}

export async function runPreapproved<T>(expected: string, fn: () => Promise<T>): Promise<{ result: T; approved: boolean }> {
  const context: Context = { mode: 'preapproved', expected, asked: false, used: false };
  const result = await store.run(context, fn);
  return { result, approved: context.used };
}

/** A call outside any batch, and whether the user was asked for it. */
export async function runAlone<T>(fn: () => Promise<T>): Promise<{ result: T; asked: boolean }> {
  const context: Context = { mode: 'alone', asked: false };
  const result = await store.run(context, fn);
  return { result, asked: context.asked };
}
