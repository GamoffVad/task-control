import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../App';
import { createSeed } from '../lib/seed';
import { StoreProvider } from '../lib/StoreProvider';

const setup = (path: string) => {
  const state = createSeed();
  state.user = { email: 'user@example.com', employeeId: 1, role: 'administrator' };
  const base = state.tasks.find((task) => !task.done)!;
  const start = new Date(); start.setHours(10, 0, 0, 0);
  const older = new Date(start.getTime() - 86_400_000);
  state.tasks = [
    { ...base, id: 'planned', title: 'Фильтр тест план', rowId: '1.1', start: older.toISOString(), end: new Date(older.getTime() + 3600000).toISOString() },
    { ...base, id: 'unplanned', title: 'Фильтр тест вне плана', rowId: null, start: start.toISOString(), end: new Date(start.getTime() + 3600000).toISOString() },
  ];
  return render(<StoreProvider initial={state}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></StoreProvider>);
};

describe('отбор задач вне плана', () => {
  it('в календаре сортирует результаты от новых к старым и скрывает задачи вне плана', async () => {
    const user = userEvent.setup(); setup('/calendar');
    await user.type(screen.getByLabelText('Поиск мероприятий по содержанию'), 'Фильтр тест');
    const results = screen.getByRole('region', { name: 'Результаты поиска' });
    expect(results.textContent!.indexOf('Фильтр тест вне плана')).toBeLessThan(results.textContent!.lastIndexOf('Фильтр тест план'));
    await user.click(screen.getByLabelText('Скрыть задачи вне плана'));
    expect(results).toHaveTextContent('Фильтр тест план');
    expect(results).not.toHaveTextContent('Фильтр тест вне плана');
  });

  it('в контроле скрывает только задачи вне плана', async () => {
    const user = userEvent.setup(); setup('/control');
    expect(screen.getByText('Фильтр тест вне плана')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Скрыть задачи вне плана'));
    expect(screen.queryByText('Фильтр тест вне плана')).toBeNull();
    expect(screen.getByText('Фильтр тест план')).toBeInTheDocument();
  });
});
