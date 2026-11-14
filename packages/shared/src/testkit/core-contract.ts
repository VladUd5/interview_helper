import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyToken } from '../tokens.js';
import type { CoreApi } from '../core-api.js';
import type { MeetingEvent } from '../events.js';

export interface ContractHarness {
  core: CoreApi;
  allow(email: string): Promise<void>;
  codeFor(email: string): Promise<string>;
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

    it('catalog отдаёт только включённые модели', async () => {
      const list = await h.core.catalog();
      expect(list.length).toBeGreaterThan(0);
      expect(list.every((m) => m.enabled)).toBe(true);
    });

    it('pushLatency принимает пустой и непустой список', async () => {
      await h.core.pushLatency([]);
      await h.core.pushLatency([{ model: 'fake-fast', firstTokenMs: 300, at: Date.now() }]);
    });
  });
}
