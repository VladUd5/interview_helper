import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { CoreApi, MeetingEvent, MeetingEventInput, Snapshot, TextModel } from '@ia/shared';
import { loadEngineConfig } from '../../src/config.js';
import { EMPTY_PROMPTS, type EngineDeps } from '../../src/engine/deps.js';
import { EngineError, type AnswerReader, type LaneHandle, type UtteranceOut } from '../../src/engine/engine.js';
import { Meeting } from '../../src/engine/meeting.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';

const model = (key: string, name: string): TextModel => ({ key, provider: 'fake', model: name, reasoning: 'off', firstTokenDeadlineMs: 1000 });
const snapshot = {
  meetingId: 'm1', userId: 'u1', language: 'ru', context: { text: '', terms: [] },
  models: {
    speech: { key: 'fake-speech', provider: 'fake', model: 'm' },
    text: { primary: model('fake-smart', 'smart-model'), fallbacks: [model('fake-fast', 'fast-model'), model('fake-backup', 'backup-model')] },
    vision: { primary: model('fake-smart', 'smart-model'), fallbacks: [] }, fast: model('fake-fast', 'fast-model'),
  },
  settings: { dualAnswer: false },
} as unknown as Snapshot;

let fake: FakeText;
let speech: FakeSpeech;
let sink: MeetingEventInput[];
let out: UtteranceOut[];
let meeting: Meeting;
let handles: Record<'me' | 'them', LaneHandle>;

function build(history?: MeetingEvent[], searchDocuments?: EngineDeps['searchDocuments']): Meeting {
  const deps: EngineDeps = {
    core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
    prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
    searchDocuments,
  };
  return new Meeting({ snapshot, autoAnswer: true, deps, history });
}
function attach(m: Meeting): void {
  handles = {
    me: m.attachLane('me', (u) => out.push(u), () => {}),
    them: m.attachLane('them', (u) => out.push(u), () => {}),
  };
}
const last = (lane: 'me' | 'them') => speech.streams(lane).at(-1)!;
function say(lane: 'me' | 'them', text: string): void {
  handles[lane].audio(Buffer.alloc(32000));
  last(lane).emit({ kind: 'piece', text, confidence: 0.9, startSec: 0, endSec: 0.5 });
  last(lane).emit({ kind: 'pause' });
  last(lane).emit({ kind: 'utterance_end' });
}
const draft = (lane: 'me' | 'them', text: string): void => last(lane).emit({ kind: 'draft', text });
async function read(r: AnswerReader): Promise<string[]> { const o: string[] = []; for await (const s of r) o.push(s); return o; }
const joined = (a: string[]): string => a.join('');
const events = <T extends MeetingEventInput['type']>(type: T) =>
  sink.filter((e): e is Extract<MeetingEventInput, { type: T }> => e.type === type);

beforeEach(() => {
  vi.useFakeTimers();
  fake = new FakeText(); speech = new FakeSpeech(); sink = []; out = [];
  meeting = build(); attach(meeting);
});
afterEach(() => { meeting.close(); vi.useRealTimers(); });

describe('close с ошибкой', () => {
  it('поток дорожки получает переданную ошибку, без аргумента — без ошибки', () => {
    const ends: unknown[] = [];
    meeting.close(); meeting = build();
    meeting.attachLane('me', () => {}, (e) => ends.push(e));
    meeting.close(new EngineError('restarting'));
    expect(ends).toHaveLength(1); expect(ends[0]).toMatchObject({ code: 'restarting' });
    meeting = build(); ends.length = 0;
    meeting.attachLane('me', () => {}, (e) => ends.push(e));
    meeting.close();
    expect(ends).toEqual([undefined]);
  });
  it('идущий ход завершается cancelled', async () => {
    say('them', 'Как работает сборщик мусора?');
    meeting.close(new EngineError('session_not_active'));
    await vi.advanceTimersByTimeAsync(10);
    expect(events('answer').at(-1)).toMatchObject({ outcome: 'cancelled' });
  });
});

