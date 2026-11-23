import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { StoreProvider } from '../lib/StoreProvider';
import { createSeed } from '../lib/seed';
import { setTetrisExtraColumns, tetrisExtraColumns } from '../lib/tetrisSettings';
import { elapsedEventDays, previousVacationDetails, staffingSummary } from '../lib/tetrisMetrics';
import type { Absence } from '../lib/types';

vi.mock('../lib/staff', async (original) => ({ ...(await original<typeof import('../lib/staff')>()), STAFF_USERS: [] }));
const now = new Date(2026, 10, 12);
const event = (over: Partial<Absence> = {}): Absence => ({ id: 'a', employeeId: 3, type: 'sick', from: '2026-11-10', to: '2026-11-15', status: 'approved', note: '', createdAt: now.toISOString(), decidedBy: 1, ...over });
const start = new Date(2026, 0, 1), end = new Date(2026, 11, 31);
const open = (path: string, employeeId = 1) => {
  const state = createSeed(now);
  const account = state.users.find((u) => u.employeeId === employeeId)!;
  state.user = { employeeId, email: account.email, role: account.role };
  return render(<StoreProvider initial={state}><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></StoreProvider>);
};
beforeEach(() => localStorage.clear());

describe('дополнительные показатели Тетриса', () => {
  it('считает только фактически прошедшие дни согласованных событий и не удваивает пересечения', () => {
    expect(elapsedEventDays([event(), event({ id: 'b' }), event({ id: 'c', status: 'request' })], 3, 'sick', start, end, now)).toBe(3);
    expect(elapsedEventDays([event({ type: 'vacation', travelDaysBefore: 1, travelDaysAfter: 1 })], 3, 'vacation', start, end, now)).toBe(2);
  });
  it('показывает состав по видам и не удваивает сотрудника в категории', () => {
    const text = staffingSummary([event(), event({ id: 'b' }), event({ id: 'c', employeeId: 4, type: 'trip' })], [3, 4, 5], now, now);
    expect(text).toContain('На больничном: 1'); expect(text).toContain('В командировке: 1'); expect(text).toContain('На месте: 1');
  });
  it('показывает расшифровку прошлого отпуска только при назначенной норме', () => {
    expect(previousVacationDetails({ vacationByType: {} }, [])).toBeUndefined();
    expect(previousVacationDetails({ vacationByType: { 'previous-year': { total: 5, used: 2, current: 0, planned: 1, left: 2 } } }, [])).toContain('остаток 2');
  });
  it('настройка личная и включается в администрировании; сам режим включается в Тетрисе', () => {
    const admin = open('/admin');
    fireEvent.click(screen.getByRole('button', { name: 'Редактирование UI' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Разрешить дополнительные колонки в Тетрисе' }));
    expect(tetrisExtraColumns(1)).toBe(true); expect(tetrisExtraColumns(3)).toBe(false);
    admin.unmount(); open('/tetris');
    expect(screen.queryByLabelText('Дополнительные показатели')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Административный режим' }));
    expect(screen.getByLabelText('Дополнительные показатели')).toBeInTheDocument();
  });
  it('не открывает административный режим исполнителю даже при вручную заданной настройке', () => {
    setTetrisExtraColumns(3, true); open('/tetris', 3);
    expect(screen.queryByRole('checkbox', { name: 'Административный режим' })).toBeNull();
    expect(screen.queryByLabelText('Дополнительные показатели')).toBeNull();
  });
  it('не показывает настройку колонок исполнителю на странице администрирования', () => {
    open('/admin', 3);
    expect(screen.queryByRole('checkbox', { name: 'Разрешить дополнительные колонки в Тетрисе' })).toBeNull();
  });
});
