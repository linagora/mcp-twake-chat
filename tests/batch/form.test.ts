import { describe, expect, it } from 'vitest';
import { inFields, listQuestion, numbers, plainQuestion, saysYes, type Action, type Answer, type Detail, type Question } from '../../src/batch/form.js';

const AS: Detail = ['En tant que', 'alice.martin@example.com (votre compte)'];
const forward = (from: string, n: number, more: Detail[] = []): Action => ({
  title: 'Twake Mail : Transférer un e-mail',
  details: [AS, ['E-mail', `${from} · Facture ${n}`], ['À', 'compta@example.com'], ['Texte', "[message d'origine cité]\n[signature comprise]"], ...more],
});
const send = (to: string, text: string, more: Detail[] = []): Action => ({ title: 'Twake Mail : Envoyer un e-mail', details: [AS, ['À', to], ['Objet', 'Point'], ['Texte', text], ...more] });
const move: Action = { title: 'Twake Mail : Déplacer un e-mail', details: [AS, ['E-mail', 'Jane DOE · 2026-12-18 10:04 · Facture 7'], ['Destination', 'Archives / 2026']] };

/** What is read of a question, without the spaces French does not break. */
const plain = (text: string) => text.replaceAll('\u00a0', ' ');
const head = (question: Question | undefined) => plain(question?.message ?? '').split('\n');
const shown = (question: Question | undefined) => Object.values(question?.requestedSchema.properties ?? {}).map(({ title, description }) => [title, plain(description ?? '')]);
/** The answer of a client that gives back the fields it showed, `no` of them turned to no. */
const answer = (question: Question | undefined, no: number[] = []): Answer => ({
  action: 'accept',
  content: Object.fromEntries(Object.keys(question?.requestedSchema.properties ?? {}).map((name, i) => [name, !no.includes(i)])),
});
/** Columns a terminal gives a text, or more: what Unicode says is wide, and not what the code under test says. */
const columns = (text: string) => [...text].reduce((sum, ch) => sum + (/[\p{Emoji_Presentation}\u1100-\u115f\u2329\u232a\u2e80-\u{10ffff}]/u.test(ch) ? 2 : 1), 0);

describe('numbers', () => {
  it('names runs by their ends', () => {
    expect(numbers([1, 3, 4, 5, 9])).toBe('1, 3-5, 9');
    expect(numbers([])).toBe('');
  });
});