describe('автоответ и запросы', () => {
  it.each([false, true])('локальный поиск по документам, timeout=%s', async (timeout) => {
    meeting.close();
    const search = vi.fn(async () => timeout ? new Promise<string[]>(() => undefined) : ['архивная выдержка']);
    meeting = build(undefined, search);
    const output = read(meeting.ask('Найди информацию', []));
    if (timeout) {
      await vi.advanceTimersByTimeAsync(79);
      expect(fake.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.calls).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(joined(await output)).toBe('Ответ smart-model');
    expect(search).toHaveBeenCalledWith('m1', 'Найди информацию', expect.any(AbortSignal));
    const prompt = JSON.stringify(fake.calls[0]!.req.messages);
    expect(prompt.includes('архивная выдержка')).toBe(!timeout);
  });

  it('вопрос собеседника объявляет ход; пустой запрос получает ответ', async () => {
    say('them', 'Как работает сборщик мусора?');
    expect(out.at(-1)).toMatchObject({ lane: 'them', verdict: 'question', autoTriggered: true });
    const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(2000);
    expect(joined(await r)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1);
  });
  it.each(['text-first', 'empty-first'] as const)('два запроса клиента (%s) — одна генерация, полный текст у второго', async (order) => {
    say('them', 'Как работает сборщик мусора?');
    const first = meeting.ask(order === 'text-first' ? 'Как работает сборщик мусора?' : '', []); const r1 = read(first);
    await vi.advanceTimersByTimeAsync(100); first.close();
    const r2 = read(meeting.ask(order === 'text-first' ? '' : 'Как работает сборщик мусора?', []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r2)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1); await r1;
  });
  it('второй запрос после конца короткого ответа получает тот же текст без новой генерации', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 10, tokenMs: 1, text: 'Да.' };
    say('them', 'Это правда?'); const first = meeting.ask('Это правда?', []); const r1 = read(first);
    await vi.advanceTimersByTimeAsync(100); expect(joined(await r1)).toBe('Да.');
    expect(joined(await read(meeting.ask('', [])))).toBe('Да.'); expect(fake.calls).toHaveLength(1);
  });
  it('текст второго запроса отличается регистром и пробелами — тот же ход', async () => {
    say('them', 'Как работает сборщик мусора?');
    const r = read(meeting.ask('  как работает   СБОРЩИК мусора? ', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('Ответ smart-model'); expect(events('request').map((e) => e.kind)).toEqual(['auto']);
  });
  it('речь пользователя автоответ не запускает', () => {
    say('me', 'Как работает сборщик мусора?');
    expect(out.at(-1)).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false }); expect(fake.calls).toHaveLength(0);
  });
  it('автоответ выключен: объявления нет, вердикт есть, «Спросить» отвечает на этот вопрос', async () => {
    meeting.setAutoAnswer(false); say('them', 'Что такое индекс?');
    expect(out.at(-1)).toMatchObject({ verdict: 'question', autoTriggered: false });
    read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(events('request')[0]).toMatchObject({ kind: 'ask', text: 'Что такое индекс?' });
  });
  it('«Спросить» позже окна подключения запускает новую генерацию', async () => {
    say('them', 'Что такое индекс?'); read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(5000);
    read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(fake.calls).toHaveLength(2); expect(events('request').map((e) => e.kind)).toEqual(['auto', 'ask']);
  });
  it('автоответ закончился до подключения — «Спросить» в окне получает тот же текст без новой генерации', async () => {
    say('them', 'Что такое индекс?'); await vi.advanceTimersByTimeAsync(2000);
    expect(events('answer')).toHaveLength(0); // held back until a client takes the turn or the window passes
    expect(joined(await read(meeting.ask('', [])))).toBe('Ответ smart-model');
    expect(fake.calls).toHaveLength(1); expect(events('request')).toHaveLength(1);
    expect(events('answer')).toHaveLength(1);
  });
  it('автоответ закончился до подключения — «Спросить» после окна запускает новую генерацию', async () => {
    say('them', 'Что такое индекс?'); await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(4000);
    read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(fake.calls).toHaveLength(2); expect(events('request').map((e) => e.kind)).toEqual(['auto', 'ask']);
    expect(events('answer').map((e) => e.outcome)).toEqual(['cancelled', 'done']);
  });
  it('собеседник молчал — сообщение, модель не вызывается', async () => {
    expect(joined(await read(meeting.ask('', [])))).toBe('Собеседник пока ничего не спросил.'); expect(fake.calls).toHaveLength(0);
    expect(sink).toHaveLength(0);
  });
  it('нет вопросов — берутся три последние реплики; незаконченная входит как есть', async () => {
    for (const t of ['Мы используем Kafka для очередей сообщений', 'Нагрузка около тысячи запросов', 'База у нас PostgreSQL в основном', 'Сервисы написаны на Go целиком']) say('them', t);
    draft('them', 'и ещё есть Redis');
    read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(events('request')[0]!.text).toBe('База у нас PostgreSQL в основном Сервисы написаны на Go целиком и ещё есть Redis');
  });
  it('текстовый запрос вытесняет идущий автоответ', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    say('them', 'Что такое индекс?'); const r1 = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(200);
    fake.behaviors['smart-model'] = {}; const r2 = read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
    await r1; expect(joined(await r2)).toBe('Ответ smart-model'); expect(fake.calls[0]!.aborted).toBe(true);
    expect(events('answer').map((e) => e.outcome)).toEqual(['superseded', 'done']);
  });
  it('объявленный ход никто не забрал — отмена через 5 с', async () => {
    fake.behaviors['smart-model'] = { hang: true }; say('them', 'Что такое индекс?');
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.calls[0]!.aborted).toBe(true); expect(events('answer')[0]!.outcome).toBe('cancelled');
  });
  it('новый автоответ отменяет прежний скрытый', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    say('them', 'Что такое индекс?'); say('them', 'Что такое транзакция?');
    await vi.advanceTimersByTimeAsync(10);
    expect(events('answer').map((e) => e.outcome)).toEqual(['cancelled']); expect(fake.calls[0]!.aborted).toBe(true);
  });
  it('все модели недоступны — сообщение в тексте, поток закрыт штатно', async () => {
    fake.behaviors['*'] = { failBeforeFirst: true }; say('them', 'Что такое индекс?');
    const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('Модели сейчас недоступны. Попробуйте ещё раз.');
    expect(events('answer')[0]!.outcome).toBe('failed');
  });
  it('обрыв посреди ответа — пометка в конце', async () => {
    fake.behaviors['smart-model'] = { text: 'раз два три', failAfterChars: 4 }; say('them', 'Что такое индекс?');
    const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('раз \n\n— Ответ оборван. Нажмите «Спросить» ещё раз.');
    expect(events('answer')[0]).toMatchObject({ outcome: 'cut', text: 'раз ' });
  });
  it('события и отметки времени', async () => {
    say('them', 'Что такое индекс?'); read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(sink.map((e) => e.type)).toEqual(['utterance', 'request', 'answer']);
    const m = events('answer')[0]!.marks;
    expect(m.speechEnd! <= m.confirm! && m.request! <= m.modelFirst! && m.modelFirst! <= m.clientFirst! && m.clientFirst! <= m.end!).toBe(true);
    expect(m.pause).toBeDefined(); expect(m.decision).toBeDefined();
    expect(events('answer')[0]).toMatchObject({ model: 'fake-smart', fallbackIndex: 0, usage: expect.any(Object) });
  });
  it('ходы ask и text без отметки конца речи', async () => {
    read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
    const m = events('answer')[0]!.marks;
    expect(m.speechEnd).toBeUndefined(); expect(m.decision).toBeDefined();
  });
  it('предыдущие вопросы попадают в следующий запрос', async () => {
    read(meeting.ask('Первый вопрос', [])); await vi.advanceTimersByTimeAsync(3000);
    read(meeting.ask('Второй вопрос', [])); await vi.advanceTimersByTimeAsync(3000);
    const body = JSON.stringify(fake.calls[1]!.req.messages);
    // EMPTY_PROMPTS carry no text, but the question section of the second call is present
    expect(body).toContain('Второй вопрос'); expect(body).toContain('Первый вопрос');
  });
  it('31-й запрос за минуту отклоняется', () => {
    for (let i = 0; i < 30; i++) meeting.ask('x' + i, []);
    expect(() => meeting.ask('ещё', [])).toThrow(expect.objectContaining({ code: 'limit' }));
  });
  it('история восстанавливает ленту и предыдущие вопросы', async () => {
    meeting.close(); sink = [];
    const history = [
      { id: 'a', meetingId: 'm1', at: 1, type: 'request', turnId: 't', kind: 'ask', text: 'Старый вопрос', fileKeys: [] },
      { id: 'b', meetingId: 'm1', at: 2, type: 'answer', turnId: 't', model: 'x', fallbackIndex: 0, text: 'Старый ответ', outcome: 'done', marks: {}, usage: null },
      { id: 'c', meetingId: 'm1', at: 3, type: 'utterance', lane: 'them', text: 'Что такое индекс?', confidence: 1, startSec: 0, endSec: 1, verdict: 'question' },
    ] as MeetingEvent[];
    meeting = build(history); attach(meeting);
    read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(events('request')[0]).toMatchObject({ kind: 'ask', text: 'Что такое индекс?' });
    expect(JSON.stringify(fake.calls[0]!.req.messages)).toContain('Старый ответ');
  });
});

