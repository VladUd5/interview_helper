/**
 * Conservative DOM-only fixture contract, not a verified adapter for live HH.
 * Keep every dependency inside this function: Chrome serializes executeScript's
 * func without its module scope. Never inspect session state or token values.
 * A ready submit means dispatch was attempted, NOT that HH accepted an answer.
 * The caller must durably prevent retries and separately inspect the receipt.
 */
export function inspectHhPage(request, page = document, href = location.href) {
  const ORIGIN = 'https://hh.ru';
  const RESPONSE_PATH = '/applicant/vacancy_response';
  const MAX_CARDS = 100;
  const MAX_RESUMES = 20;
  const MAX_TEXT = 500;
  const skip = () => ({ status: 'skip' });
  const blocked = () => ({ status: 'blocked' });
  const loading = () => ({ status: 'loading' });
  const ready = () => ({ status: 'ready' });
  const normalize = (value) => value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  const numericId = (value) => typeof value === 'string' && /^[0-9]{1,30}(?![\s\S])/.test(value);
  const resumeId = (value) => typeof value === 'string' && /^[A-Za-z0-9]{1,128}(?![\s\S])/.test(value);
  const url = (value) => {
    try {
      const parsed = new URL(value, ORIGIN);
      if (parsed.origin !== ORIGIN || parsed.username || parsed.password || parsed.hash) return null;
      return parsed;
    } catch {
      return null;
    }
  };
  const visible = (element) => {
    if (!element?.isConnected || !element.getClientRects().length) return false;
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.hidden || ancestor.inert || ancestor.getAttribute('aria-hidden') === 'true') return false;
      const style = page.defaultView.getComputedStyle(ancestor);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const text = (element) => {
    if (!visible(element)) return null;
    // innerText excludes hidden descendants; never read whole-page text.
    const value = element.innerText;
    return typeof value === 'string' && value.length <= MAX_TEXT ? normalize(value) : null;
  };
  const uniqueVisible = (selector, root = page) => {
    const elements = [...root.querySelectorAll(selector)].filter(visible);
    return elements.length === 1 ? elements[0] : null;
  };
  const matchesVacancy = (vacancy) => vacancy && numericId(vacancy.id)
    && vacancy.url === `${ORIGIN}/vacancy/${vacancy.id}`
    && typeof vacancy.title === 'string' && vacancy.title.length > 0 && vacancy.title.length <= MAX_TEXT
    && typeof vacancy.company === 'string' && vacancy.company.length > 0 && vacancy.company.length <= MAX_TEXT;
  const responseUrl = (candidate, id, requireId) => {
    const parsed = url(candidate);
    if (!parsed || parsed.pathname !== RESPONSE_PATH) return null;
    const entries = [...parsed.searchParams];
    if (entries.some(([key, value]) => key !== 'vacancyId' || value !== id)
      || entries.length > 1 || (requireId && entries.length !== 1)) return null;
    return parsed;
  };
  const safeReadQuery = (parsed, primary) => {
    const seen = new Set();
    for (const [key, value] of parsed.searchParams) {
      if (seen.has(key)) return false;
      seen.add(key);
      if (key === primary) continue;
      if (!['from', 'hhtmFrom'].includes(key) || !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(value)) return false;
    }
    return !primary || seen.has(primary);
  };
  const recommendationId = (link) => {
    const parsed = url(link.getAttribute('href'));
    if (!parsed || parsed.pathname !== '/search/vacancy' || !safeReadQuery(parsed, 'resume')) return null;
    const id = parsed.searchParams.get('resume');
    return resumeId(id) ? id : null;
  };

  if (!request || typeof request !== 'object' || !page?.defaultView || typeof href !== 'string') return blocked();
  const current = url(href);
  // A supplied URL must itself be absolute; do not treat other protocols or
  // relative fixture locations as an authorized HH page.
  if (!current || !href.startsWith(`${ORIGIN}/`)) return blocked();
  if (/^\/(?:account\/login|account\/signup|applicant\/login|captcha|checkcaptcha)(?:\/|$)/i.test(current.pathname)
    || [...page.querySelectorAll('input[type="password"], [data-qa="account-login"], [data-qa*="captcha"], iframe[src*="captcha"], [data-sitekey]')].some(visible)) return blocked();

  if (request.kind === 'resumes') {
    if (!['/applicant/resumes', '/applicant/profile/me'].includes(current.pathname)
      || !safeReadQuery(current, null)) return blocked();
    // Read only the public title marker and visible, explicitly labeled links
    // to a resume's vacancy selection. Never read the surrounding card text.
    const candidates = [...page.querySelectorAll('a[href*="/search/vacancy?"]')].filter(visible);
    const resumes = [];
    const seen = new Set();
    for (const link of candidates) {
      const id = recommendationId(link);
      const count = text(link);
      if (!id || seen.has(id) || !count || !/^[0-9][0-9 ]{0,15} ваканс(?:ия|ии|ий)$/u.test(count)) continue;
      let title = null;
      // The nearest common ancestor must describe only this resume. Do not
      // borrow a title from a sibling card or a document-wide wrapper.
      for (let card = link.parentElement, depth = 0;
        card && card !== page.body && card !== page.documentElement && depth < 8;
        card = card.parentElement, depth += 1) {
        const titles = [...card.querySelectorAll('[data-qa="resume-title"]')].filter(visible);
        if (!titles.length) continue;
        const otherResume = [...card.querySelectorAll('a[href*="/search/vacancy?"]')]
          .filter(visible).some((candidate) => {
            const candidateId = recommendationId(candidate);
            return candidateId && candidateId !== id;
          });
        if (titles.length === 1 && !otherResume) title = text(titles[0]);
        break;
      }
      seen.add(id);
      resumes.push({ id, title: title || `Резюме ${resumes.length + 1} · ${count}`, resumeUrl: `${ORIGIN}/resume/${id}` });
      if (resumes.length >= MAX_RESUMES) break;
    }
    return resumes.length ? { status: 'ready', value: resumes } : loading();
  }

  if (request.kind === 'search' || request.kind === 'recommendations') {
    if (request.kind === 'search' && (typeof request.term !== 'string' || !request.term || request.term.length > 120
      || current.pathname !== '/search/vacancy' || current.searchParams.getAll('text').length !== 1
      || current.searchParams.get('text') !== request.term
      || [...current.searchParams.keys()].some((key) => key !== 'text'))) return blocked();
    if (request.kind === 'recommendations' && (!resumeId(request.resumeId)
      || current.pathname !== '/search/vacancy' || !safeReadQuery(current, 'resume')
      || current.searchParams.get('resume') !== request.resumeId)) return blocked();
    const cards = [...page.querySelectorAll('[data-qa="vacancy-serp__vacancy"]')].filter(visible);
    if (!cards.length) {
      return uniqueVisible('[data-qa="vacancy-serp__no-found"]')
        ? { status: 'ready', value: [] } : loading();
    }
    const vacancies = [];
    const seen = new Set();
    for (const card of cards.slice(0, MAX_CARDS)) {
      const link = uniqueVisible('a:is([data-qa="serp-item__title"], [data-qa="vacancy-serp__vacancy-title"])[href]', card);
      const destination = link && url(link.getAttribute('href'));
      const id = destination?.pathname.match(/^\/vacancy\/([0-9]{1,30})$/)?.[1];
      const title = text(link);
      const company = text(uniqueVisible('[data-qa="vacancy-serp__vacancy-employer"]', card));
      if (!id || !title || !company || seen.has(id)) continue;
      seen.add(id);
      vacancies.push({ id, title, company, url: `${ORIGIN}/vacancy/${id}` });
    }
    return { status: 'ready', value: vacancies };
  }

  const vacancy = request.vacancy;
  if (!matchesVacancy(vacancy)) return skip();
  const onVacancy = current.pathname === `/vacancy/${vacancy.id}`;
  const onResponse = responseUrl(href, vacancy.id, true) !== null;

  if (request.kind === 'receipt') {
    if (!onVacancy && !onResponse) return loading();
    if (page.querySelector('base[href], base[target]')) return blocked();
    const untrustedReceiptContainer = (element) => Boolean(
      element.closest('[data-qa="vacancy-description"], [data-qa="vacancy-company-description"], form, textarea, input, [contenteditable]'),
    );
    const marker = uniqueVisible('[data-qa="vacancy-response-success"]');
    if (marker && !untrustedReceiptContainer(marker)
      && /^(?:Вы откликнулись|Отклик отправлен|Ваш отклик отправлен)[.!]?$/iu.test(text(marker) || '')) {
      return ready();
    }
    if (!onVacancy) return loading();
    const main = uniqueVisible('main, [role="main"]');
    if (!main) return loading();
    const buttons = [...main.querySelectorAll('button, [role="button"]')]
      .filter((element) => !untrustedReceiptContainer(element) && !element.matches(':disabled, [aria-disabled="true"]'))
      .map(text);
    const applied = [...main.querySelectorAll('span, div, p, [role="status"]')]
      .some((element) => !untrustedReceiptContainer(element) && text(element) === 'Вы откликнулись');
    return applied && buttons.includes('Отклик другим резюме') && buttons.includes('Чат') ? ready() : loading();
  }
  if (!['prepare', 'open-letter', 'submit'].includes(request.kind) || !onResponse
    || !resumeId(request.resumeId)
    || typeof request.letter !== 'string' || request.letter.length > 4000) return skip();

  const heading = [...page.querySelectorAll('h1, h2, [role="heading"]')]
    .find((candidate) => text(candidate) === 'Отклик на вакансию');
  const main = heading?.closest('main, [role="main"]');
  const form = uniqueVisible('form', main || page);
  if (!form) return loading();
  const view = page.defaultView;
  const setLetter = Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, 'value')?.set;
  const hasNativeResume = form.querySelector('select[name="resumeId"]');
  const customQuestions = [...page.querySelectorAll('[data-qa="vacancy-response-question"], [data-qa="vacancy-response-test"]')]
    .some(visible);
  if (customQuestions) {
    return request.kind === 'prepare' ? { status: 'questions-required' } : skip();
  }
  if (heading && !hasNativeResume && !page.querySelector('base')) {
    const buttons = [...form.querySelectorAll('button, [role="button"]')].filter(visible);
    const submitters = buttons.filter((button) => button.tagName === 'BUTTON' && button.type === 'submit'
      && button.form === form && /^(?:Откликнуться|Отправить отклик)$/u.test(text(button) || ''));
    const letterToggles = buttons.filter((button) => text(button) === 'Сопроводительное письмо Добавить');
    const pickers = buttons.filter((button) => !submitters.includes(button) && !letterToggles.includes(button));
    const [submitter] = submitters;
    const target = form.getAttribute('target');
    const action = form.getAttribute('action');
    const resumeLabel = [...form.querySelectorAll('label, p, span, div')]
      .some((label) => text(label) === 'Резюме для отклика');
    const safeWidgetForm = main && resumeLabel
      && submitters.length === 1 && pickers.length === 1 && letterToggles.length <= 1
      && !submitter.matches(':disabled, [aria-disabled="true"]')
      && (!target || target === '_self') && (!action || responseUrl(action, vacancy.id, true))
      && !form.querySelector('input:not([type="hidden"]), select, [contenteditable], [role="textbox"], [role="checkbox"], [role="radio"]')
      && !['formaction', 'formmethod', 'formtarget', 'formenctype', 'formnovalidate']
        .some((attribute) => submitter.hasAttribute(attribute));
    if (request.kind === 'prepare' && request.fillOnly === true) {
      if (!safeWidgetForm) return skip();
      if (request.resumeTitle === undefined) return { status: 'verify-resume' };
      if (typeof request.resumeTitle !== 'string' || !request.resumeTitle) return { status: 'resume-ambiguous' };
      if (pickers[0].matches(':disabled, [aria-disabled="true"], [aria-expanded="true"]')
        || text(pickers[0]) !== request.resumeTitle) {
        return { status: 'resume-mismatch' };
      }
      const editors = [...form.querySelectorAll('textarea')].filter(visible);
      const editor = editors[0];
      const label = editor && [...editor.labels].map(text).join(' ');
      const isLetterEditor = editor && (editor.name === 'letter' || /сопроводительное письмо/iu.test(label)
        || /сопроводительное письмо/iu.test(editor.getAttribute('aria-label') || '')
        || request.letterOpened === true);
      if (!request.letter.length) {
        if (editors.length > 1 || (editors.length === 1 && !isLetterEditor)) return skip();
        return { status: 'prepared', resumeVerified: true, letterFilled: false };
      }
      if (editors.length === 1 && isLetterEditor && setLetter && !editor.matches(':disabled, [readonly]')) {
        if (editor.maxLength >= 0 && request.letter.length > editor.maxLength) {
          return { status: 'letter-too-long' };
        }
        setLetter.call(editor, request.letter);
        editor.dispatchEvent(new view.Event('input', { bubbles: true }));
        return editor.value === request.letter
          ? { status: 'prepared', resumeVerified: true, letterFilled: true }
          : { status: 'review', resumeVerified: true, letterFilled: false };
      }
      const toggles = [...form.querySelectorAll('button[type="button"]')].filter((button) =>
        !button.matches(':disabled, [aria-disabled="true"]') && text(button) === 'Сопроводительное письмо Добавить');
      if (editors.length === 0 && toggles.length === 1 && !request.letterOpened) {
        return { status: 'letter-editor' };
      }
      if (request.letterOpened && editors.length === 0) return loading();
      return skip();
    }
    const simpleWidget = safeWidgetForm && !request.letter.trim() && !form.querySelector('textarea');
    if (simpleWidget) {
      if (request.kind === 'prepare' && request.resumeTitle === undefined) return { status: 'verify-resume' };
      if (typeof request.resumeTitle === 'string' && request.resumeTitle
        && !pickers[0].matches(':disabled, [aria-disabled="true"], [aria-expanded="true"]')
        && text(pickers[0]) === request.resumeTitle) {
        if (request.kind === 'prepare') return ready();
        if (request.kind === 'submit') {
          submitter.click();
          return ready();
        }
      }
    }
    // Do not guess the resume or submit a widget with unrecognized controls.
    if (request.kind === 'submit') return skip();
    if (!request.letter.trim()) return { status: 'review', letterFilled: false };
    const editors = [...form.querySelectorAll('textarea')].filter(visible);
    const editor = editors[0];
    const label = editor && [...editor.labels].map(text).join(' ');
    const isLetterEditor = editor && (editor.name === 'letter' || /сопроводительное письмо/iu.test(label)
      || /сопроводительное письмо/iu.test(editor.getAttribute('aria-label') || '')
      || request.letterOpened === true);
    if (request.kind === 'prepare' && editors.length === 1 && isLetterEditor && setLetter
      && !editor.matches(':disabled, [readonly]') && (editor.maxLength < 0 || request.letter.length <= editor.maxLength)) {
      setLetter.call(editor, request.letter);
      editor.dispatchEvent(new view.Event('input', { bubbles: true }));
      return { status: 'review', letterFilled: editor.value === request.letter };
    }
    const toggles = [...form.querySelectorAll('button[type="button"]')].filter((button) =>
      !button.matches(':disabled, [aria-disabled="true"]') && text(button) === 'Сопроводительное письмо Добавить');
    if (editors.length === 0 && toggles.length === 1 && !request.letterOpened) {
      if (request.kind === 'prepare') return { status: 'letter-editor' };
      toggles[0].click();
      return loading();
    }
    if (request.kind === 'prepare' && request.letterOpened && editors.length === 0) return loading();
    return { status: 'review', letterFilled: false };
  }
  if (request.kind === 'open-letter') return skip();
  // A base URL or target changes native form navigation even when the action
  // attribute appears relative and safe. Never modify it to force submission.
  if (page.querySelector('base[href], base[target]')
    || form.querySelector('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"]')
    || form.getAttribute('method')?.toLowerCase() !== 'post'
    || !responseUrl(form.getAttribute('action') || '', vacancy.id, false)
    || !form.hasAttribute('action')
    || (form.getAttribute('target') && form.getAttribute('target') !== '_self')
    || (form.getAttribute('enctype') && form.getAttribute('enctype').toLowerCase() !== 'application/x-www-form-urlencoded')
    || form.noValidate) return skip();

  const controls = [...form.elements];
  const byName = (name) => controls.filter((control) => control.getAttribute('name') === name);
  const [vacancyInput] = byName('vacancyId');
  const [resume] = byName('resumeId');
  const [letter] = byName('letter');
  if (byName('vacancyId').length !== 1 || vacancyInput.tagName !== 'INPUT' || vacancyInput.type !== 'hidden'
    || vacancyInput.disabled || vacancyInput.value !== vacancy.id
    || byName('resumeId').length !== 1 || resume.tagName !== 'SELECT' || resume.multiple || resume.disabled || !visible(resume)
    || byName('letter').length !== 1 || letter.tagName !== 'TEXTAREA' || letter.disabled || letter.readOnly || !visible(letter)
    || letter.hasAttribute('dirname') || letter.getAttribute('wrap')?.toLowerCase() === 'hard') return skip();
  const option = [...resume.options].filter((candidate) => candidate.value === request.resumeId);
  if (option.length > 1) return request.fillOnly === true ? { status: 'resume-ambiguous' } : skip();
  if (option.length !== 1 || option[0].disabled || option[0].hidden
    || option[0].parentElement?.disabled || option[0].parentElement?.hidden) {
    return request.fillOnly === true ? { status: 'resume-mismatch' } : skip();
  }
  const submitters = controls.filter((control) => (control.tagName === 'BUTTON' || control.tagName === 'INPUT')
    && control.type === 'submit');
  const submitter = submitters[0];
  if (submitters.length !== 1 || submitter.disabled || !visible(submitter)
    || submitter.tagName !== 'BUTTON'
    || !/^(?:Откликнуться|Отправить отклик)$/u.test(text(submitter) || '')) return skip();
  for (const control of controls) {
    if (control.form !== form || control.matches(':disabled')
      || ['formaction', 'formmethod', 'formtarget', 'formenctype', 'formnovalidate'].some((attribute) => control.hasAttribute(attribute))) return skip();
    if (control === vacancyInput || control === resume || control === letter || control === submitter) continue;
    // Native submission includes these fields, but the helper never reads or
    // copies their values. Unknown controls (including optional questions) stop.
    if (control.tagName === 'INPUT' && control.type === 'hidden'
      && ['_xsrf', '_csrf', 'csrf', 'csrfToken'].includes(control.getAttribute('name'))) continue;
    return skip();
  }
  if (submitter.getAttribute('name')) return skip();
  if (request.kind === 'prepare') {
    if (request.fillOnly !== true) return ready();
    const setResume = Object.getOwnPropertyDescriptor(view.HTMLSelectElement.prototype, 'value')?.set;
    if (!setResume || !setLetter) return skip();
    if (letter.maxLength >= 0 && request.letter.length > letter.maxLength) {
      return { status: 'letter-too-long' };
    }
    setResume.call(resume, request.resumeId);
    resume.dispatchEvent(new view.Event('change', { bubbles: true }));
    setLetter.call(letter, request.letter);
    letter.dispatchEvent(new view.Event('input', { bubbles: true }));
    if (resume.value !== request.resumeId || letter.value !== request.letter) return skip();
    return { status: 'prepared', resumeVerified: true, letterFilled: request.letter.length > 0 };
  }

  const setResume = Object.getOwnPropertyDescriptor(view.HTMLSelectElement.prototype, 'value')?.set;
  const dispatch = view.HTMLFormElement.prototype.requestSubmit;
  if (!setResume || !setLetter || typeof dispatch !== 'function') return skip();
  setResume.call(resume, request.resumeId);
  setLetter.call(letter, request.letter);
  if (resume.value !== request.resumeId || letter.value !== request.letter || !form.checkValidity()) return skip();
  // No synthetic clicks, fetches, alternate endpoints, or overrides. An error
  // after this call is ambiguous and must never cause an automatic retry.
  dispatch.call(form, submitter);
  return ready();
}
