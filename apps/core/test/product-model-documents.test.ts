import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteDocument, findDocumentFragments, indexNextDocument, uploadDocument } from '../src/documents.js';
import { buildPinnedSnapshot } from '../src/snapshot.js';
import { findDesktopDocumentFragments } from '../src/desktop-documents.js';
import { openMeeting } from '../src/meetings.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { T0 } from './helpers/meetings.js';

const prefix = '/cabinet/api';
const csrf = { 'x-cabinet-request': '1' };
describe('FINAL-01: documents next-session retrieval invariants', () => {
  let core: Awaited<ReturnType<typeof startCoreApp>>;
  beforeEach(async () => { core = await startCoreApp(); });
  afterEach(async () => { await core?.stop(); });
  async function login(email: string) {
    await core.allow(email);
    await core.app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email } });
    const response = await core.app.inject({ method: 'POST', url: prefix + '/auth/confirm', headers: csrf, payload: { email, code: FIXED_CODE } });
    return response.json().user.id as string;
  }

  it('only ready owned fragments enter a next-session snapshot and deletion removes future retrieval', async () => {
    const ownerId = await login('documents-owner@example.test');
    const otherId = await login('documents-other@example.test');
    const content = Buffer.from('Asterion calibration dossier contains the unique phrase cobalt orchard protocol.');
    const owned = await uploadDocument(core.db, ownerId, { name: 'dossier.txt', format: 'txt', bytes: content });
    const other = await uploadDocument(core.db, otherId, { name: 'other.txt', format: 'txt', bytes: Buffer.from('cobalt orchard protocol private copy') });
    expect(owned.state).toBe('pending');
    expect(await findDocumentFragments(core.db, ownerId, 'cobalt orchard protocol')).toEqual([]);
    await indexNextDocument(core.db, new AbortController().signal);
    await indexNextDocument(core.db, new AbortController().signal);
    expect((await findDocumentFragments(core.db, ownerId, 'cobalt orchard protocol')).join(' ')).toContain('Asterion calibration dossier');
    expect((await findDocumentFragments(core.db, otherId, 'cobalt orchard protocol')).join(' ')).toContain('private copy');

    const meeting = await openMeeting(core.db, { userId: ownerId, title: 'Next session', now: T0 });
    const pinned = await buildPinnedSnapshot(core.db, ownerId, meeting.meetingId);
    expect(pinned.documents).toEqual(expect.arrayContaining([expect.objectContaining({ id: owned.id, state: 'ready', fragments: [expect.objectContaining({ text: expect.stringContaining('cobalt orchard protocol') })] })]));
    await core.db.query('update meetings set session_epoch=1, session_snapshot=$2::jsonb where id=$1', [meeting.meetingId, JSON.stringify(pinned)]);
    const search = (userId: string) => findDesktopDocumentFragments(core.db, { userId, meetingId: meeting.meetingId, query: 'cobalt orchard protocol' });
    expect(await search(ownerId)).toEqual(expect.arrayContaining([expect.objectContaining({ documentId: owned.id, documentName: 'dossier.txt' })]));
    expect(await search(otherId)).toEqual([]);

    expect(await deleteDocument(core.db, ownerId, owned.id)).toBe(true);
    expect(await findDocumentFragments(core.db, ownerId, 'cobalt orchard protocol')).toEqual([]);
    expect(await search(ownerId)).toEqual([]);
    const nextPinned = await buildPinnedSnapshot(core.db, ownerId, meeting.meetingId);
    expect(nextPinned.documents).not.toContainEqual(expect.objectContaining({ id: owned.id }));
    expect((await core.db.query('select count(*)::int n from document_fragments where document_id=$1', [owned.id])).rows[0].n).toBe(0);
    expect(await deleteDocument(core.db, ownerId, other.id)).toBe(false);
  });
});