describe('готовый ход, который никто не забрал', () => {
  const askQ = 'Что такое индекс?';
  it('окно прошло — один answer cancelled, в следующий запрос он не попадает', async () => {
    say('them', askQ); await vi.advanceTimersByTimeAsync(6000);
    expect(events('answer')).toHaveLength(1);
    expect(events('answer')[0]).toMatchObject({ outcome: 'cancelled', model: 'fake-smart', fallbackIndex: 0, text: 'Ответ smart-model' });
    expect(events('service').filter((e) => e.kind === 'prep_cancelled')).toHaveLength(0);
    read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(JSON.stringify(fake.calls[1]!.req.messages)).not.toContain('Ответ smart-model');
  });
  it('клиент подключился в окне — один answer done с clientFirst', async () => {
    say('them', askQ); await vi.advanceTimersByTimeAsync(2000);
    expect(joined(await read(meeting.ask('', [])))).toBe('Ответ smart-model');
    await vi.advanceTimersByTimeAsync(6000);
    expect(fake.calls).toHaveLength(1); expect(events('answer')).toHaveLength(1);
    const a = events('answer')[0]!;
    expect(events('service').filter((e) => e.kind === 'prep_cancelled')).toHaveLength(0);
    expect(a.marks.clientFirst! <= a.marks.end!).toBe(true);
    expect(a.outcome).toBe('done'); expect(a.marks.clientFirst).toBeDefined(); expect(a.marks.modelFirst! <= a.marks.clientFirst!).toBe(true);
    read(meeting.ask('Дальше', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(JSON.stringify(fake.calls[1]!.req.messages)).toContain('Ответ smart-model');
  });
  it('вытеснен текстовым запросом — superseded, затем ответ нового хода', async () => {
    say('them', askQ); await vi.advanceTimersByTimeAsync(2000);
    read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(events('answer').map((e) => e.outcome)).toEqual(['superseded', 'done']);
  });
  it('вытеснен новым автоответом — cancelled, и без qa', async () => {
    say('them', askQ); await vi.advanceTimersByTimeAsync(2000);
    say('them', 'Что такое транзакция?'); await vi.advanceTimersByTimeAsync(2000);
    expect(events('answer').map((e) => e.outcome)).toEqual(['cancelled']);
    await vi.advanceTimersByTimeAsync(6000);
    expect(events('answer').map((e) => e.outcome)).toEqual(['cancelled', 'cancelled']);
  });
  it('закрытие встречи — cancelled, таймеров не остаётся', async () => {
    say('them', askQ); await vi.advanceTimersByTimeAsync(2000);
    meeting.close();
    expect(events('answer').map((e) => e.outcome)).toEqual(['cancelled']);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events('answer')).toHaveLength(1);
  });
});

describe('сбой модели', () => {
  it('основная упала, ответила запасная — warn без текста и служебное событие provider_error', async () => {
    const warns: Record<string, unknown>[] = [];
    meeting.close();
    const log = pino({ level: 'warn' }, { write: (l: string) => { warns.push(JSON.parse(l)); } });
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log,
    };
    meeting = new Meeting({ snapshot, autoAnswer: true, deps }); attach(meeting);
    fake.behaviors['smart-model'] = { failBeforeFirst: true };
    const r = read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('Ответ fast-model');
    const svc = sink.filter((e) => e.type === 'service' && e.kind === 'provider_error');
    expect(svc).toHaveLength(1);
    expect(svc[0]).toMatchObject({ data: { model: 'fake-smart', fallbackIndex: 0, error: expect.any(String) } });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ model: 'fake-smart', fallbackIndex: 0 });
    expect(JSON.stringify(warns)).not.toContain('Объясни');
  });
});

