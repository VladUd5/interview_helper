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
      let preparedLetter;
      const submitted = [];
      const operations = [];
      const vacancies = ['12', '13'].map((id) => ({
        id, title: 'Инженер', company: 'Пример', url: 'https://hh.ru/vacancy/' + id,
      }));
      Object.assign(chrome, {
        permissions: { request: async () => true },
        tabs: {
          create: async () => ({id: 1}),
          update: async (_, options) => { if (options.url) href = options.url; },
          remove: async () => {},
          get: async () => ({url: href, status: 'complete'}),
        },
        scripting: {
          executeScript: async ({args: [{ kind, resumeId, letter, vacancy }]}) => {
            operations.push({kind, resumeId, id: vacancy?.id});
            if (kind === 'prepare' && href === 'https://hh.ru/applicant/vacancy_response?vacancyId=12') {
              preparedLetter = letter;
            }
            if (kind === 'submit') submitted.push({id: vacancy.id, resumeId, href});
            return [{result: kind === 'resumes' ? {
              status: 'ready',
              value: ['A', 'B'].map((id) => ({id, title: 'Резюме ' + id, resumeUrl: 'https://hh.ru/resume/' + id})),
            } : kind === 'search' || (kind === 'recommendations' && resumeId === 'B') ? {
              status: 'ready', value: vacancies,
            } : kind === 'prepare' && vacancy.id === '12' && letter ? {status: 'review', letterFilled: true}
              : kind === 'prepare' || kind === 'submit' || (kind === 'receipt' && vacancy.id === '12')
                ? {status: 'ready'} : {status: 'blocked'}}];
          },
        },
      });
      el('read-profile').click();
      await wait(() => !el('resume-chooser').hidden && !el('read-profile').disabled);
      el('profile-resume').value = 'B';
      el('recommendations').click();
      await wait(() => el('results').querySelectorAll('li').length === 2 && !el('read-profile').disabled);
      if (!el('start').disabled) throw new Error('Submission is enabled without a selected vacancy');
      if (!el('summary').textContent.includes('Резюме B')) throw new Error('Active resume is not visible');
      const choose = (id) => el('results').querySelector('input[value="' + id + '"]');
      choose('12').click();
      el('cover-letter').value = 'Письмо из панели';
      el('start').click();
      await wait(() => !el('read-profile').disabled);
      if (preparedLetter !== 'Письмо из панели' || !el('status').textContent.includes('Письмо заполнено')) {
        throw new Error('Panel did not pass the letter or show the review status');
      }
      el('read-profile').click();
      await wait(() => !el('resume-chooser').hidden && !el('read-profile').disabled);
      if (el('profile-resume').value !== 'A' || !el('start').disabled || !el('summary').hidden) {
        throw new Error('Previous campaign is still armed after profile refresh');
      }
      const file = new File([JSON.stringify({
        version: 1, companies: ['Пример'], vacancyTerms: ['Инженер'],
        resumeUrl: 'https://hh.ru/resume/B', letter: '', limit: 5,
      })], 'hh-campaign.json');
      const upload = new DataTransfer();
      upload.items.add(file);
      el('campaign-file').files = upload.files;
      el('campaign-file').dispatchEvent(new Event('change'));
      await wait(() => !el('preview').disabled);
      if (!el('start').disabled) throw new Error('Imported filters are armed before preview');
      el('preview').click();
      await wait(() => choose('13') && !el('preview').disabled);
      if (!el('summary').textContent.includes('Резюме B') || !el('start').disabled) {
        throw new Error('Preview did not show the imported resume or armed submission too early');
      }
      choose('13').click();
      const sentFrom = operations.length;
      el('start').click();
      await wait(() => el('status').textContent.includes('Ответ не подтверждён') && !el('preview').disabled);
      if (JSON.stringify(submitted) !== JSON.stringify([{
        id: '13', resumeId: 'B', href: 'https://hh.ru/applicant/vacancy_response?vacancyId=13',
      }]) || operations.slice(sentFrom).some(({kind}) => kind === 'search')) {
        throw new Error('Did not submit exactly the selected ID and resume without another search');
      }
      if (!el('start').disabled || el('history').hidden) throw new Error('An uncertain outcome must offer reconciliation, not resubmission');
      el('preview').click();
      await wait(() => !el('preview').disabled && el('results').textContent.includes('запись о предыдущей попытке'));
      if (choose('13') || submitted.length !== 1) throw new Error('Reserved vacancy is selectable after refreshing preview');
      choose('12').click();
      el('start').click();
      await wait(() => el('status').textContent.includes('HH подтвердил отклик.'));
      if (submitted.length !== 2 || submitted[1].id !== '12' || !el('history').hidden || !el('start').disabled) {
        throw new Error('Successful single submission did not update the outcome and disarm the button');
      }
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
  console.log('PASS exact vacancy selection, confirmed and unknown outcomes, and campaign isolation');
} finally {
  if (chrome.pid && chrome.exitCode === null) {
    chrome.kill();
    await stopped;
  }
  await rm(profile, { recursive: true, force: true });
}
