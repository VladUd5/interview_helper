import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { disallowEmail } from '../src/auth/codes.js';
import { setEnabled } from '../src/catalog.js';
import { ingestEvents } from '../src/events.js';
import { closeMeeting, openMeeting, resumeMeeting } from '../src/meetings.js';
import { indexNextDocument } from '../src/documents.js';
import { fakeReview, reviewNextMeeting } from '../src/meeting-reviews.js';
import { captureLog } from './helpers/log.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { T0, newId, request, utter } from './helpers/meetings.js';

const prefix = '/cabinet/api';
const alice = 'alice@example.test', bob = 'bob@example.test';

/** One page, one built-in font, and an xref table computed from byte offsets. */
function samplePdf(): Buffer {
  const stream = 'BT /F1 12 Tf 50 150 Td (Velvet archive) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

describe('К2: история и лента в PostgreSQL', () => {
  let core: Awaited<ReturnType<typeof startCoreApp>>;
  let logs: string[];

  beforeEach(async () => {
    logs = [];
    core = await startCoreApp({ log: captureLog(logs) });
  });
  afterEach(async () => { await core?.stop(); });

  async function login(email: string) {
    await core.allow(email);
    const start = await core.app.inject({ method: 'POST', url: '/internal/auth/start',
      headers: { 'x-node-secret': SECRET }, payload: { email } });
    expect(start.statusCode).toBe(200);
    const confirm = await core.app.inject({ method: 'POST', url: prefix + '/auth/confirm',
      headers: { 'x-cabinet-request': '1' }, payload: { email, code: FIXED_CODE } });
    expect(confirm.statusCode).toBe(200);
    return { userId: confirm.json().user.id as string, cookie: String(confirm.headers['set-cookie']).split(';')[0]! };
  }

  const get = (path: string, cookie?: string) =>
    core.app.inject({ url: prefix + path, headers: cookie ? { cookie } : {} });

  async function meeting(userId: string, title: string) {
    return (await openMeeting(core.db, { userId, title, now: T0 })).meetingId;
  }

  it('читает только свои встречи и ленту; чужой и отсутствующий ID неразличимы', async () => {
    const a = await login(alice), b = await login(bob);
    expect((await get('/meetings', b.cookie)).json()).toEqual({ meetings: [], nextCursor: null });
    const own = await meeting(a.userId, 'private-title-alice');
    const foreign = await meeting(b.userId, 'private-title-bob');
    const first = utter(own, T0.getTime() + 1, 'private-first');
    const second = utter(own, T0.getTime() + 2, 'private-second');
    const other = utter(foreign, T0.getTime(), 'private-foreign-event');
    await ingestEvents(core.db, [second, other, first], T0);

    const list = await get('/meetings', a.cookie);
    expect(list.statusCode).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.json().meetings.map((item: { id: string }) => item.id)).toEqual([own]);
    expect((await get('/meetings', b.cookie)).json().meetings.map((item: { id: string }) => item.id)).toEqual([foreign]);

    const detail = await get('/meetings/' + own, a.cookie);
    expect(detail.statusCode).toBe(200);
    expect(detail.headers['cache-control']).toBe('no-store');
    expect(detail.json()).toMatchObject({ meeting: { id: own, state: 'active', endedAt: null }, events: [first, second] });
    const missing = await get('/meetings/' + newId(), a.cookie);
    for (const id of [foreign, 'not-an-id']) {
      const denied = await get('/meetings/' + id, a.cookie);
      expect(denied.statusCode).toBe(404);
      expect(denied.body).toBe(missing.body);
      expect(denied.headers['cache-control']).toBe('no-store');
    }
    expect((await get('/meetings/' + foreign, b.cookie)).json().events).toEqual([other]);
    expect(logs.join('\n')).not.toContain('private-');
  });

  it('пагинация не теряет записи при одинаковом времени и микросекундах', async () => {
    const a = await login(alice), b = await login(bob);
    const high = await meeting(a.userId, 'high');
    const ties = [await meeting(a.userId, 'tie 1'), await meeting(a.userId, 'tie 2')].sort().reverse();
    const foreign = await meeting(b.userId, 'foreign');
    await core.db.query("update meetings set started_at = started_at + interval '1 microsecond' where id = $1", [high]);
    await core.db.query("update meetings set started_at = started_at + interval '2 microseconds' where id = $1", [foreign]);

    let cursor: string | null = null;
    for (const id of [high, ...ties]) {
      const response = await get('/meetings?limit=1' + (cursor ? '&cursor=' + cursor : ''), a.cookie);
      expect(response.statusCode).toBe(200);
      const page = response.json();
      expect(page.meetings.map((item: { id: string }) => item.id)).toEqual([id]);
      cursor = page.nextCursor;
      expect(typeof cursor).toBe(id === ties[1] ? 'object' : 'string');
    }
    expect(cursor).toBeNull();
  });

  it('не принимает ownerId и не открывает историю без актуальной сессии', async () => {
    const a = await login(alice);
    const id = await meeting(a.userId, 'hidden');
    for (const path of ['/meetings', '/meetings/' + id]) {
      expect((await get(path)).statusCode).toBe(401);
      expect((await get(path, a.cookie + 'x')).statusCode).toBe(401);
    }
    for (const query of ['limit=0', 'limit=101', 'cursor=garbage', 'userId=' + a.userId]) {
      expect((await get('/meetings?' + query, a.cookie)).statusCode).toBe(400);
    }
    await disallowEmail(core.db, alice);
    expect((await get('/meetings', a.cookie)).statusCode).toBe(401);
    expect((await get('/meetings/' + id, a.cookie)).statusCode).toBe(401);
  });

  it('К4: настройки изолированы, валидируются и влияют только на новый снимок', async () => {
    const a = await login(alice), b = await login(bob);
    const old = await openMeeting(core.db, { userId: a.userId, title: 'Первая', now: T0 });
    const put = (path: string, payload: object, csrf = true) => core.app.inject({
      method: 'PUT', url: prefix + '/settings/' + path, payload,
      headers: { cookie: a.cookie, ...(csrf ? { 'x-cabinet-request': '1' } : {}) },
    });
    expect((await get('/settings')).statusCode).toBe(401);
    const context = { text: 'Заметки', terms: ['PostgreSQL'] };
    expect((await put('context', context, false)).statusCode).toBe(403);
    expect((await put('context', { ...context, userId: b.userId })).statusCode).toBe(400);
    expect((await put('context', context)).statusCode).toBe(200);
    expect((await put('context', { text: 'x'.repeat(20_001), terms: [] })).statusCode).toBe(400);
    expect((await put('context', { text: '', terms: Array.from({ length: 101 }, () => 'term') })).statusCode).toBe(400);

    await setEnabled(core.db, 'fake-vision-3', false);
    for (const key of ['fake-vision-3', 'fake-fast']) {
      expect((await put('model', { kind: 'vision', key })).statusCode).toBe(400);
    }
    const choices = { speech: 'fake-speech', text: 'fake-fast', vision: 'fake-vision-2' };
    for (const [kind, key] of Object.entries(choices)) {
      expect((await put('model', { kind, key })).statusCode).toBe(200);
    }
    const settings = await get('/settings', a.cookie);
    expect(settings.headers['cache-control']).toBe('no-store');
    expect(settings.json()).toMatchObject({ context, choices });
    expect(settings.json().defaults).toMatchObject({ speech: expect.any(String), text: expect.any(String), vision: expect.any(String), fast: expect.any(String) });
    expect(settings.json().models.find((model: { key: string }) => model.key === 'fake-fast')).toMatchObject({ fallbacks: expect.any(Array) });
    expect(settings.json().models).not.toContainEqual(expect.objectContaining({ key: 'fake-vision-3' }));
    expect((await get('/settings', b.cookie)).json()).toMatchObject({
      context: { text: '', terms: [] }, choices: { speech: null, text: null, vision: null },
    });
    const next = await openMeeting(core.db, { userId: a.userId, title: 'Новая', now: new Date(+T0 + 1) });
    expect(next.context).toEqual(context);
    expect([next.models.speech.key, next.models.text.primary.key, next.models.vision.primary.key]).toEqual(Object.values(choices));
    expect(old.context).toEqual({ text: '', terms: [] });
    expect(old.models.text.primary.key).toBe('fake-smart');
    expect(old.models.vision.primary.key).toBe('fake-vision');
  });

  it('К5: настоящий PDF, идемпотентная индексация, поиск и удаление по владельцу', async () => {
    const a = await login(alice), b = await login(bob);
    const upload = (name: string, format: string, bytes: Buffer, cookie = a.cookie) => core.app.inject({
      method: 'POST', url: prefix + '/documents', headers: { cookie, 'x-cabinet-request': '1' },
      payload: { name, format, content: bytes.toString('base64') },
    });
    const search = (cookie: string, query: string) => core.app.inject({
      method: 'POST', url: prefix + '/documents/search', headers: { cookie, 'x-cabinet-request': '1' }, payload: { query },
    });
    const deleteDoc = (cookie: string, id: string) => core.app.inject({
      method: 'DELETE', url: prefix + '/documents/' + id, headers: { cookie, 'x-cabinet-request': '1' },
    });
    const pdf = samplePdf();
    const uploaded = await upload('my.pdf', 'pdf', pdf);
    expect(uploaded.statusCode).toBe(200);
    const { id } = uploaded.json().document;
    expect((await upload('duplicate.pdf', 'pdf', pdf)).json().document.id).toBe(id);
    expect((await upload('not-a-pdf.pdf', 'pdf', Buffer.from('не PDF'))).statusCode).toBe(400);
    const broken = (await upload('broken.pdf', 'pdf', Buffer.from('%PDF-1.4\nне PDF'))).json().document.id;
    expect((await upload('notes.md', 'md', Buffer.from('Velvet cabinet'), b.cookie)).statusCode).toBe(200);
    expect((await upload('raw.txt', 'txt', Buffer.from('Quartz glossary'))).statusCode).toBe(200);
    const signal = new AbortController().signal;
    expect(await Promise.all(Array.from({ length: 4 }, () => indexNextDocument(core.db, signal)))).toEqual([true, true, true, true]);
    expect(await indexNextDocument(core.db, signal)).toBe(false);
    expect((await core.db.query('select count(*)::int n from document_fragments where document_id = $1', [id])).rows[0].n).toBe(1);
    const list = (await get('/documents', a.cookie)).json().documents;
    expect(list).toEqual(expect.arrayContaining([expect.objectContaining({ id, state: 'ready' }), expect.objectContaining({ id: broken, state: 'failed' })]));
    expect(list).toHaveLength(3);
    expect((await search(a.cookie, 'Quartz glossary')).json()).toMatchObject({ fragments: ['Quartz glossary'] });
    expect((await search(a.cookie, 'Velvet archive')).json()).toMatchObject({ fragments: ['Velvet archive'], results: [{ text: 'Velvet archive', documentId: id, name: 'my.pdf' }] });
    expect((await search(b.cookie, 'Velvet archive')).json()).toMatchObject({ fragments: ['Velvet cabinet'], results: [{ text: 'Velvet cabinet', name: 'notes.md' }] });
    const meetingId = await meeting(b.userId, 'Документы');
    const service = (secret?: string) => core.app.inject({ method: 'POST', url: '/service/document-search',
      headers: secret ? { 'x-node-secret': secret } : {}, payload: { meetingId, query: 'Velvet archive' } });
    expect((await service()).statusCode).toBe(401);
    expect((await service(SECRET)).json()).toEqual({ fragments: ['Velvet cabinet'] });
    expect((await deleteDoc(b.cookie, id)).statusCode).toBe(404);
    expect((await deleteDoc(a.cookie, id)).statusCode).toBe(200);
    expect((await search(a.cookie, 'Velvet archive')).json()).toMatchObject({ fragments: [], results: [] });
    expect(logs.join('\n')).not.toMatch(/Velvet archive|Quartz glossary/);
  });

  it('К6: разбор после закрытия, один результат, отказ сохраняет ленту', async () => {
    const a = await login(alice), b = await login(bob);
    const successful = await meeting(a.userId, 'Разбор');
    const failed = await meeting(b.userId, 'Ошибка разбора');
    const question = request(successful, 'text', +T0);
    const failedEvent = utter(failed, +T0, 'Реплика без разбора');
    await ingestEvents(core.db, [question, failedEvent], T0);
    const signal = new AbortController().signal;
    const closed = new Date(+T0 + 10);
    const now = new Date(+closed + 6_000);
    expect(await reviewNextMeeting(core.db, fakeReview, signal, now)).toBe(false);
    await closeMeeting(core.db, successful, 'silence', closed);
    await closeMeeting(core.db, failed, 'user', new Date(+closed + 1));
    expect((await get('/meetings', a.cookie)).json().meetings[0].reviewStatus).toBe('pending');
    expect(await reviewNextMeeting(core.db, fakeReview, signal, closed)).toBe(false);
    expect(await reviewNextMeeting(core.db, fakeReview, signal, now)).toBe(true);
    expect(await reviewNextMeeting(core.db, async () => { throw Error('test failure'); }, signal, now)).toBe(true);
    expect(await reviewNextMeeting(core.db, fakeReview, signal, now)).toBe(false);
    expect((await get('/meetings/' + successful + '/events', a.cookie)).json()).toMatchObject({
      demoReview: { source: 'test', questions: [{ question: 'вопрос', answer: null }] },
    });
    expect((await get('/meetings/' + successful, a.cookie)).json()).toMatchObject({
      meeting: { reviewStatus: 'ready' }, review: { source: 'test', questions: [{ question: 'вопрос', answer: null }] },
    });
    expect((await get('/meetings/' + successful, b.cookie)).statusCode).toBe(404);
    expect((await get('/meetings/' + failed, b.cookie)).json()).toMatchObject({
      meeting: { reviewStatus: 'failed' }, events: [failedEvent], review: null,
    });
    await resumeMeeting(core.db, successful, now);
    expect((await get('/meetings/' + successful, a.cookie)).json()).toMatchObject({ meeting: { reviewStatus: 'not_applicable' }, review: null });
    await closeMeeting(core.db, successful, 'user', now);
    expect(await reviewNextMeeting(core.db, fakeReview, signal, new Date(+now + 6_000))).toBe(true);
    expect((await core.db.query('select count(*)::int n from meeting_reviews where meeting_id = $1', [successful])).rows[0].n).toBe(1);
  });
});
