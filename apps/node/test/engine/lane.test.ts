import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEngineConfig } from '../../src/config.js';
import { AudioLane } from '../../src/engine/lane.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import type { SpeechProvider } from '../../src/providers/speech.js';

type Ev = ConstructorParameters<typeof AudioLane>[0]['events'];
type Utt = Parameters<Ev['utterance']>[0];

let speech: FakeSpeech;
let lane: AudioLane;
let drafts: string[];
let pauses: Array<{ text: string; speechEndAt: number }>;
let utterances: Utt[];
let reconnects: number[];

function make(provider: SpeechProvider = speech, over: Partial<ReturnType<typeof loadEngineConfig>> = {}): AudioLane {
  return new AudioLane({
    lane: 'them', provider, model: { key: 'k', provider: 'fake', model: 'm' }, language: 'ru', terms: [],
    config: { ...loadEngineConfig({}), ...over },
    events: {
      draft: (t) => drafts.push(t), pause: (p) => pauses.push(p), utterance: (u) => utterances.push(u),
      reconnect: (n) => reconnects.push(n),
    },
  });
}
const last = () => speech.streams('them').at(-1)!;
const emit: (s: Parameters<ReturnType<typeof last>['emit']>[0]) => void = (s) => last().emit(s);
const feed = (sec: number) => lane.write(Buffer.alloc(32000 * sec));
const piece = (text: string, startSec = 0, endSec = 0.5, confidence = 1) =>
  emit({ kind: 'piece', text, confidence, startSec, endSec });

beforeEach(() => {
  vi.useFakeTimers();
  speech = new FakeSpeech();
  drafts = []; pauses = []; utterances = []; reconnects = [];
  lane = make();
});
afterEach(() => { lane.close(); vi.useRealTimers(); });

describe('сборка реплик', () => {
  it('реплика собирается из кусков и закрывается по utterance_end', () => {
    feed(1); emit({ kind: 'piece', text: 'Расскажите', confidence: 0.9, startSec: 0.2, endSec: 0.7 });
    emit({ kind: 'piece', text: 'про индексы', confidence: 0.7, startSec: 0.7, endSec: 1.0 });
    emit({ kind: 'utterance_end' });
    expect(utterances).toEqual([expect.objectContaining({ text: 'Расскажите про индексы', confidence: 0.8, startSec: 0.2, endSec: 1.0 })]);
    emit({ kind: 'utterance_end' }); expect(utterances).toHaveLength(1);
  });
  it('пауза сообщает открытую реплику, черновик сообщает новые слова', () => {
    feed(1); emit({ kind: 'draft', text: 'как' }); expect(drafts.at(-1)).toBe('как');
    emit({ kind: 'piece', text: 'как устроен', confidence: 1, startSec: 0.1, endSec: 0.6 }); emit({ kind: 'pause' });
    expect(pauses.at(-1)!.text).toBe('как устроен');
    emit({ kind: 'draft', text: 'мьютекс' }); expect(lane.openText()).toBe('как устроен мьютекс');
  });
  it('черновик сообщается только при изменении и сбрасывается куском', () => {
    emit({ kind: 'draft', text: 'как' }); emit({ kind: 'draft', text: 'как' });
    expect(drafts).toEqual(['как']);
    piece('как дела'); expect(lane.openText()).toBe('как дела');
    emit({ kind: 'draft', text: 'как' }); expect(drafts).toEqual(['как', 'как']);
  });
  it('пустая реплика не выдаётся', () => {
    feed(1); emit({ kind: 'utterance_end' }); lane.commit(); emit({ kind: 'pause' });
    vi.advanceTimersByTime(5000);
    expect(utterances).toHaveLength(0); expect(pauses).toHaveLength(0);
  });
});

describe('закрытие по одному черновику', () => {
  it('utterance_end выдаёт черновик как реплику с confidence 0, повтор ничего не выдаёт', () => {
    feed(1); emit({ kind: 'draft', text: 'только черновик' });
    emit({ kind: 'utterance_end' });
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('только черновик'); expect(utterances[0]!.confidence).toBe(0);
    emit({ kind: 'utterance_end' }); expect(utterances).toHaveLength(1);
  });
  it('commit выдаёт черновик как реплику с confidence 0, повтор ничего не выдаёт', () => {
    feed(1); emit({ kind: 'draft', text: 'не потерять' });
    lane.commit();
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.text).toBe('не потерять'); expect(utterances[0]!.confidence).toBe(0);
    emit({ kind: 'utterance_end' }); expect(utterances).toHaveLength(1);
  });
});

