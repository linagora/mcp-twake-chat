/**
 * How an approval is put to the user: one action, or a list they approve at once.
 *
 * Most clients show the whole text of a request. Claude Code (2.1.358, in full screen) shows four lines of it, each cut at
 * the edge of the window, then the fields of its form: a title, and one line of the description. Who an e-mail goes to,
 * what it says, were hidden. For such a client the request keeps the first lines and the rest is cut in lines, each one
 * in a field already answered yes: everything can be read, and each action of a list can be turned to no.
 */
export type Language = 'en' | 'fr';

/** What is said of an action, in the order it is read: a value may have several lines. */
export type Detail = readonly [label: string, value: string];

/** An action as the user reads it: "Twake Mail: Forward an e-mail", then the details. */
export interface Action {
  title: string;
  details: readonly Detail[];
  /** The labels of what an action may be about, such as a title: the first it has names it in a list. Without any, its first detail does, after the account. */
  about?: readonly string[];
}

interface Field {
  type: 'boolean';
  title: string;
  description?: string;
  default: boolean;
}

/** The request the server sends, with the fields of its form (none: a plain yes or no). */
export interface Question {
  message: string;
  requestedSchema: { type: 'object'; properties: Record<string, Field> };
}

/** What came back: a request nobody answered is a cancel. */
export interface Answer {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

/** What Claude Code shows in a window of 110 columns: the lines of the request, then the title and the line of a field. */
const HEAD_LINES = 4;
const HEAD_WIDTH = 96;
const NAME_WIDTH = 24;
const LINE_WIDTH = 74;

/** An action longer than this is not listed (the user would approve what they cannot read): it asks on its own. */
const ACTION_TEXT = 1800;
/** What a list may hold, in characters or in fields: the actions after that wait for the next one. */
const LIST_TEXT = 12_000;
const LIST_FIELDS = 60;

const SEP = { en: ': ', fr: ' : ' } as const;
/** Between two details on one line: no detail holds it, whoever wrote it. */
const BAR = '│';
const NEW_LINE = '↵';

const WORDS = {
  en: {
    these: (n: number) => (n > 1 ? `Approve these ${n} actions at once?` : 'Approve this action?'),
    each: 'Each one runs only as listed, once, within 15 minutes.',
    times: (n: number, of: number) => (n === of ? `${n} times` : `${n} of ${of}`),
    forAll: 'All',
    left: (list: string) => `Not in this list: ${list}.`,
  },
  fr: {
    these: (n: number) => (n > 1 ? `Approuver ces ${n} actions en une fois ?` : 'Approuver cette action ?'),
    each: "Chacune ne s'exécute que telle quelle, une fois, dans les 15 minutes.",
    times: (n: number, of: number) => (n === of ? `${n} fois` : `${n} sur ${of}`),
    forAll: 'Toutes',
    left: (list: string) => `Hors de cette liste : ${list}.`,
  },
} as const;

/** Whether this client shows four lines of a request, and one line of each field. */
export function cutsRequests(client: { name?: string } | undefined): boolean {
  return client?.name === 'claude-code';
}

/** One detail under its label, as every approval writes it. */
export function written([label, value]: Detail, language: Language): string {
  return `${label}${SEP[language]}${value.includes('\n') ? '\n' : ''}${value}`;
}

/** `1, 3-6, 9` */
export function numbers(list: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const n of list) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

/** What may be drawn on two columns: pictures, the letters of Korean, a few signs, and all that comes after Latin, Greek or Arabic. */
const WIDE = /[\u20e3\p{Extended_Pictographic}\u1100-\u11ff\u2329\u232a\u2630-\u2637\u268a-\u268f\u2e80-\u{10ffff}]/u;

/** Columns a text takes, or more, never less: the client would cut the line, and hide what someone wrote a name or a subject to hide. */
function width(text: string): number {
  let columns = 0;
  for (const ch of text) columns += WIDE.test(ch) ? 2 : 1;
  return columns;
}

/** As much of a text as these columns show. */
function beginning(text: string, columns: number): string {
  let out = '';
  for (const ch of text) {
    if (width(out + ch) > columns) break;
    out += ch;
  }
  return out;
}

/** A detail on one line, its own lines told. What French writes after a space stays with the word before it. */
const onOneLine = (text: string): string =>
  text.replaceAll(BAR, '|').trim().replace(/\s*\n\s*/g, ` ${NEW_LINE} `).replace(/\s+/g, ' ').replace(/ (?=[:;!?»↵])/g, '\u00a0');

/** The same under its label. */
const named = ([label, value]: Detail, language: Language): string => `${label}${SEP[language].replaceAll(' ', '\u00a0')}${onOneLine(value)}`;

/**
 * Texts of one line, a bar before each but the first, on as many lines as it takes for a field to show each whole:
 * cut between two words, sooner where a text, or a line of it, ends past the middle.
 */
function inLines(texts: readonly string[]): string[] {
  const lines: string[] = [];
  let line = '';
  const fits = (text: string) => width(line ? `${line} ${text}` : text) <= LINE_WIDTH;
  const add = (text: string) => {
    line = line ? `${line} ${text}` : text;
  };
  const end = () => {
    if (line) lines.push(line);
    line = '';
  };
  for (const [i, text] of texts.entries()) {
    const own = i ? `${BAR}\u00a0${text}` : text;
    if (!fits(own) && width(line) > LINE_WIDTH / 2) end();
    if (fits(own)) {
      add(own);
      continue;
    }
    for (const word of own.split(' ')) {
      if (!fits(word)) end();
      add(word);
      while (width(line) > LINE_WIDTH) {
        const head = beginning(line, LINE_WIDTH); // a word longer than a line: an address, a path
        lines.push(head);
        line = line.slice(head.length);
      }
      if (line.endsWith(NEW_LINE) && width(line) > LINE_WIDTH / 2) end();
    }
  }
  return line || !lines.length ? [...lines, line] : lines; // one at least: an action always has a field
}

/** The fields that show these texts, each to say yes to: `title`, or `title 1/3` and on. */
function fields(name: string, title: (line: number, of: number) => string, ...texts: string[]): [string, Field][] {
  const lines = inLines(texts);
  return lines.map((description, i) => [`${name}_${i + 1}`, { type: 'boolean', title: title(i + 1, lines.length), description, default: true }]);
}

const counted = (label: string) => (line: number, of: number): string => (of > 1 ? `${label} ${line}/${of}` : label);

/** The details that fit in the lines shown of a request, one a line, and the others. */
function inHead(first: string, details: readonly Detail[], language: Language): { head: string[]; rest: Detail[] } {
  const head = [first];
  const rest: Detail[] = [];
  for (const detail of details) {
    const line = named(detail, language);
    if (head.length < HEAD_LINES && width(line) <= HEAD_WIDTH) head.push(line);
    else rest.push(detail);
  }
  return { head, rest };
}

const form = (message: string, properties: [string, Field][]): Question => ({ message, requestedSchema: { type: 'object', properties: Object.fromEntries(properties) } });

/** The whole text and no field, for the clients that show all of it. */
export const plainQuestion = (message: string): Question => form(message, []);

/** One action, for a client that cuts requests. */
export function inFields(action: Action, language: Language): Question {
  const { head, rest } = inHead(action.title, action.details, language);
  return form(head.join('\n'), rest.flatMap(([label, value], i) => fields(`detail_${i + 1}`, counted(label), onOneLine(value))));
}

/** The user accepted with every one of these fields at yes: one turned to no, or emptied, is not a yes. */
const allYes = ({ action, content }: Answer, names: string[]): boolean => action === 'accept' && names.every((name) => content?.[name] === true);

export function saysYes(answer: Answer, question: Question): boolean {
  return allYes(answer, Object.keys(question.requestedSchema.properties));
}

interface Item {
  n: number;
  title: string;
  /** what the action does not share with the others, what it is about first */
  own: Detail[];
  /** whether the first of these is what the action is about: `known` by its label, or else its first detail, after the account it is made as */
  main: 'known' | boolean;
}

/** The actions of a list, and what is the same for all of them, said once. */
function together(actions: readonly (Action & { n: number })[]): { title?: string; shared: Detail[]; items: Item[] } {
  const several = actions.length > 1;
  const same = ([label, value]: Detail) => several && actions.every(({ details }) => details.some((d) => d[0] === label && d[1] === value));
  return {
    title: several && actions.every(({ title }) => title === actions[0].title) ? actions[0].title : undefined,
    shared: actions[0]?.details.filter(same) ?? [],
    items: actions.map(({ n, title, details, about = [] }) => {
      const own = details.filter((detail) => !same(detail));
      const known = about.flatMap((label) => details.filter((detail) => detail[0] === label))[0];
      if (!known) return { n, title, own, main: details.slice(0, 2).includes(own[0]) };
      if (!own.includes(known)) return { n, title, own, main: false };
      return { n, title, own: [known, ...own.filter((detail) => detail !== known)], main: 'known' };
    }),
  };
}

const sizeOf = ({ own }: Item): number => own.reduce((sum, [label, value]) => sum + width(label) + width(value), 0);

/** What tells an action from the others in a few words: a sender, a title, the name of a file. */
function nameOf(value: string): string {
  const [line] = value.trim().split('\n');
  const first = line.replace(/^• /, '').split(' · ')[0].replaceAll(BAR, '|').replace(/\s+/g, ' ');
  // without the address of a person, nor the size of a file or the kind of a room, which the line says
  const bare = first.replace(/ ?<[^<>]*>/g, '').replace(/ \([^()]*\)$/, '').trim() || first;
  const last = /^~?\//.test(bare) ? bare.slice(bare.lastIndexOf('/', bare.length - 2) + 1) : bare;
  // three dots: Claude Code puts quotes around a title that has the character made of them
  return width(last) > NAME_WIDTH ? `${beginning(last, NAME_WIDTH - 3).trimEnd()}...` : last;
}

/** The fields of an action of a list: its name, then what it does, on as many lines as it takes. */
function fieldsOf({ n, title, own, main }: Item, titled: boolean, language: Language): [string, Field][] {
  // without "Twake Mail: ", which the client says already
  const what = onOneLine(title.split(SEP[language]).slice(1).join(SEP[language]) || title);
  const about = own[0]?.[1] ?? what;
  const name = nameOf(about);
  const said = own.map((detail, i) =>
    // under the name "Bob DURAND", the e-mail "Bob DURAND · Budget" is "Budget"
    i === 0 && main && about.startsWith(`${name} · `) ? onOneLine(about.slice(name.length + 3)) : named(detail, language),
  );
  // and the event "Budget" under its own name is said already
  if (main === 'known' && about === name && said.length > 1) said.shift();
  return fields(`action_${n}`, (line, of) => (line === 1 ? `${n}. ${name}` : `${n}. ${line}/${of}`), ...(titled && own.length ? [] : [what]), ...said);
}

export interface List {
  /** undefined: every action is too long for a list */
  question?: Question;
  /** the numbers of the actions listed, from 1, in the order the agent gave them */
  listed: number[];
  /** too long to be read in a list: each one asks on its own */
  alone: number[];
  /** the list was full */
  later: number[];
  /** the actions the user approved */
  approved(answer: Answer): number[];
}

/** The question for a list of actions. */
export function listQuestion(actions: readonly Action[], language: Language, cuts: boolean): List {
  const W = WORDS[language];
  const numbered = actions.map((action, i) => ({ ...action, n: i + 1 }));
  const alone = together(numbered).items.filter((item) => sizeOf(item) > ACTION_TEXT).map(({ n }) => n);
  const { title, shared, items } = together(numbered.filter(({ n }) => !alone.includes(n)));

  let characters = 0;
  let count = 0;
  const kept = items
    .map((item) => ({ item, fields: cuts ? fieldsOf(item, title !== undefined, language) : [] }))
    .filter((one) => (characters += sizeOf(one.item)) <= LIST_TEXT && (count += one.fields.length) <= LIST_FIELDS);
  const listed = kept.map(({ item }) => item.n);
  const later = items.slice(kept.length).map(({ n }) => n);
  if (!kept.length) return { listed, alone, later, approved: () => [] };
  const left = [...alone, ...later].sort((a, b) => a - b);
  const about = [...(left.length ? [W.left(numbers(left))] : []), W.each];

  if (!cuts || listed.length === 1) {
    // only this module starts a line with the number of an action: every other line of a detail is marked
    const marked = (text: string) => text.replaceAll('\n', '\n     | ');
    const common = [...(title ? [title] : []), ...shared.map((detail) => marked(written(detail, language)))];
    const list = kept.map(({ item }) => {
      const lines = [...(title && item.own.length ? [] : [item.title]), ...item.own.map((detail) => written(detail, language))];
      return `[${item.n}/${actions.length}] ${marked(lines.join('\n'))}`;
    });
    const question = cuts
      ? inFields(actions[listed[0] - 1], language)
      : plainQuestion([[W.these(listed.length), ...about].join(' '), '', ...(common.length ? [...common, ''] : []), ...list].join('\n'));
    return { question, listed, alone, later, approved: (answer) => (saysYes(answer, question) ? listed : []) };
  }

  const { head, rest } = inHead(title ? `${title} (${W.times(listed.length, actions.length)})` : W.these(listed.length), shared, language);
  head.push(...about.slice(0, HEAD_LINES - head.length));
  const common = rest.flatMap(([label, value], i) => fields(`all_${i + 1}`, counted(`${W.forAll} · ${label}`), onOneLine(value)));
  return {
    question: form(head.join('\n'), [...common, ...kept.flatMap((one) => one.fields)]),
    listed,
    alone,
    later,
    approved: (answer) => {
      const yes = (given: [string, Field][]) => allYes(answer, given.map(([name]) => name));
      return yes(common) ? kept.filter((one) => yes(one.fields)).map(({ item }) => item.n) : [];
    },
  };
}
