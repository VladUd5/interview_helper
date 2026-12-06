// Pure campaign policy. All browser interaction and persistence are injected.
const MAX_ITEMS = 20;
const MAX_FILTER_LENGTH = 120;
export const MAX_LETTER_LENGTH = 4000;
const CAMPAIGN_FIELDS = ['version', 'companies', 'vacancyTerms', 'resumeUrl', 'letter', 'limit'];
// Negative any-character lookahead is an absolute end anchor (unlike $, which
// also accepts a final newline in JavaScript).
const RESUME_URL = /^https:\/\/hh\.ru\/resume\/[A-Za-z0-9]{1,128}(?![\s\S])/;
const NUMERIC_ID = /^[0-9]+(?![\s\S])/;

function normalize(value) {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

function invalid(field) {
  // Field names are fixed by this module; no user input belongs in errors.
  throw new TypeError(`Invalid campaign field ${field}`);
}

function parseList(value, field) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEMS) invalid(field);
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (typeof item !== 'string') invalid(field);
    const normalized = normalize(item);
    if (!normalized || normalized.length > MAX_FILTER_LENGTH) invalid(field);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

/** Validate an untrusted configuration and return a detached normalized copy. */
export function parseCampaign(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) invalid('shape');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== CAMPAIGN_FIELDS.length || keys.some((key) => !CAMPAIGN_FIELDS.includes(key))) invalid('shape');
  if (input.version !== 1) invalid('version');
  const companies = parseList(input.companies, 'companies');
  const vacancyTerms = parseList(input.vacancyTerms, 'vacancyTerms');
  // Check the original string, not URL(), which silently normalizes ports and paths.
  if (typeof input.resumeUrl !== 'string' || !RESUME_URL.test(input.resumeUrl)) invalid('resumeUrl');
  if (typeof input.letter !== 'string' || input.letter.length > MAX_LETTER_LENGTH) invalid('letter');
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_ITEMS) invalid('limit');
  return { version: 1, companies, vacancyTerms, resumeUrl: input.resumeUrl, letter: input.letter, limit: input.limit };
}

/** Accept only canonical vacancies matching an exact employer and one title phrase. */
export function matchesCampaign(campaign, vacancy) {
  if (vacancy === null || typeof vacancy !== 'object'
    || typeof vacancy.id !== 'string' || !NUMERIC_ID.test(vacancy.id)
    || vacancy.url !== `https://hh.ru/vacancy/${vacancy.id}`
    || typeof vacancy.company !== 'string' || typeof vacancy.title !== 'string') return false;
  const company = normalize(vacancy.company).toLowerCase();
  const title = normalize(vacancy.title).toLowerCase();
  return campaign.companies.some((item) => normalize(item).toLowerCase() === company)
    && campaign.vacancyTerms.some((item) => title.includes(normalize(item).toLowerCase()));
}

/**
 * Run sequentially, reserving durably before a single submission attempt.
 * A reservation is never removed, including on cancellation or an unknown outcome.
 * Search/preparation/storage failures fail closed; submission failures are unknown.
 */
export async function runCampaign({ campaign: input, adapter, ledger, signal, onProgress, mode }) {
  const campaign = parseCampaign(input);
  if (!['preview', 'manual-preview', 'submit'].includes(mode)) throw new TypeError('Invalid campaign mode');
  if (!adapter || typeof adapter.search !== 'function'
    || (mode === 'submit' && (typeof adapter.prepare !== 'function' || typeof adapter.submit !== 'function'))
    || !ledger || typeof ledger.has !== 'function'
    || (mode === 'submit' && typeof ledger.reserve !== 'function')
    || (onProgress !== undefined && typeof onProgress !== 'function')) throw new TypeError('Invalid campaign dependencies');

  let matched = 0;
  let submitted = 0;
  let selectable = 0;
  const seen = new Set();
  const result = (reason) => ({ matched, submitted, reason });
  const cancelled = () => signal?.aborted === true;
  const report = async (vacancy, status) => {
    try {
      await onProgress?.({ id: vacancy.id, title: vacancy.title, company: vacancy.company, status });
    } catch {
      // Reporting cannot invalidate or retry a completed submission.
    }
  };

  for (const term of campaign.vacancyTerms) {
    if (cancelled()) return result('cancelled');
    let vacancies;
    try {
      vacancies = await adapter.search(term, signal);
    } catch {
      return result(cancelled() ? 'cancelled' : 'blocked');
    }
    if (cancelled()) return result('cancelled');
    if (!Array.isArray(vacancies)) return result('blocked');

    for (const candidate of vacancies) {
      if (cancelled()) return result('cancelled');
      if (!matchesCampaign(campaign, candidate) || seen.has(candidate.id)) continue;
      // Capture only public vacancy fields before yielding to injected callbacks.
      const vacancy = { id: candidate.id, title: candidate.title, company: candidate.company, url: candidate.url };
      seen.add(vacancy.id);
      matched += 1;

      let exists;
      try {
        exists = await ledger.has(vacancy.id);
      } catch {
        await report(vacancy, 'blocked');
        return result(cancelled() ? 'cancelled' : 'blocked');
      }
      if (cancelled()) return result('cancelled');
      if (exists !== false) {
        // Treat non-boolean storage results as blocked, not permission to submit.
        if (exists !== true) {
          await report(vacancy, 'blocked');
          return result('blocked');
        }
        await report(vacancy, 'reserved');
        continue;
      }
      await report(vacancy, 'match');
      if (cancelled()) return result('cancelled');
      if (mode === 'manual-preview' && ++selectable >= campaign.limit) return result('preview-limit');
      if (mode !== 'submit') continue;

      let prepared;
      try {
        prepared = await adapter.prepare(vacancy, campaign, signal);
      } catch {
        if (cancelled()) return result('cancelled');
        await report(vacancy, 'blocked');
        return result('blocked');
      }
      if (cancelled()) return result('cancelled');
      if (prepared === 'skip') {
        await report(vacancy, 'form-unrecognized');
        continue;
      }
      if (prepared === 'questions-required') {
        await report(vacancy, prepared);
        continue;
      }
      if (prepared === 'review' || prepared === 'review-letter') {
        await report(vacancy, prepared);
        return result(prepared);
      }
      if (prepared !== 'ready') {
        await report(vacancy, 'blocked');
        return result('blocked');
      }

      let reserved;
      try {
        // The cancellation check above is immediately before this durable write.
        reserved = await ledger.reserve(vacancy.id);
      } catch {
        await report(vacancy, 'blocked');
        return result(cancelled() ? 'cancelled' : 'blocked');
      }
      if (cancelled()) return result('cancelled');
      if (reserved === false) {
        await report(vacancy, 'reserved');
        continue;
      }
      if (reserved !== true) {
        await report(vacancy, 'blocked');
        return result('blocked');
      }

      let outcome;
      try {
        // No await between the final cancellation check and the attempt.
        if (cancelled()) return result('cancelled');
        outcome = await adapter.submit(vacancy, signal);
      } catch {
        outcome = 'unknown';
      }
      if (cancelled() || outcome !== 'submitted') {
        await report(vacancy, 'unknown');
        return result('unknown');
      }
      submitted += 1;
      await report(vacancy, 'submitted');
      if (submitted >= campaign.limit) return result('limit');
    }
  }
  return result(cancelled() ? 'cancelled' : 'finished');
}
