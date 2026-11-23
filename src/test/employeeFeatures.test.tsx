import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { createSeed } from '../lib/seed';
import { StoreProvider } from '../lib/StoreProvider';
import { StoreContext, type StoreCtx } from '../lib/store';
import { syncStaff } from '../lib/data';
import { toDateKey } from '../lib/dates';
import type { AppState } from '../lib/types';

const initial = (): AppState => {
  const state = createSeed();
  state.user = { email: 'user@example.com', employeeId: 1, role: 'administrator' };
  state.users = state.users.filter((u) => u.employeeId <= 4).map((u) => ({ ...u, unitId: u.employeeId <= 2 ? 'g-1' : 'g-2' }));
  state.units = state.units.map((u) => u.id === 'g-1' ? { ...u, order: 2 } : u.id === 'g-2' ? { ...u, order: 1 } : u);
  return state;
};
const renderAt = (path: string, state: AppState) => render(<StoreProvider initial={state}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></StoreProvider>);

describe('карточка и порядок сотрудников', () => {
  it('показывает онлайн у аватара и в карточке, но сохраняет приоритет отсутствия', () => {
    const state = initial();
    state.absences = [];
    syncStaff(state.users, state.units, state.dictionaries);
    const context: StoreCtx = {
      state, dispatch: vi.fn(), signIn: async () => null, signInWindows: async () => null,
      windowsAuthAvailable: true, authenticationReady: true, directoryAvailable: false,
      searchDirectory: async () => [], sync: { mode: 'remote', loading: false, saving: false, syncedAt: null, error: null },
      onlineEmployeeIds: [1], reload: vi.fn(), fetchNotices: null, checkWindows: null,
    };
    const draw = (value: StoreCtx) => <StoreContext.Provider value={value}><MemoryRouter initialEntries={['/employees/1']}><AppRoutes /></MemoryRouter></StoreContext.Provider>;
    const view = render(draw(context));
    expect(document.querySelector('.employee-directory .tree-row[href="/employees/1"] .avatar')).toHaveClass('avatar--online');
    expect(screen.getByText('В сети')).toHaveClass('employee-online');
    const today = toDateKey(new Date());
    const absence = { ...createSeed().absences[0], id: 'today-away', employeeId: 1, from: today, to: today, status: 'approved' as const };
    view.rerender(draw({ ...context, state: { ...state, absences: [absence] } }));
    expect(screen.queryByText('В сети')).toBeNull();
    expect(document.querySelector('.page-title--employee .absent-tag')).toBeInTheDocument();
  });
  it('показывает личные заметки только владельцу и не включает их в показатели', () => {
    const state = initial();
    state.tasks = [{ ...state.tasks[0], id: 'my-note', local: true, assigneeIds: [1], title: 'Моя личная запись', rowId: null, done: false }];
    const own = renderAt('/employees/1', state);
    expect(within(screen.getByRole('region', { name: 'Личные заметки' })).getByText('Моя личная запись')).toBeInTheDocument();
    expect(screen.getByText('В работе').parentElement).toHaveTextContent('0');
    own.unmount();
    renderAt('/employees/3', state);
    expect(screen.queryByText('Моя личная запись')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Личные заметки' })).toBeNull();
  });
  it('в списке сотрудников использует порядок подразделений как в Тетрисе', () => {
    const state = initial();
    const tetris = renderAt('/tetris', state);
    const expected = [...document.querySelectorAll('.tl-who')].map((el) => el.getAttribute('href'));
    tetris.unmount();
    renderAt('/employees/1', state);
    expect([...document.querySelectorAll('.employee-directory .tree-row')].map((el) => el.getAttribute('href'))).toEqual(expected);
  });
  it('в показателях использует порядок подразделений как в Тетрисе', () => {
    const state = initial();
    const tetris = renderAt('/tetris', state);
    const expected = [...document.querySelectorAll('.tl-who')].map((el) => el.getAttribute('href'));
    tetris.unmount();
    renderAt('/kpi', state);
    expect([...screen.getByRole('region', { name: 'Баллы по сотрудникам' }).querySelectorAll('.hbar-row a')].map((el) => el.getAttribute('href'))).toEqual(expected);
  });
});
