import { inspectHhPage } from './page.js';
import { matchesCampaign, parseCampaign } from './campaign.js';

const ORIGIN = 'https://hh.ru';
const PAGE_DEADLINE_MS = 25_000;
const RECEIPT_DEADLINE_MS = 10_000;
const POLL_INTERVAL_MS = 250;

function delay() {
  return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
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
      if (tab.status === 'complete' && !tab.pendingUrl && tab.url) {
        if (new URL(tab.url).origin !== ORIGIN) return { status: 'blocked' };
        const result = await inspect(request, signal);
        if (result?.status !== 'loading') return result ?? { status: 'blocked' };
      }
      await delay();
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
      if (vacancy.url !== ORIGIN + '/vacancy/' + vacancy.id || !/^[0-9]{1,30}$/.test(vacancy.id)) return false;
      await go(vacancy.url, signal);
      return (await read({ kind: 'receipt', vacancy }, signal)).status === 'ready';
    },
    async prepare(vacancy, campaign, signal) {
      prepared = undefined;
      // The campaign already matched the search card. Open HH's standalone
      // form by that exact vacancy ID, not via the detail page's changing UI.
      const formUrl = new URL('/applicant/vacancy_response', ORIGIN);
      formUrl.searchParams.set('vacancyId', vacancy.id);
      await go(formUrl.href, signal);
      let state = { vacancy, resumeId: new URL(campaign.resumeUrl).pathname.split('/').at(-1), letter: campaign.letter };
      let result = await read({ kind: 'prepare', ...state }, signal);
      if (result.status === 'verify-resume') {
        const profiles = await resumes(signal);
        const title = profiles.find((profile) => profile.id === state.resumeId)?.title;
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
