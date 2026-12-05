import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyToken } from '../tokens.js';
import type { CoreApi } from '../core-api.js';
import type { MeetingEvent } from '../events.js';

export interface ContractHarness {
  core: CoreApi;
  allow(email: string): Promise<void>;
  codeFor(email: string): Promise<string>;
  /** Disables a non-default catalog model so that catalog() must stop listing it. */
  disableModel(key: string): Promise<void>;
  cleanup(): Promise<void>;
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** One set of checks for any CoreApi implementation (MemoryCore, HttpCore over the real core). */
export function coreContract(name: string, make: () => Promise<ContractHarness>): void {
  describe(`CoreApi contract: ${name}`, () => {
    let h: ContractHarness;
    let n = 0;
    beforeAll(async () => { h = await make(); });
    afterAll(async () => { await h.cleanup(); });

    const login = async () => {
      const email = `user${++n}-${randomUUID().slice(0, 8)}@example.com`;
      await h.allow(email);
      await h.core.startLogin(email);
      return { email, ...(await h.core.confirmLogin(email, await h.codeFor(email))) };
    };
    const utterance = (meetingId: string, at: number): MeetingEvent => ({
      id: randomUUID(), meetingId, at, type: 'utterance', lane: 'them', text: `t${at}`,
      confidence: 0.9, startSec: 0, endSec: 1, verdict: null,
    });

    it('вход: код, токен проверяется ключами jwks', async () => {
      const { token, user, email } = await login();
      expect(user.email).toBe(email);
      const auth = await verifyToken(await h.core.jwks(), token);
      expect(auth).toMatchObject({ userId: user.id, email, role: 'user' });
    });

    it('вход: not_allowed, code_already_sent, invalid_code', async () => {
      await expect(h.core.startLogin('nobody@example.com')).rejects.toMatchObject({ code: 'not_allowed' });
      const email = `a${randomUUID().slice(0, 8)}@example.com`;
      await h.allow(email);
      await h.core.startLogin(email);
      await expect(h.core.startLogin(email)).rejects.toMatchObject({ code: 'code_already_sent' });
      const right = await h.codeFor(email);
      const wrong = right === '000000' ? '000001' : '000000';
      await expect(h.core.confirmLogin(email, wrong)).rejects.toMatchObject({ code: 'invalid_code' });
    });

    it('вход: код с пробелами по краям принимается', async () => {
      const email = `sp${randomUUID().slice(0, 8)}@example.com`;
      await h.allow(email);
      await h.core.startLogin(email);
      const { user } = await h.core.confirmLogin(email, ` ${await h.codeFor(email)} `);
      expect(user.email).toBe(email);
    });

    it('язык: по умолчанию ru; set en → get en; set xx → invalid', async () => {
      const { user } = await login();
      expect(await h.core.getLanguage(user.id)).toBe('ru');
      await h.core.setLanguage(user.id, 'en');
      expect(await h.core.getLanguage(user.id)).toBe('en');
      await expect(h.core.setLanguage(user.id, 'xx')).rejects.toMatchObject({ code: 'invalid' });
    });

    it('контекст: set → get → clear', async () => {
      const { user } = await login();
      expect(await h.core.getContext(user.id)).toEqual({ text: '', terms: [] });
      await h.core.setContextText(user.id, 'про Kafka');
      expect(await h.core.getContext(user.id)).toEqual({ text: 'про Kafka', terms: [] });
      await h.core.clearContext(user.id);
      expect(await h.core.getContext(user.id)).toEqual({ text: '', terms: [] });
    });

    it('контекст: NUL вырезается, больше 20 000 знаков — invalid', async () => {
      const { user } = await login();
      await h.core.setContextText(user.id, 'про\u0000 Kafka');
      expect((await h.core.getContext(user.id)).text).toBe('про Kafka');
      await expect(h.core.setContextText(user.id, 'x'.repeat(20_001))).rejects.toMatchObject({ code: 'invalid' });
      await h.core.setContextText(user.id, 'x'.repeat(20_000));
    });

    it('снимок нового пользователя совпадает с каталогом для разработки', async () => {
      const { user } = await login();
      const s = await h.core.openMeeting({ userId: user.id, title: '' });
      const brief = (m: { key: string; provider: string; model: string; reasoning?: string; firstTokenDeadlineMs?: number }) =>
        ({ key: m.key, provider: m.provider, model: m.model, reasoning: m.reasoning, deadline: m.firstTokenDeadlineMs });
      expect(s.models.speech).toEqual({ key: 'fake-speech', provider: 'fake', model: 'speech-model' });
      expect(brief(s.models.text.primary)).toEqual(
        { key: 'fake-smart', provider: 'fake', model: 'smart-model', reasoning: 'medium', deadline: 3000 });
      expect(s.models.text.fallbacks.map((m) => m.key)).toEqual(['fake-fast', 'fake-backup']);
      expect(s.models.text.fallbacks.map((m) => m.model)).toEqual(['fast-model', 'backup-model']);
      expect(brief(s.models.vision.primary)).toEqual(
        { key: 'fake-vision', provider: 'fake', model: 'vision-model', reasoning: 'off', deadline: 3000 });
      expect(s.models.vision.fallbacks.map((m) => m.key)).toEqual(['fake-vision-2', 'fake-vision-3']);
      expect(brief(s.models.fast)).toEqual({ key: 'fake-fast', provider: 'fake', model: 'fast-model', reasoning: 'off', deadline: 3000 });
    });

    it('catalog отдаёт запасные модели как в каталоге для разработки', async () => {
      const list = await h.core.catalog();
      const by = (k: string) => list.find((m) => m.key === k);
      expect(by('fake-smart')).toMatchObject({ model: 'smart-model', reasoning: 'medium', fallbacks: ['fake-fast', 'fake-backup'] });
      expect(by('fake-fast')?.fallbacks).toEqual(['fake-smart', 'fake-backup']);
    });

    it('openMeeting возвращает снимок с тремя видами моделей и двумя запасными у текста', async () => {
      const { user } = await login();
      const s = await h.core.openMeeting({ userId: user.id, title: 'встреча' });
      expect(s.userId).toBe(user.id);
      expect(s.language).toBe('ru');
      expect(s.models.speech.key).toBeTruthy();
      expect(s.models.text.primary.key).toBeTruthy();
      expect(s.models.text.fallbacks).toHaveLength(2);
      expect(s.models.vision.primary.key).toBeTruthy();
      expect(s.models.vision.fallbacks).toHaveLength(2);
      expect(s.models.fast.key).toBeTruthy();
    });

    it('вторая встреча пользователя делает первую not_resumable', async () => {
      const { user } = await login();
      const a = await h.core.openMeeting({ userId: user.id, title: '' });
      const b = await h.core.openMeeting({ userId: user.id, title: '' });
      await expect(h.core.resumeMeeting(a.meetingId)).rejects.toMatchObject({ code: 'not_resumable' });
      expect((await h.core.resumeMeeting(b.meetingId)).snapshot.meetingId).toBe(b.meetingId);
    });

    it('pushEvents дважды с теми же событиями → resumeMeeting отдаёт каждое один раз, по порядку at', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const e2 = utterance(m.meetingId, 2000);
      const e1 = utterance(m.meetingId, 1000);
      await h.core.pushEvents([e2, e1]);
      await h.core.pushEvents([e2, e1]);
      const { events } = await h.core.resumeMeeting(m.meetingId);
      expect(events.map((e) => e.id)).toEqual([e1.id, e2.id]);
    });

    it('реплика с NUL принимается, resume отдаёт её без NUL', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const e = { ...utterance(m.meetingId, 1000), text: 'при\u0000вет' };
      await h.core.pushEvents([e]);
      const { events } = await h.core.resumeMeeting(m.meetingId);
      expect(events.map((x) => (x as { text: string }).text)).toEqual(['привет']);
    });

    it('события неизвестной встречи отбрасываются, service-события в resume не попадают', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const stray = utterance(randomUUID(), 500);
      const kept = utterance(m.meetingId, 1000);
      const service: MeetingEvent = { id: randomUUID(), meetingId: m.meetingId, at: 1500, type: 'service', kind: 'alive', data: {} };
      await h.core.pushEvents([stray, kept, service]);
      const { events } = await h.core.resumeMeeting(m.meetingId);
      expect(events.map((e) => e.id)).toEqual([kept.id]);
    });

