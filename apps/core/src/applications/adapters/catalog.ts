import type { Vacancy } from '../store.js';

export const DEMO_REJECTED = 'demo-rejected';
export const DEMO_RETRY = 'demo-retry';
export const DEMO_LOST_RECEIPT = 'demo-lost-receipt';

const catalog: readonly Vacancy[] = [
  { id: 'demo-engineer', title: 'Инженер по разработке', employer: 'Тестовая студия' },
  { id: 'demo-analyst', title: 'Аналитик данных', employer: 'Тестовая лаборатория' },
  { id: DEMO_REJECTED, title: 'Тестовый сценарий: отказ', employer: 'Имитатор площадки' },
  { id: DEMO_RETRY, title: 'Тестовый сценарий: временная ошибка', employer: 'Имитатор площадки' },
  { id: DEMO_LOST_RECEIPT, title: 'Тестовый сценарий: потеря квитанции', employer: 'Имитатор площадки' },
];

export function demoVacancy(id: string): Vacancy | undefined {
  return catalog.find((vacancy) => vacancy.id === id);
}

export function searchDemoVacancies(query: string): Vacancy[] {
  const term = query.trim().toLowerCase();
  return catalog.filter(({ title, employer }) => `${title} ${employer}`.toLowerCase().includes(term));
}