describe('сторож', () => {
  it('закрывает реплику через 2 с после паузы', () => {
    feed(1); piece('вопрос'); emit({ kind: 'pause' });
    vi.advanceTimersByTime(1999); expect(utterances).toHaveLength(0);
    vi.advanceTimersByTime(1); expect(utterances).toHaveLength(1);
  });
  it('берёт черновик, если кусков нет', () => {
    feed(1); emit({ kind: 'draft', text: 'только черновик' }); emit({ kind: 'pause' });
    vi.advanceTimersByTime(2000);
    expect(utterances[0]).toMatchObject({ text: 'только черновик', confidence: 0 });
  });
  it('commit закрывает реплику сразу и отменяет сторожа', () => {
    feed(1); piece('а', 0, 0.3); emit({ kind: 'pause' });
    lane.commit(); expect(utterances).toHaveLength(1);
    lane.commit(); expect(utterances).toHaveLength(1);
    vi.advanceTimersByTime(5000); expect(utterances).toHaveLength(1);
  });
  it('utterance_end отменяет сторожа', () => {
    piece('а'); emit({ kind: 'pause' }); emit({ kind: 'utterance_end' });
    piece('б'); vi.advanceTimersByTime(5000);
    expect(utterances.map((u) => u.text)).toEqual(['а']);
    expect(lane.openText()).toBe('б');
  });
  it('новый кусок или черновик после паузы отменяет сторожа', () => {
    piece('а'); emit({ kind: 'pause' }); piece('б');
    vi.advanceTimersByTime(5000); expect(utterances).toHaveLength(0);
    emit({ kind: 'pause' }); emit({ kind: 'draft', text: 'в' });
    vi.advanceTimersByTime(5000); expect(utterances).toHaveLength(0);
  });
  it('тот же или пустой черновик после паузы сторожа не отменяет', () => {
    piece('а'); emit({ kind: 'draft', text: 'в' }); emit({ kind: 'pause' });
    emit({ kind: 'draft', text: 'в' }); emit({ kind: 'draft', text: '' });
    vi.advanceTimersByTime(1999); expect(utterances).toHaveLength(0);
    vi.advanceTimersByTime(1); expect(utterances).toHaveLength(1);
  });
  it('close отменяет все таймеры', () => {
    piece('а'); emit({ kind: 'pause' });
    emit({ kind: 'closed' });
    lane.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(20_000);
    expect(utterances).toHaveLength(0); expect(reconnects).toEqual([]);
  });
});

describe('время прихода звука', () => {
  it('speechEndAt — время прихода звука с концом слова', () => {
    vi.setSystemTime(10_000); lane.write(Buffer.alloc(32000));
    vi.setSystemTime(11_000); lane.write(Buffer.alloc(32000));
    piece('x', 1.2, 1.5); emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(11_000);
  });
  it('конец позже отправленного — последняя запись; пустая таблица — сейчас', () => {
    vi.setSystemTime(5_000); piece('x', 0, 1); emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(5_000);
    vi.setSystemTime(10_000); lane.write(Buffer.alloc(32000));
    vi.setSystemTime(11_000); piece('y', 0, 99); emit({ kind: 'utterance_end' });
    expect(utterances[1]!.speechEndAt).toBe(10_000);
  });
  it('запись не чаще раза в 100 мс звука', () => {
    vi.setSystemTime(1_000); lane.write(Buffer.alloc(3200));  // запись: 0–0,1 с
    vi.setSystemTime(1_020); lane.write(Buffer.alloc(640));   // не пишется
    vi.setSystemTime(1_100); lane.write(Buffer.alloc(2560));  // 3200+3200 → запись
    piece('x', 0.11, 0.12); emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(1_100);
  });
  it('нечётный байт учитывается в таблице', () => {
    vi.setSystemTime(1_000); lane.write(Buffer.alloc(1));      // придержан, не отправлен
    vi.setSystemTime(2_000); lane.write(Buffer.alloc(3201));   // с придержанным: 3202 отправлено
    expect(last().bytes).toBe(3202);
    piece('x', 0, 0.1); emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(2_000);
  });
});