describe('дорожки', () => {
  it('разрыв с распознаванием попадает в ленту служебным событием', () => {
    speech.streams('them')[0]!.emit({ kind: 'closed', error: new Error('net') });
    vi.advanceTimersByTime(500);
    expect(sink.at(-1)).toMatchObject({ type: 'service', kind: 'lane_reconnect', data: { lane: 'them', attempt: 1 } });
  });
  it('новый поток той же дорожки заменяет прежний без ошибки', () => {
    meeting.close(); speech = new FakeSpeech(); meeting = build(); const ends: unknown[] = [];
    meeting.attachLane('me', () => {}, (e) => ends.push(e ?? null)); meeting.attachLane('me', () => {}, () => {});
    expect(ends).toEqual([null]); expect(meeting.streamCount()).toBe(1); expect(speech.streams('me')).toHaveLength(1);
  });
  it('замена потока отбрасывает придержанный нечётный байт старого потока', () => {
    meeting.close(); speech = new FakeSpeech(); meeting = build();
    const a = meeting.attachLane('me', () => {}, () => {});
    const written: Buffer[] = [];
    const stream = speech.streams('me')[0]!; const orig = stream.write.bind(stream);
    stream.write = (b: Buffer) => { written.push(Buffer.from(b)); orig(b); };
    a.audio(Buffer.alloc(3201, 1));
    const b = meeting.attachLane('me', () => {}, () => {});
    b.audio(Buffer.alloc(3200, 2));
    const all = Buffer.concat(written);
    expect(all.length).toBe(6400);
    expect(all.subarray(0, 3200).every((x) => x === 1)).toBe(true);
    expect(all.subarray(3200).every((x) => x === 2)).toBe(true);
  });
  it('закрытие встречи завершает потоки без ошибки и обрывает ходы', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    const ends: unknown[] = [];
    meeting.close(); speech = new FakeSpeech(); meeting = build();
    meeting.attachLane('them', () => {}, (e) => ends.push(e ?? null));
    meeting.ask('Объясни', []); await vi.advanceTimersByTimeAsync(10);
    meeting.close();
    expect(ends).toEqual([null]); expect(fake.calls[0]!.aborted).toBe(true); expect(events('answer')[0]!.outcome).toBe('cancelled');
  });
  it('после закрытия «Спросить» отклоняется, дорожка не открывается', () => {
    meeting.close();
    const calls = fake.calls.length; const streams = speech.streams('me').length;
    expect(() => meeting.ask('Объясни', [])).toThrowError(expect.objectContaining({ code: 'session_not_active' }));
    const ends: unknown[] = [];
    const h = meeting.attachLane('me', () => {}, (e) => ends.push(e));
    h.audio(Buffer.alloc(32000)); h.close();
    expect(ends).toHaveLength(1); expect(ends[0]).toMatchObject({ code: 'session_not_active' });
    expect(fake.calls).toHaveLength(calls); expect(speech.streams('me')).toHaveLength(streams);
  });
  it('дробит крупный ответ провайдера на последовательные чанки по несколько слов', async () => {
    const fullText = 'Один два три четыре пять шесть семь восемь девять десять';
    const singleChunkProvider = {
      async *stream() { yield { type: 'delta' as const, text: fullText }; },
    };
    const desktopEvents: Array<{ kind: string; textDelta?: string; section?: string; partIndex?: number }> = [];
    meeting.close();
    speech = new FakeSpeech();
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => singleChunkProvider, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
    };
    meeting = new Meeting({
      snapshot, autoAnswer: true, deps,
      desktop: { onEvent: (e) => desktopEvents.push(e as never), canServe: () => true },
    });
    const reader = meeting.ask('Расскажи подробно', []);
    const chunks: string[] = [];
    const readAll = (async () => { for await (const c of reader) chunks.push(c); })();
    await vi.advanceTimersByTimeAsync(100);
    await readAll;
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join('')).toBe(fullText);
    for (const chunk of chunks) {
      const words = chunk.trim().split(/\s+/).filter(Boolean);
      expect(words.length).toBeLessThanOrEqual(3);
    }
    const deltas = desktopEvents.filter((e) => e.kind === 'answerDelta' && e.section === 'detail');
    expect(deltas.length).toBeGreaterThan(2);
    expect(deltas.map((d) => d.partIndex)).toEqual(deltas.map((_, i) => i));
    expect(deltas.map((d) => d.textDelta).join('')).toBe(fullText);
  });
});

