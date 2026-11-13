export type MessageKey = 'cut' | 'exhausted' | 'no_question';

const TEXTS: Record<'ru' | 'en', Record<MessageKey, string>> = {
  ru: {
    cut: '\n\n— Ответ оборван. Нажмите «Спросить» ещё раз.',
    exhausted: 'Модели сейчас недоступны. Попробуйте ещё раз.',
    no_question: 'Собеседник пока ничего не спросил.',
  },
  en: {
    cut: '\n\n— The answer was cut off. Press "Ask" again.',
    exhausted: 'The models are unavailable right now. Please try again.',
    no_question: 'The interviewer has not asked anything yet.',
  },
};

export function msg(language: string, key: MessageKey): string {
  return (language === 'en' ? TEXTS.en : TEXTS.ru)[key];
}