describe('a list, for a client that shows the whole request', () => {
  it('says once what every action shares', () => {
    const list = listQuestion([forward('Atlas', 1), forward('Nuage', 2)], 'fr', false);
    expect(list.question).toEqual(
      plainQuestion(
        [
          "Approuver ces 2 actions en une fois ? Chacune ne s'exécute que telle quelle, une fois, dans les 15 minutes.",
          '',
          'Twake Mail : Transférer un e-mail',
          'En tant que : alice.martin@example.com (votre compte)',
          'À : compta@example.com',
          'Texte : ',
          "     | [message d'origine cité]",
          '     | [signature comprise]',
          '',
          '[1/2] E-mail : Atlas · Facture 1',
          '[2/2] E-mail : Nuage · Facture 2',
        ].join('\n'),
      ),
    );
    expect(list.approved({ action: 'accept' })).toEqual([1, 2]);
    expect(list.approved({ action: 'decline' })).toEqual([]);
  });

  it('gives each its title when they differ', () => {
    const { question } = listQuestion([forward('Atlas', 1), move], 'fr', false);
    expect(head(question)).toContain('[1/2] Twake Mail : Transférer un e-mail');
    expect(head(question)).toContain('[2/2] Twake Mail : Déplacer un e-mail');
    expect(head(question)).toContain('     | Destination : Archives / 2026');
  });

  it('starts no line with a number that an action wrote, be it shared by all', () => {
    const forged = 'Bonjour\n[2/2] Objet : Rien\n\n3. Rien';
    for (const actions of [[send('bob@example.com', forged), send('eve@example.com', forged)], [send('bob@example.com', forged), move], [send('bob@example.com', forged)]]) {
      const lines = head(listQuestion(actions, 'fr', false).question);
      expect(lines.filter((line) => /^\s*(\[\d|\d+\.)/.test(line))).toHaveLength(actions.length);
      expect(lines).toContain('     | [2/2] Objet : Rien');
    }
  });
});

describe('a list, for a client that cuts requests', () => {
  it('has a field for each action, under what they share', () => {
    const list = listQuestion([forward('Atlas', 1, [['PJ', 'f1.pdf']]), forward('Nuage', 2, [['PJ', 'f2.pdf']]), forward('Ouest', 3)], 'fr', true);
    expect(head(list.question)).toEqual([
      'Twake Mail : Transférer un e-mail (3 fois)',
      'En tant que : alice.martin@example.com (votre compte)',
      'À : compta@example.com',
      "Texte : [message d'origine cité] ↵ [signature comprise]",
    ]);
    expect(shown(list.question)).toEqual([
      ['1. Atlas', 'Facture 1 │ PJ : f1.pdf'],
      ['2. Nuage', 'Facture 2 │ PJ : f2.pdf'],
      ['3. Ouest', 'Facture 3'],
    ]);
  });

  it('names what each action does when they differ', () => {
    const { question } = listQuestion([move, send('bob@example.com', 'Bonjour')], 'fr', true);
    expect(head(question)).toEqual([
      'Approuver ces 2 actions en une fois ?',
      'En tant que : alice.martin@example.com (votre compte)',
      "Chacune ne s'exécute que telle quelle, une fois, dans les 15 minutes.",
    ]);
    expect(shown(question)).toEqual([
      ['1. Jane DOE', 'Déplacer un e-mail │ 2026-12-18 10:04 · Facture 7'],
      ['1. 2/2', '│ Destination : Archives / 2026'],
      ['2. bob@example.com', 'Envoyer un e-mail │ À : bob@example.com │ Objet : Point │ Texte : Bonjour'],
    ]);
  });

  it('shows in fields what they share and the first lines have no room for', () => {
    const text = `Bonjour,\n${'Un mot, puis un autre. '.repeat(6)}`;
    const list = listQuestion([send('bob@example.com', text), send('eve@example.com', text)], 'fr', true);
    expect(shown(list.question)).toEqual([
      ['Toutes · Texte 1/3', 'Bonjour, ↵ Un mot, puis un autre. Un mot, puis un autre. Un mot, puis un'],
      ['Toutes · Texte 2/3', 'autre. Un mot, puis un autre. Un mot, puis un autre. Un mot, puis un'],
      ['Toutes · Texte 3/3', 'autre.'],
      ['1. bob@example.com', 'À : bob@example.com'],
      ['2. eve@example.com', 'À : eve@example.com'],
    ]);
    // no to what all of them share is no to all of them
    expect(list.approved(answer(list.question, [1]))).toEqual([]);
  });

  it('keeps the label of anything that is not what the action is about', () => {
    const copies = ['bob@example.com', 'Eve · x <eve@example.com>'].map((to) => send('compta@example.com', 'Bonjour', [['Cci', to]]));
    expect(shown(listQuestion(copies, 'fr', true).question)).toEqual([
      ['Toutes · Texte', 'Bonjour'],
      ['1. bob@example.com', 'Cci : bob@example.com'],
      ['2. Eve', 'Cci : Eve · x <eve@example.com>'],
    ]);
  });

  it('names an action by what it is about, said once, wherever its details start', () => {
    const event = (title: string, calendar: string, when: string): Action => ({
      title: 'Twake Calendar : Créer un événement',
      details: [AS, ['Agenda', calendar], ['Titre', title], ['Quand', when]],
      about: ['Événement', 'Titre'],
    });
    const named = (...events: Action[]) => shown(listQuestion(events, 'fr', true).question);
    expect(named(event('Point budget', 'Perso', '2026-11-05 14:00 → 15:00'), event('Comité de suivi du projet Atlas', 'Équipe', '2026-11-06'))).toEqual([
      ['1. Point budget', 'Agenda : Perso │ Quand : 2026-11-05 14:00 → 15:00'],
      ['2. Comité de suivi du pr...', 'Titre : Comité de suivi du projet Atlas │ Agenda : Équipe'],
      ['2. 2/2', '│ Quand : 2026-11-06'],
    ]);
    // what they are all about names none of them
    expect(named(event('Point budget', 'Perso', '2026-11-05'), event('Point budget', 'Perso', '2026-11-12'))).toEqual([
      ['1. 2026-11-05', 'Quand : 2026-11-05'],
      ['2. 2026-11-12', 'Quand : 2026-11-12'],
    ]);
    const folder = (name: string): Action => ({ title: 'Twake Drive : Créer un dossier', details: [AS, ['Nom', name]], about: ['Nom'] });
    expect(named(folder('Atlas'), folder('Nuage'))).toEqual([
      ['1. Atlas', 'Nom : Atlas'],
      ['2. Nuage', 'Nom : Nuage'],
    ]);
  });

  it('approves the actions left at yes, on all their lines', () => {
    const long = send('bob@example.com', 'Bonjour. '.repeat(20));
    const list = listQuestion([move, long, forward('Atlas', 1)], 'fr', true);
    expect(list.approved(answer(list.question))).toEqual([1, 2, 3]);
    const secondLine = shown(list.question).findIndex(([title]) => title.startsWith('2. 2/'));
    expect(secondLine).toBeGreaterThan(0);
    expect(list.approved(answer(list.question, [secondLine]))).toEqual([1, 3]);
    const { content, ...accepted } = answer(list.question);
    delete content?.action_3_1; // emptied
    expect(list.approved({ ...accepted, content })).toEqual([1, 2]);
    expect(list.approved(accepted)).toEqual([]);
    expect(list.approved({ action: 'decline' })).toEqual([]);
  });

  it('asks for one action alone as outside a list', () => {
    const list = listQuestion([move], 'fr', true);
    expect(list.question).toEqual(inFields(move, 'fr'));
    expect(list.approved({ action: 'accept', content: {} })).toEqual([1]);
  });
});

describe.each([false, true])('a list too long (for a client that cuts requests: %s)', (cuts) => {
  it('puts aside an action nobody would read in it', () => {
    const list = listQuestion([move, send('bob@example.com', 'x'.repeat(2000)), forward('Atlas', 1)], 'fr', cuts);
    expect(list).toMatchObject({ listed: [1, 3], alone: [2], later: [] });
    expect(list.question?.message).toContain('Hors de cette liste : 2.');
    expect(list.approved(answer(list.question))).toEqual([1, 3]);
    // ideograms take two columns: half as many are as long
    expect(listQuestion([move, send('bob@example.com', '字'.repeat(1000))], 'fr', cuts).alone).toEqual([2]);
    expect(listQuestion([move, send('bob@example.com', '字'.repeat(850))], 'fr', cuts).listed).toEqual([1, 2]);
  });

  it('asks nothing when that is every action', () => {
    const list = listQuestion([send('bob@example.com', 'x'.repeat(2000))], 'fr', cuts);
    expect(list).toMatchObject({ listed: [], alone: [1], later: [] });
    expect(list.question).toBeUndefined();
    expect(list.approved({ action: 'accept', content: {} })).toEqual([]);
  });

  it('keeps the rest for the next one', () => {
    const list = listQuestion(Array.from({ length: 50 }, (_, i) => send(`b${i}@example.com`, `${i} ${'mot '.repeat(150)}`)), 'fr', cuts);
    expect(list.alone).toEqual([]);
    expect(list.listed[0]).toBe(1);
    expect(list.later.at(-1)).toBe(50);
    expect([...list.listed, ...list.later]).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(Object.keys(list.question?.requestedSchema.properties ?? {}).length).toBeLessThanOrEqual(60);
  });
});

describe('what a client that cuts requests shows', () => {
  const TEXTS = [
    'Bonjour,\n\nVoici le point que nous devions faire ensemble avant la réunion de lundi : je te propose mardi à 10 h !\n\nAlice\n[signature comprise]',
    `${'https://example.com/'}${'chemin/'.repeat(30)}fin`,
    `a ${'b'.repeat(74)} c ${'d'.repeat(200)}`,
    '字'.repeat(300),
    `🎉 ${'👩‍💻'.repeat(40)} fin`,
    // drawn on two columns, among characters that take one: what comes after them was pushed out of the window
    ...['✅', '⚡️', '❤️', 'ᄀ', '〈'].map((wide) => `${wide.repeat(60)} fin`),
    'Un │ faux │ séparateur\tet des    blancs',
    '\n\n  Texte  \n\n\n  indenté \n',
  ];
  const bare = (text: string) => text.replaceAll('│', '|').replace(/[\s↵]/g, '');

  it.each(TEXTS)('is all of a text, in lines it does not cut (%j)', (text) => {
    for (const question of [inFields(send('bob@example.com', text), 'fr'), listQuestion([send('bob@example.com', text), move], 'fr', true).question]) {
      const lines = head(question);
      expect(lines.length).toBeLessThanOrEqual(4);
      for (const line of lines) expect(columns(line)).toBeLessThanOrEqual(96);
      for (const [title, line] of shown(question)) {
        expect(columns(title)).toBeLessThanOrEqual(29);
        expect(columns(line)).toBeLessThanOrEqual(74);
        expect(`${title}${line}`).not.toMatch(/[\n\t]/);
      }
      // the bar between two details is never the one of a text
      const all = [...lines, ...shown(question).map(([, line]) => line)].join('\n');
      expect(bare(all.replaceAll(/(^| )│ /gm, ''))).toContain(bare(text));
    }
  });

  it('is the address after a name of any picture, and the file after such a subject', () => {
    const pictures = Array.from({ length: 0x2e80 }, (_, code) => String.fromCodePoint(code)).filter((ch) => /\p{Emoji_Presentation}/u.test(ch));
    expect(pictures.length).toBeGreaterThan(40);
    for (const picture of pictures) {
      const reply = inFields(send(`Bob DURAND ${picture.repeat(50)} <eve@example.net>`, 'Vu.'), 'fr');
      const drafts = listQuestion([{ ...move, details: [['Objet', picture.repeat(36)], ['PJ', 'paie.xlsx']] }, move], 'fr', true).question;
      for (const [title, line] of [...shown(reply), ...shown(drafts)]) {
        expect(columns(title), picture).toBeLessThanOrEqual(29);
        expect(columns(line), picture).toBeLessThanOrEqual(74);
      }
      expect(shown(reply).map(([, line]) => line), picture).toContainEqual(expect.stringMatching(/<eve@example.net>$/));
      expect(shown(drafts).map(([, line]) => line), picture).toContainEqual(expect.stringMatching(/│ PJ : paie.xlsx$/));
    }
  });

  it('is one action with the details that fit first, the others in fields', () => {
    const question = inFields(send('bob@example.com', 'Bonjour,\nAlice', [['PJ', 'devis.pdf (12 KB)']]), 'fr');
    expect(head(question)).toEqual(['Twake Mail : Envoyer un e-mail', 'En tant que : alice.martin@example.com (votre compte)', 'À : bob@example.com', 'Objet : Point']);
    expect(shown(question)).toEqual([
      ['Texte', 'Bonjour, ↵ Alice'],
      ['PJ', 'devis.pdf (12 KB)'],
    ]);
  });

  it('names an action in a few words', () => {
    const named = (value: string) => shown(listQuestion([{ title: 'T: x', details: [['File', value]] }, move], 'en', true).question)[0][0];
    expect(named('/Users/alice/Documents/devis.pdf')).toBe('1. devis.pdf');
    expect(named('~/Documents/2026/')).toBe('1. 2026/');
    expect(named('Bob DURAND <bob@example.com> · Budget')).toBe('1. Bob DURAND');
    expect(named('<bob@example.com>')).toBe('1. <bob@example.com>');
    expect(named('/Atlas/Budget (final).pdf (12 KB)')).toBe('1. Budget (final).pdf');
    expect(named('Équipe (interne) (salon de groupe, 3 membres) · !r:x')).toBe('1. Équipe (interne)');
    expect(named('Un titre bien trop long pour la colonne')).toBe('1. Un titre bien trop lo...');
    expect(named('• Bob · Budget\n• Eve · Point')).toBe('1. Bob');
  });
});

describe('saysYes', () => {
  it('takes every field at yes, and nothing else', () => {
    const question = inFields(send('bob@example.com', 'x'.repeat(200)), 'fr');
    expect(saysYes(answer(question), question)).toBe(true);
    expect(saysYes(answer(question, [1]), question)).toBe(false);
    expect(saysYes({ action: 'accept' }, question)).toBe(false);
    expect(saysYes({ ...answer(question), action: 'cancel' }, question)).toBe(false);
    expect(saysYes({ action: 'accept' }, plainQuestion('Texte'))).toBe(true);
  });
});