describe('таблица времени прихода', () => {
  it('после закрытых реплик остаётся ограниченной, поиск для следующих верен', () => {
    for (let i = 0; i < 60; i++) {
      for (let j = 0; j < 10; j++) { vi.setSystemTime(1_000 + i * 1000 + j * 100); lane.write(Buffer.alloc(3200)); }
      piece('x', i, i + 0.5); emit({ kind: 'utterance_end' });
    }
    expect(lane.tableSize()).toBeLessThan(20);
    for (const [i, u] of utterances.entries()) expect(u.speechEndAt).toBe(1_000 + i * 1000 + 400);
  });
});

describe('фрагменты', () => {
  it('нечётный, пустой и слишком большой фрагменты', () => {
    lane.write(Buffer.alloc(0)); lane.write(Buffer.alloc(3)); lane.write(Buffer.alloc(5));
    expect(speech.streams('them')[0]!.bytes).toBe(8);
    expect(() => lane.write(Buffer.alloc(1_048_577))).toThrow(expect.objectContaining({ code: 'bad_request' }));
    lane.write(Buffer.alloc(2)); expect(speech.streams('them')[0]!.bytes).toBe(10);
  });
});

describe('переподключение', () => {
  it('разрыв: переподключение через 0,5 с, буфер 5 с досылается, куски реплики целы', () => {
    feed(1); piece('начало');
    emit({ kind: 'closed', error: new Error('net') });
    lane.write(Buffer.alloc(32000 * 7));
    vi.advanceTimersByTime(500);
    const s2 = speech.streams('them')[1]!;
    expect(s2.bytes).toBe(32000 * 5); expect(reconnects).toEqual([1]);
    s2.emit({ kind: 'piece', text: 'конец', confidence: 1, startSec: 0.1, endSec: 0.4 }); s2.emit({ kind: 'utterance_end' });
    expect(utterances[0]!.text).toBe('начало конец');
  });
  it('close закрывает соединение и не переподключается', () => {
    lane.close(); vi.advanceTimersByTime(10_000);
    expect(speech.streams('them')).toHaveLength(1); expect(speech.streams('them')[0]!.closed).toBe(true);
  });
  it('паузы 0,5; 1; 2; 4; 8; 8 с и сброс после успешного соединения', () => {
    const delays = [500, 1000, 2000, 4000, 8000, 8000];
    for (const [i, d] of delays.entries()) {
      last().emit({ kind: 'closed' });
      vi.advanceTimersByTime(d - 1); expect(speech.streams('them')).toHaveLength(i + 1);
      vi.advanceTimersByTime(1); expect(speech.streams('them')).toHaveLength(i + 2);
    }
    expect(reconnects).toEqual([1, 2, 3, 4, 5, 6]);
    emit({ kind: 'draft', text: 'жив' });   // сигнал от провайдера на новом соединении
    last().emit({ kind: 'closed' });
    vi.advanceTimersByTime(500);
    expect(reconnects.at(-1)).toBe(1);
  });
  it('соединение, прожившее 9 с без сигналов, сбрасывает паузу', () => {
    for (const d of [500, 1000, 2000]) { last().emit({ kind: 'closed' }); vi.advanceTimersByTime(d); }
    expect(reconnects).toEqual([1, 2, 3]);
    vi.advanceTimersByTime(9000);            // тихое соединение, ни одного сигнала
    last().emit({ kind: 'closed' });
    vi.advanceTimersByTime(499); expect(speech.streams('them')).toHaveLength(4);
    vi.advanceTimersByTime(1); expect(speech.streams('them')).toHaveLength(5);
    expect(reconnects.at(-1)).toBe(1);
  });
  it('соединение, прожившее 7 с без сигналов, пауза продолжает расти', () => {
    for (const d of [500, 1000, 2000]) { last().emit({ kind: 'closed' }); vi.advanceTimersByTime(d); }
    vi.advanceTimersByTime(7000);
    last().emit({ kind: 'closed' });
    vi.advanceTimersByTime(3999); expect(speech.streams('them')).toHaveLength(4);
    vi.advanceTimersByTime(1); expect(speech.streams('them')).toHaveLength(5);
    expect(reconnects.at(-1)).toBe(4);
  });
  it('запись звука (и досылка буфера) не сбрасывает паузы, пока провайдер молчит', () => {
    const delays = [500, 1000, 2000, 4000, 8000, 8000];
    for (const [i, d] of delays.entries()) {
      lane.write(Buffer.alloc(3200));       // пока соединение закрыто: уходит в буфер и досылается
      last().emit({ kind: 'closed' });
      lane.write(Buffer.alloc(3200));
      vi.advanceTimersByTime(d - 1); expect(speech.streams('them')).toHaveLength(i + 1);
      vi.advanceTimersByTime(1); expect(speech.streams('them')).toHaveLength(i + 2);
      expect(last().bytes).toBeGreaterThan(0);
      lane.write(Buffer.alloc(640));         // живой звук на новом соединении
    }
    expect(reconnects).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('сигнал после close и от старого потока игнорируется', () => {
    const s1 = last();
    s1.emit({ kind: 'closed' });
    s1.emit({ kind: 'closed' }); s1.emit({ kind: 'piece', text: 'старый', confidence: 1, startSec: 0, endSec: 1 });
    expect(lane.openText()).toBe('');
    vi.advanceTimersByTime(500);
    expect(speech.streams('them')).toHaveLength(2);
    s1.emit({ kind: 'closed' }); vi.advanceTimersByTime(60_000);
    expect(speech.streams('them')).toHaveLength(2);
    lane.close(); last().emit({ kind: 'closed' }); vi.advanceTimersByTime(60_000);
    expect(speech.streams('them')).toHaveLength(2);
  });
  it('ошибка open считается неудачной попыткой', () => {
    let calls = 0;
    const flaky: SpeechProvider = { open: (o) => { if (++calls === 2) throw new Error('down'); return speech.open(o); } };
    lane.close();
    lane = make(flaky);
    speech.streams('them').at(-1)!.emit({ kind: 'closed' });
    vi.advanceTimersByTime(500); expect(reconnects).toEqual([1]);
    vi.advanceTimersByTime(1000); expect(reconnects).toEqual([1, 2]);
    expect(calls).toBe(3);
  });
  it('буфер: настоящее время прихода, выравнивание по сэмплу, нечётный байт сохраняется', () => {
    vi.setSystemTime(1_000); lane.write(Buffer.alloc(32000 * 4));
    emit({ kind: 'closed' });
    vi.setSystemTime(2_000); lane.write(Buffer.alloc(32000 * 3 + 1));   // нечётный байт придержан
    vi.setSystemTime(3_000); lane.write(Buffer.alloc(32000 * 3));       // с придержанным байтом
    vi.setSystemTime(9_000); vi.advanceTimersByTime(500);
    const s2 = speech.streams('them')[1]!;
    expect(s2.bytes).toBe(32000 * 5);
    expect(s2.bytes % 2).toBe(0);
    s2.emit({ kind: 'piece', text: 'y', confidence: 1, startSec: 0, endSec: 0.1 }); s2.emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(2_000);
    s2.emit({ kind: 'piece', text: 'x', confidence: 1, startSec: 4.5, endSec: 4.9 }); s2.emit({ kind: 'utterance_end' });
    expect(utterances[1]!.speechEndAt).toBe(3_000);
    lane.write(Buffer.alloc(1));        // придержанный байт жив после разрыва: пара с этим
    expect(s2.bytes).toBe(32000 * 5 + 2);
  });
  it('таблица времени начинается заново с новым соединением', () => {
    vi.setSystemTime(1_000); feed(1);
    emit({ kind: 'closed' }); vi.advanceTimersByTime(500);
    vi.setSystemTime(50_000); lane.write(Buffer.alloc(32000));
    last().emit({ kind: 'piece', text: 'x', confidence: 1, startSec: 0, endSec: 1 }); last().emit({ kind: 'utterance_end' });
    expect(utterances[0]!.speechEndAt).toBe(50_000);
  });
});