describe('эхоподавление, черновики и обратный cross-bleed', () => {
  it('подавляет эхо на me даже пока реплика them задерживается в Prep на проверке классификатора', async () => {
    // Slow down fast-model classifier so `them` stays queued inside Prep while `me` echo finalizes first.
    fake.behaviors['fast-model'] = { firstTokenMs: 900, tokenMs: 10, text: 'YES' };
    const phrase = 'Давайте подробно разберём архитектуру вашего сервиса оплаты';

    say('them', phrase);
    // At this moment `them` has closed its STT utterance (openText === '') and is waiting inside Prep!
    expect(out).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(150);
    // Acoustic echo arrives on `me` BEFORE Prep finishes classifying `them`.
    say('me', 'подробно разберём архитектуру вашего сервиса оплаты');
    expect(out.filter((u) => u.lane === 'me')).toHaveLength(0);
    expect(events('utterance').filter((e) => e.lane === 'me')).toHaveLength(0);

    // Classifier finishes -> `them` utterance is delivered cleanly once.
    await vi.advanceTimersByTimeAsync(1000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ lane: 'them', text: phrase, verdict: 'question' });
  });

  it('фильтрует эхо-transcriptDraft на дорожке me и гасит мелькнувший частичный черновик', async () => {
    const desktopEvents: Array<{ kind: string; lane?: string; questionText?: string }> = [];
    meeting.close();
    speech = new FakeSpeech();
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
    };
    meeting = new Meeting({
      snapshot, autoAnswer: true, deps,
      desktop: { onEvent: (e) => desktopEvents.push(e as never), canServe: () => true },
    });
    attach(meeting);

    // Live speech on `them`
    draft('them', 'Расскажите про устройство индексов в PostgreSQL');
    // Immediate echo draft on `me` must never be emitted to desktop UI
    draft('me', 'про устройство индексов в PostgreSQL');
    await vi.advanceTimersByTimeAsync(150);

    const meDrafts = desktopEvents.filter((e) => e.kind === 'transcriptDraft' && e.lane === 'me');
    expect(meDrafts).toHaveLength(0);

    // Genuine user draft on `me` passes through, and if a subsequent draft becomes echo of `them`, it clears to ''
    draft('me', 'Мой ответ начинается сейчас');
    expect(desktopEvents.filter((e) => e.kind === 'transcriptDraft' && e.lane === 'me').at(-1))
      .toMatchObject({ questionText: 'Мой ответ начинается сейчас' });

    await vi.advanceTimersByTimeAsync(120);
    say('them', 'Объясните разницу между потоками и процессами');
    draft('me', 'Объясните разницу между потоками и процессами');
    expect(desktopEvents.filter((e) => e.kind === 'transcriptDraft' && e.lane === 'me').at(-1))
      .toMatchObject({ questionText: '' });
  });

  it('отбрасывает обратный cross-bleed дубликат me -> them при двух активных каналах, не глуша реальные вопросы', async () => {
    say('me', 'Я проектировал отказоустойчивый кластер Kafka с тремя брокерами');
    expect(out.at(-1)).toMatchObject({ lane: 'me' });

    await vi.advanceTimersByTimeAsync(600);
    // Candidate's own voice bled into `them` channel
    say('them', 'проектировал отказоустойчивый кластер Kafka с тремя брокерами');
    expect(out.filter((u) => u.lane === 'them')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(400);
    // Real follow-up question from interviewer on the same topic passes through and triggers autoAnswer
    say('them', 'Какой фактор репликации вы ставили в кластере Kafka?');
    expect(out.filter((u) => u.lane === 'them')).toHaveLength(1);
    expect(out.at(-1)).toMatchObject({ lane: 'them', verdict: 'question', autoTriggered: true });
  });

  it('сбрасывает раннюю подготовку Prep, если на them сработал pause на префиксе, а финал подавлен как обратный cross-bleed', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    say('me', 'Что мы делали для ускорения сборки монорепозитория в проекте');

    await vi.advanceTimersByTimeAsync(300);
    // Prefix arrives on `them` and triggers `onPause` early preparation, then final `piece` arrives before `utterance_end`
    handles.them.audio(Buffer.alloc(16000));
    last('them').emit({ kind: 'piece', text: 'Что мы делали для ускорения', confidence: 0.9, startSec: 0, endSec: 0.3 });
    last('them').emit({ kind: 'pause' });
    expect(fake.calls).toHaveLength(1);
    last('them').emit({ kind: 'piece', text: 'сборки монорепозитория в проекте', confidence: 0.9, startSec: 0.3, endSec: 0.6 });
    last('them').emit({ kind: 'utterance_end' });

    await vi.advanceTimersByTimeAsync(50);
    // Reverse echo suppression must cancel the stale early preparation via prep.newWords()
    expect(fake.calls[0]!.aborted).toBe(true);
    expect(out.filter((u) => u.lane === 'them')).toHaveLength(0);
  });
});

