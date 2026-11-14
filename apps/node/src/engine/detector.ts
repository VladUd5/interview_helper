import type { Verdict } from '@ia/shared';

export function normalizeText(s: string): string {
  return s.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

const CONFIDENCE = { repeat: 0.1, mark: 0.95, interrogative: 0.85, task: 0.8, short: 0.1, unsure: 0.5 } as const;
const MIN_WORDS_FOR_CONTENT = 3;
const MIN_WORDS_FOR_UNSURE = 4;
const MAX_ADDRESS_WORDS = 2;
const MAX_ADDRESS_SEGMENTS = 3;

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

function words(s: string): string[] {
  return (s.match(WORD) ?? []).map((w) => w.replace(/’/gu, "'").replace(/ё/gu, 'е'));
}

const INTERROGATIVE: string[][] = [
  ...['что', 'как', 'почему', 'зачем', 'когда', 'где', 'какой', 'какая', 'какое', 'какие', 'каких', 'какого', 'какому',
    'каким', 'какую', 'какими', 'расскажите', 'расскажи', 'объясните', 'объясни', 'опишите', 'опиши', 'поясните',
    'what', "what's", 'how', 'why', 'when', 'where', 'which', 'explain', 'describe'].map((w) => [w]),
  ['чем', 'отличается'], ['в', 'чем', 'разница'], ['приведите', 'пример'], ['приведи', 'пример'],
  ['можете', 'ли'], ['знаете', 'ли'], ['tell', 'me'], ['can', 'you'], ['could', 'you'], ['walk', 'me', 'through'],
];

const TASK: string[][] = [
  ...['напишите', 'напиши', 'реализуйте', 'реализуй', 'решите', 'реши', 'спроектируйте', 'спроектируй',
    'write', 'implement', 'design', 'solve'].map((w) => [w]),
];

// Starts that look interrogative but are declarative ("как я уже говорил", "what I did was ...").
const IDIOMS = [
  /^как (уже|и|правило|раз|обычно|было|известно|видите|видно)(?![\p{L}\p{N}])/u,
  /^как (я|мы) уже(?![\p{L}\p{N}])/u,
  /^(что ж|так что)(?![\p{L}\p{N}])/u,
  /^which is why(?![\p{L}\p{N}])/u,
  /^(what i did|how i handled it)(?![\p{L}\p{N}])/u,
];
// "когда мы говорим ..." is declarative, "когда мы можем ..." is a question.
const SUBJECT_START = /^(как|когда|где|what|how|when|where) (я|мы|у меня|у нас|i|we|my|our)(?![\p{L}\p{N}])/u;
const MODAL_AFTER_SUBJECT =
  /^(?:как|когда|где|what|how|when|where) (?:я|мы|i|we) (?:можем|могу|будем|буду|должны|должен|стоит|нужно|надо|can|could|should|would|do|will)(?![\p{L}\p{N}])/u;

function declarative(ws: string[]): boolean {
  const s = ws.join(' ');
  return IDIOMS.some((re) => re.test(s)) || (SUBJECT_START.test(s) && !MODAL_AFTER_SUBJECT.test(s));
}

const FILLERS = new Set([
  'а', 'и', 'ну', 'так', 'вот', 'ок', 'окей', 'хорошо', 'ладно', 'итак', 'тогда', 'угу', 'ага', 'понятно', 'да', 'нет',
  'эм', 'ээ', 'мм', 'здравствуйте', 'привет', 'добрый', 'день', 'вечер', 'утро', 'спасибо', 'давайте',
  'so', 'well', 'ok', 'okay', 'and', 'but', 'um', 'uh', 'hmm', 'right', 'alright', 'then', 'now', 'hello', 'hi', 'hey',
  'thanks', 'thank', 'you', 'good', 'morning', 'afternoon', 'evening', 'sure', 'yes', 'no',
]);
const PRONOUNS = new Set(['я', 'мы', 'он', 'она', 'они', 'вы', 'i', 'we', 'he', 'she', 'they', 'you', 'it']);

function startsWith(ws: string[], list: string[][]): boolean {
  return list.some((p) => p.length <= ws.length && p.every((w, i) => ws[i] === w));
}

function skipFillers(ws: string[]): string[] {
  let i = 0;
  while (i < ws.length - 1 && FILLERS.has(ws[i]!)) i++;
  return ws.slice(i);
}

// Candidate starts: the text itself and what follows an address/greeting/name before a comma.
function candidates(text: string): string[][] {
  const result = [words(text)];
  const segments = text.replace(/^[^\p{L}\p{N}]+/u, '').split(/[,;:—–]/u);
  for (let i = 0; i < Math.min(segments.length - 1, MAX_ADDRESS_SEGMENTS); i++) {
    const original = words(segments[i]!);
    const rawWords = segments[i]!.match(WORD) ?? [];
    const isAddress = original.length > 0 && original.length <= MAX_ADDRESS_WORDS &&
      (original.every((w) => FILLERS.has(w.toLowerCase())) ||
        (rawWords.every((w) => /^\p{Lu}/u.test(w)) && !original.some((w) => PRONOUNS.has(w.toLowerCase()))));
    if (!isAddress) break;
    result.push(words(segments.slice(i + 1).join(' ')));
  }
  return result;
}

function matches(text: string, list: string[][]): boolean {
  const starts = candidates(text).map((ws) => ws.map((w) => w.toLowerCase()));
  const direct = starts.some((ws) => {
    const rest = skipFillers(ws);
    return startsWith(rest, list) && !declarative(ws) && !declarative(rest);
  });
  return direct || (list === INTERROGATIVE && subordinateThenMarker(text));
}

// "Когда мы говорим про индексы, что вы имеете в виду": a clause opening with a marker, then a second marker.
function subordinateThenMarker(text: string): boolean {
  const [first, ...later] = text.replace(/^[^\p{L}\p{N}]+/u, '').split(/[,;—–]/u);
  if (!first || !startsWith(words(first.toLowerCase()), INTERROGATIVE)) return false;
  return later.some((seg) => {
    const rest = skipFillers(words(seg.toLowerCase()));
    return startsWith(rest, INTERROGATIVE) && !declarative(rest);
  });
}

function trimTail(s: string): string {
  return normalizeText(s).replace(/[\s.?!,…]+$/u, '');
}

export function judge(text: string, recent: string[] = []): { verdict: Verdict; confidence: number } {
  const key = trimTail(text);
  if (recent.some((r) => trimTail(r) === key)) return { verdict: 'not_question', confidence: CONFIDENCE.repeat };
  if (/\?[\s"')\]]*$/u.test(text.trim())) return { verdict: 'question', confidence: CONFIDENCE.mark };
  if (matches(text, INTERROGATIVE)) return { verdict: 'question', confidence: CONFIDENCE.interrogative };
  if (matches(text, TASK)) return { verdict: 'question', confidence: CONFIDENCE.task };
  const ws = words(normalizeText(text));
  const content = words(normalizeText(text).replace(/\bgot it(?![\p{L}\p{N}])/gu, ' '));
  if (ws.length < MIN_WORDS_FOR_CONTENT || content.every((w) => FILLERS.has(w))) {
    return { verdict: 'not_question', confidence: CONFIDENCE.short };
  }
  if (ws.length >= MIN_WORDS_FOR_UNSURE) return { verdict: 'unsure', confidence: CONFIDENCE.unsure };
  return { verdict: 'not_question', confidence: CONFIDENCE.short };
}
