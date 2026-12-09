import { inspectHhPage } from './page.js';
import { matchesCampaign, parseCampaign } from './campaign.js';

const ORIGIN = 'https://hh.ru';
const PAGE_DEADLINE_MS = 25_000;
const RECEIPT_DEADLINE_MS = 10_000;
const POLL_INTERVAL_MS = 250;

function delay(signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, POLL_INTERVAL_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseHhUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.origin === ORIGIN ? parsed : null;
  } catch {
    return null;
  }
}

function isExactReceiptUrl(tabUrl, vacancyId) {
  const parsed = parseHhUrl(tabUrl);
  if (!parsed) return false;
  if (parsed.pathname === '/vacancy/' + vacancyId) return true;
  if (parsed.pathname === '/applicant/vacancy_response') {
    const entries = [...parsed.searchParams];
    return entries.length === 1 && entries[0][0] === 'vacancyId' && entries[0][1] === vacancyId;
  }
  return false;
}

export function createBrowserAdapter(tabId, extension = chrome) {
  let prepared;

  async function go(url, signal) {
    signal.throwIfAborted();
    if (new URL(url).origin !== ORIGIN) throw new Error('Unexpected site');
    await extension.tabs.update(tabId, { url });
  }

  async function inspect(request, signal) {
    signal.throwIfAborted();
    const [frame] = await extension.scripting.executeScript({
      target: { tabId },
      func: inspectHhPage,
      args: [request],
    });
    return frame?.result;
  }

  async function read(request, signal) {
    const timeout = request.kind === 'receipt' ? RECEIPT_DEADLINE_MS : PAGE_DEADLINE_MS;
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      const tab = await extension.tabs.get(tabId);
      if (tab?.status === 'complete' && !tab.pendingUrl && tab.url) {
        if (!parseHhUrl(tab.url)) return { status: 'blocked' };
        const result = await inspect(request, signal);
        if (result?.status !== 'loading') return result ?? { status: 'blocked' };
      }
      await delay(signal);
    }
    return { status: 'blocked' };
  }

  async function resumes(signal) {
    await go(ORIGIN + '/applicant/resumes', signal);
    const result = await read({ kind: 'resumes' }, signal);
    if (result.status !== 'ready' || !Array.isArray(result.value)) throw new Error('Profile unavailable');
    return result.value;
  }

  return {
    resumes,
    async recommendations(resumeId, signal) {
      const url = new URL('/search/vacancy', ORIGIN);
      url.searchParams.set('resume', resumeId);
      await go(url.href, signal);
      const result = await read({ kind: 'recommendations', resumeId }, signal);
      if (result.status !== 'ready' || !Array.isArray(result.value)) throw new Error('Recommendations unavailable');
      return result.value;
    },
    async search(term, signal) {
      prepared = undefined;
      const url = new URL('/search/vacancy', ORIGIN);
      url.searchParams.set('text', term);
      await go(url.href, signal);
      const result = await read({ kind: 'search', term }, signal);
      if (result.status !== 'ready' || !Array.isArray(result.value)) throw new Error('Search unavailable');
      return result.value;
    },
    async verifyReceipt(vacancy, signal) {
      if (!vacancy || vacancy.url !== ORIGIN + '/vacancy/' + vacancy.id || !/^[0-9]{1,30}$/.test(vacancy.id)) return false;
      await go(vacancy.url, signal);
      const result = await read({ kind: 'receipt', vacancy }, signal);
      if (result.status !== 'ready') return false;
      signal.throwIfAborted();
      const tab = await extension.tabs.get(tabId);
      return isExactReceiptUrl(tab?.url, vacancy.id);
    },
    async prepare(vacancy, campaign, signal, options = {}) {
      prepared = undefined;
      const fillOnly = options?.fillOnly === true;
      let parsedCampaign;
      try {
        parsedCampaign = parseCampaign(campaign);
      } catch {
        return fillOnly ? { status: 'invalid', resumeVerified: false, letterFilled: false } : 'skip';
      }
      if (!matchesCampaign(parsedCampaign, vacancy)) {
        return fillOnly ? { status: 'invalid', resumeVerified: false, letterFilled: false } : 'skip';
      }
      const resumeId = new URL(parsedCampaign.resumeUrl).pathname.split('/').at(-1);
      if (!resumeId || !/^[A-Za-z0-9]{1,128}$/.test(resumeId)) {
        return fillOnly ? { status: 'invalid', resumeVerified: false, letterFilled: false } : 'skip';
      }
      // The campaign already matched the search card. Open HH's standalone
      // form by that exact vacancy ID, not via the detail page's changing UI.
      const formUrl = new URL('/applicant/vacancy_response', ORIGIN);
      formUrl.searchParams.set('vacancyId', vacancy.id);
      await go(formUrl.href, signal);
      let state = {
        vacancy,
        resumeId,
        letter: parsedCampaign.letter,
        ...(fillOnly ? { fillOnly: true } : {}),
      };
      let result = await read({ kind: 'prepare', ...state }, signal);
      if (result.status === 'verify-resume') {
        let profiles;
        try {
          profiles = await resumes(signal);
        } catch {
          if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
          return fillOnly ? { status: 'blocked', resumeVerified: false, letterFilled: false } : 'blocked';
        }
        const matchingProfiles = profiles.filter((profile) => profile.id === state.resumeId);
        const title = matchingProfiles.length === 1 ? matchingProfiles[0].title : null;
        const resumeTitle = title && profiles.filter((profile) => profile.title === title).length === 1 ? title : null;
        state = { ...state, resumeTitle };
        await go(formUrl.href, signal);
        result = await read({ kind: 'prepare', ...state }, signal);
      }
      if (result.status === 'letter-editor') {
        const opened = await inspect({ kind: 'open-letter', ...state }, signal);
        result = opened?.status === 'loading'
          ? await read({ kind: 'prepare', ...state, letterOpened: true }, signal)
          : opened ?? { status: 'blocked' };
      }
      if (fillOnly) {
        // Fill-only handoff NEVER arms submit state.
        await extension.tabs.update(tabId, { active: true }).catch(() => {});
        return {
          status: typeof result?.status === 'string' ? result.status : 'blocked',
          resumeVerified: result?.resumeVerified === true,
          letterFilled: result?.letterFilled === true,
        };
      }
      if (result.status === 'ready') prepared = state;
      if (result.status === 'review') {
        await extension.tabs.update(tabId, { active: true });
        return result.letterFilled === true ? 'review-letter' : 'review';
      }
      return result.status;
    },
    async submit(vacancy, signal) {
      const state = prepared;
      prepared = undefined;
      if (!state || state.vacancy.id !== vacancy.id) return 'unknown';
      // This call is never retried, including when navigation races with script completion.
      const attempt = await inspect({ kind: 'submit', ...state }, signal);
      if (attempt?.status !== 'ready') return 'unknown';
      const receipt = await read({ kind: 'receipt', vacancy }, signal);
      return receipt.status === 'ready' ? 'submitted' : 'unknown';
    },
  };
}

export function campaignFromRecommendations(resumeUrl, vacancies) {
  const candidates = vacancies.filter(({ title, company }) =>
    typeof title === 'string' && title.length > 0 && title.length <= 120
    && typeof company === 'string' && company.length > 0 && company.length <= 120).slice(0, 20);
  if (!candidates.length) return undefined;
  const campaign = parseCampaign({
    version: 1,
    companies: candidates.map(({ company }) => company),
    vacancyTerms: candidates.map(({ title }) => title),
    resumeUrl,
    letter: '',
    limit: 5,
  });
  return { campaign, candidates: candidates.filter((vacancy) => matchesCampaign(campaign, vacancy)) };
}

export function createLedger(storage) {
  const keyFor = (id) => 'reservation:' + id;
  return {
    async has(id) {
      const key = keyFor(id);
      return Object.hasOwn(await storage.get(key), key);
    },
    async reserve(id) {
      // The panel holds a Web Lock for the campaign, shared by all panels in
      // this extension origin. Write before returning permission to submit.
      const key = keyFor(id);
      if (Object.hasOwn(await storage.get(key), key)) return false;
      await storage.set({ [key]: true });
      return true;
    },
  };
}