describe('одноканальный режим (single-channel)', () => {
  it('режим только me без speaker (desktop): перемаршрутизирует вопрос интервьюера в them и запускает autoAnswer, ответы оставляет в me', async () => {
    meeting.close();
    speech = new FakeSpeech();
    sink = [];
    out = [];
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
    };
    meeting = new Meeting({
      snapshot, autoAnswer: true, deps,
      desktop: { onEvent: () => {}, canServe: () => true },
    });
    // Attach ONLY `me` (e.g. one room / single microphone, `them` not connected)
    const meHandle = meeting.attachLane('me', (u) => out.push(u), () => {});

    const sayMeOnly = (text: string): void => {
      meHandle.audio(Buffer.alloc(16000));
      speech.streams('me').at(-1)!.emit({ kind: 'piece', text, confidence: 0.92, startSec: 0, endSec: 0.6 });
      speech.streams('me').at(-1)!.emit({ kind: 'utterance_end' });
    };

    // Interviewer asks a question into the single active microphone
    sayMeOnly('Как устроен сборщик мусора в движке V8?');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ lane: 'them', verdict: 'question', autoTriggered: true });
    expect(events('utterance')[0]).toMatchObject({ lane: 'them', verdict: 'question' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.calls).toHaveLength(1);

    // Candidate answers declaratively into the same microphone -> stays on `me`, no new generation!
    sayMeOnly('Сборщик мусора делит кучу на молодое и старое поколения объектов.');
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false });
    expect(fake.calls).toHaveLength(1);
  });

  it('не включает single-channel при двух подключённых каналах даже после >20 с тишины на them и не смешивает speaker ID между каналами', async () => {
    meeting.close();
    speech = new FakeSpeech();
    sink = [];
    out = [];
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({ SINGLE_CHANNEL_DIARIZE: 'true' }),
      log: pino({ level: 'silent' }),
    };
    meeting = new Meeting({
      snapshot, autoAnswer: true, deps,
      desktop: { onEvent: () => {}, canServe: () => true },
    });
    attach(meeting);

    // `me` sends audio for 25 seconds while `them` is Suspended (0 PCM frames sent, but `them` stream IS attached!)
    handles.me.audio(Buffer.alloc(16000));
    await vi.advanceTimersByTimeAsync(25_000);
    handles.me.audio(Buffer.alloc(16000));
    last('me').emit({ kind: 'piece', text: 'Алло, меня сейчас хорошо слышно?', confidence: 0.95, startSec: 0, endSec: 0.5, speaker: '0' });
    last('me').emit({ kind: 'utterance_end' });

    // Must remain on `me` without triggering false autoAnswer!
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false });
    expect(fake.calls).toHaveLength(0);

    // Later `them` speaks with its own local speaker '0', and `me` answers after >20s silence on `them` with local speaker '0'
    handles.them.audio(Buffer.alloc(16000));
    last('them').emit({ kind: 'piece', text: 'Расскажите про индексы в базе данных?', confidence: 0.95, startSec: 0, endSec: 0.6, speaker: '0' });
    last('them').emit({ kind: 'utterance_end' });
    await vi.advanceTimersByTimeAsync(25_000);

    handles.me.audio(Buffer.alloc(16000));
    last('me').emit({ kind: 'piece', text: 'Индексы ускоряют выборку строк по ключу.', confidence: 0.95, startSec: 1, endSec: 1.8, speaker: '0' });
    last('me').emit({ kind: 'utterance_end' });
    expect(out.at(-1)).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false });
    expect(fake.calls).toHaveLength(1);
  });

  it('разделяет роли me и them по меткам speaker (в режимах только me и только them)', async () => {
    meeting.close();
    speech = new FakeSpeech();
    sink = [];
    out = [];
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts: EMPTY_PROMPTS, config: loadEngineConfig({ SINGLE_CHANNEL_DIARIZE: 'true' }),
      log: pino({ level: 'silent' }),
    };
    meeting = new Meeting({ snapshot, autoAnswer: true, deps });
    // Attach ONLY `them` (e.g. mixed mono call recording / loopback with both voices)
    const themHandle = meeting.attachLane('them', (u) => out.push(u), () => {});

    const sayDiarized = (speaker: string, text: string): void => {
      themHandle.audio(Buffer.alloc(16000));
      speech.streams('them').at(-1)!.emit({ kind: 'piece', text, confidence: 0.95, startSec: 0, endSec: 0.5, speaker });
      speech.streams('them').at(-1)!.emit({ kind: 'utterance_end' });
    };

    // Speaker A greets first -> not yet locked, then asks a question -> bound to `them`
    sayDiarized('spk_0', 'Здравствуйте, добрый день.');
    sayDiarized('spk_0', 'Расскажите про транзакции и уровни изоляции?');
    expect(out[1]).toMatchObject({ lane: 'them', verdict: 'question', autoTriggered: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.calls).toHaveLength(1);

    // Speaker B answers -> bound to `me` even on `them`-only physical stream (no Prep / no autoAnswer)
    sayDiarized('spk_1', 'В PostgreSQL по умолчанию используется уровень Read Committed.');
    expect(out[2]).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false });
    expect(fake.calls).toHaveLength(1);

    // Speaker A makes a non-question remark -> stays bound to `them`
    sayDiarized('spk_0', 'Хорошо, понятно, спасибо.');
    expect(out[3]).toMatchObject({ lane: 'them', verdict: 'not_question', autoTriggered: false });
  });
});