    it('resumeMeeting возвращает последнее состояние автоответа', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const svc = (at: number, kind: 'meeting_open' | 'auto_answer' | 'alive', data: Record<string, boolean>): MeetingEvent =>
        ({ id: randomUUID(), meetingId: m.meetingId, at, type: 'service', kind, data });
      const open = svc(1000, 'meeting_open', { autoAnswer: true });
      const off = svc(2000, 'auto_answer', { on: false });
      const on = svc(3000, 'auto_answer', { on: true });
      const alive = svc(4000, 'alive', {});
      const u = utterance(m.meetingId, 2500);
      await h.core.pushEvents([open, off, u, on, alive]);
      const { events } = await h.core.resumeMeeting(m.meetingId);
      expect(events.map((e) => e.id)).toEqual([open.id, u.id, on.id]);
    });

    it('при одинаковом времени открытие предшествует переключению автоответа', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const open: MeetingEvent = { id: randomUUID(), meetingId: m.meetingId, at: 1000,
        type: 'service', kind: 'meeting_open', data: { autoAnswer: true } };
      const off: MeetingEvent = { id: randomUUID(), meetingId: m.meetingId, at: 1000,
        type: 'service', kind: 'auto_answer', data: { on: false } };
      await h.core.pushEvents([open, off]);
      const { events } = await h.core.resumeMeeting(m.meetingId);
      expect(events.map((e) => e.id)).toEqual([open.id, off.id]);
    });

    it('resumeMeeting неизвестной встречи → not_resumable', async () => {
      await expect(h.core.resumeMeeting(randomUUID())).rejects.toMatchObject({ code: 'not_resumable' });
    });

    it('closeMeeting дважды не бросает', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      await h.core.closeMeeting(m.meetingId, 'user');
      await h.core.closeMeeting(m.meetingId, 'node');
      await expect(h.core.resumeMeeting(m.meetingId)).rejects.toMatchObject({ code: 'not_resumable' });
    });

    it('saveFile возвращает ключ, начинающийся с номера встречи', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      const { key } = await h.core.saveFile({ meetingId: m.meetingId, mime: 'image/png', data: PNG });
      expect(key.startsWith(m.meetingId)).toBe(true);
    });

    it('saveFile: чужой тип — invalid, неизвестная встреча — not_found', async () => {
      const { user } = await login();
      const m = await h.core.openMeeting({ userId: user.id, title: '' });
      await expect(h.core.saveFile({ meetingId: m.meetingId, mime: 'text/plain', data: PNG }))
        .rejects.toMatchObject({ code: 'invalid' });
      await expect(h.core.saveFile({ meetingId: randomUUID(), mime: 'image/png', data: PNG }))
        .rejects.toMatchObject({ code: 'not_found' });
    });

    it('catalog отдаёт только включённые модели', async () => {
      const before = await h.core.catalog();
      expect(before.map((m) => m.key)).toContain('fake-vision-3');
      await h.disableModel('fake-vision-3');
      const list = await h.core.catalog();
      expect(list.map((m) => m.key)).not.toContain('fake-vision-3');
      expect(list.map((m) => m.key)).toContain('fake-fast');
      expect(list.every((m) => m.enabled)).toBe(true);
    });

    it('pushLatency принимает пустой и непустой список', async () => {
      await expect(h.core.pushLatency([])).resolves.toBeUndefined();
      await expect(h.core.pushLatency([{ model: 'fake-fast', firstTokenMs: 300, at: Date.now() }])).resolves.toBeUndefined();
    });
  });
}
