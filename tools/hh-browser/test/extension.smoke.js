/** Offline packaging and control-panel smoke. Requires a local Google Chrome. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'ia-hh-extension-'));
const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
  '--disable-component-update', '--no-first-run', '--no-default-browser-check',
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--enable-unsafe-extension-debugging', '--remote-debugging-pipe', '--user-data-dir=' + profile,
  'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

let id = 0;
let data = '';
let onPageLoaded;
const pending = new Map();
function send(method, params = {}, sessionId) {
  const request = { id: ++id, method, params, sessionId };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(request.id);
      reject(new Error('Chrome timed out: ' + method));
    }, 10_000);
    pending.set(request.id, (reply) => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(method + ': ' + reply.error.message));
      else resolve(reply.result);
    });
    chrome.stdio[3].write(JSON.stringify(request) + '\0');
  });
}
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', (chunk) => {
  data += chunk;
  let index;
  while ((index = data.indexOf('\0')) !== -1) {
    const message = JSON.parse(data.slice(0, index));
    data = data.slice(index + 1);
    if (message.method === 'Page.loadEventFired') onPageLoaded?.(message.sessionId);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
});
chrome.stdio[3].on('error', () => {});
const stopped = once(chrome, 'exit').catch(() => {});
try {
  const { id: extensionId } = await send('Extensions.loadUnpacked', { path: source });
  assert.match(extensionId, /^[a-p]{32}$/);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  const loaded = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Panel did not load')), 10_000);
    onPageLoaded = (loadedSession) => {
      if (loadedSession !== sessionId) return;
      clearTimeout(timeout);
      resolve();
    };
  });
  await send('Page.navigate', { url: `chrome-extension://${extensionId}/panel.html` }, sessionId);
  await loaded;
  const result = await send('Runtime.evaluate', {
    awaitPromise: true,
    returnByValue: true,
    expression: `(async () => {
      const el = (id) => document.getElementById(id);
      const wait = async (check) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (check()) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('Condition not met');
      };
      await wait(() => el('read-profile') && document.readyState === 'complete');
      let href = 'https://hh.ru/';
      let permitted = false;
      const opened = [];
      const storage = {};
      const operations = [];
      const vacancies = ['12', '13'].map((id) => ({
        id, title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/' + id,
      }));
      Object.assign(chrome, {
        permissions: { request: async () => permitted },
        storage: { local: {
          get: async (key) => key === null ? {...storage}
            : Object.hasOwn(storage, key) ? {[key]: storage[key]} : {},
          set: async (entries) => Object.assign(storage, entries),
        } },
        tabs: {
          create: async ({url, active}) => { if (active) opened.push(url); return {id: 1}; },
          update: async (_, options) => { if (options.url) href = options.url; },
          remove: async () => {},
          get: async () => ({url: href, status: 'complete'}),
        },
        scripting: {
          executeScript: async ({args: [{ kind, resumeId, letter, vacancy }]}) => {
            operations.push({kind, resumeId, id: vacancy?.id});
            if (kind === 'prepare' || kind === 'submit' || kind === 'open-letter') {
              throw new Error('Manual flow must not interact with an application form');
            }
            return [{result: kind === 'resumes' ? {
              status: 'ready',
              value: ['A', 'B'].map((id) => ({id, title: 'Резюме ' + id, resumeUrl: 'https://hh.ru/resume/' + id})),
            } : kind === 'search' || (kind === 'recommendations' && resumeId === 'B') ? {
              status: 'ready', value: vacancies,
            } : kind === 'receipt' ? {status: 'ready'} : {status: 'blocked'}}];
          },
        },
      });
      el('read-profile').click();
      await wait(() => el('status').textContent.includes('не предоставил'));
      if (opened.length) throw new Error('Permission denial opened a vacancy');
      permitted = true;
      const upload = new DataTransfer();
      upload.items.add(new File([JSON.stringify({
        version: 1, companies: ['Пример'], vacancyTerms: ['Инженер'],
        resumeUrl: 'https://hh.ru/resume/B', letter: 'Письмо из кабинета', limit: 1,
      })], 'hh-campaign.json'));
      el('campaign-file').files = upload.files;
      el('campaign-file').dispatchEvent(new Event('change'));
      await wait(() => !el('preview').disabled);
      if (!el('start').disabled) throw new Error('Handoff enabled before selection');
      const choose = (id) => el('results').querySelector('input[value="' + id + '"]');
      el('preview').click();
      el('stop').click();
      await wait(() => !el('preview').disabled);
      if (opened.length || Object.keys(storage).length) throw new Error('Cancel created a handoff');
      el('preview').click();
      await wait(() => choose('12') && !el('preview').disabled);
      if (choose('13')) throw new Error('Campaign candidate limit was not applied');
      choose('12').click();
      if (!el('summary').textContent.includes('Резюме B') || el('cover-letter').value !== 'Письмо из кабинета') {
        throw new Error('Resume and letter are not available for manual review');
      }
      el('start').click();
      await wait(() => el('manual-history').querySelector('li'));
      if (JSON.stringify(opened) !== JSON.stringify(['https://hh.ru/vacancy/12'])) throw new Error('Wrong vacancy handoff');
      const row = el('manual-history').querySelector('li');
      if (!row.textContent.includes('не подтверждён')) throw new Error('Tab opening was claimed as success');
      row.querySelector('button').click();
      await wait(() => row !== el('manual-history').querySelector('li') && el('manual-history').textContent.includes('Отмечено вами'));
      el('manual-history').querySelectorAll('button')[1].click();
      await wait(() => el('manual-history').textContent.includes('HH подтвердил'));
      if (!Object.values(storage).some((record) => record.manual && record.confirmed)) throw new Error('Outcomes were not persisted separately');
      if (operations.some(({kind}) => ['prepare', 'open-letter', 'submit'].includes(kind))) throw new Error('Unexpected application action');
      el('read-profile').click();
      await wait(() => !el('resume-chooser').hidden && !el('read-profile').disabled);
      const nextUpload = new DataTransfer();
      nextUpload.items.add(new File([JSON.stringify({
        version: 1, companies: ['Пример'], vacancyTerms: ['Инженер'],
        resumeUrl: 'https://hh.ru/resume/A', letter: 'Письмо только для импортированной подборки', limit: 1,
      })], 'hh-campaign.json'));
      el('campaign-file').files = nextUpload.files;
      el('campaign-file').dispatchEvent(new Event('change'));
      await wait(() => !el('preview').disabled);
      if (!el('cover-letter').value) throw new Error('The imported letter was not shown');
      el('profile-resume').value = 'B';
      el('recommendations').click();
      await wait(() => !el('recommendations').disabled && el('summary').textContent.includes('Резюме B'));
      if (el('cover-letter').value) throw new Error('The imported letter carried over to a different campaign');
      return 'PASS';
    })()`,
  }, sessionId);
  assert.equal(result.exceptionDetails?.exception?.description, undefined);
  assert.equal(result.result.value, 'PASS');
  console.log('PASS manual vacancy handoff, separate outcomes, and campaign isolation');
} finally {
  if (chrome.pid && chrome.exitCode === null) {
    chrome.kill();
    await stopped;
  }
  await rm(profile, { recursive: true, force: true });
}
