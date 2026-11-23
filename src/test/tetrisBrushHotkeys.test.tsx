import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { createSeed } from '../lib/seed';
import { StoreProvider } from '../lib/StoreProvider';

const initial = () => {
  const state = createSeed(new Date(2026, 9, 18, 12));
  return { ...state, user: { employeeId: 1, email: 'user@example.com', role: 'administrator' as const } };
};
const setup = (state = initial()) => render(<StoreProvider initial={state}><MemoryRouter initialEntries={['/tetris']}><AppRoutes /></MemoryRouter></StoreProvider>);
const toggle = () => fireEvent.click(screen.getByRole('checkbox', { name: 'Рисование периодов' }));
const shortcut = (...keys: string[]) => keys.forEach((key) => fireEvent.keyDown(document, { key }));
const currentBrush = () => screen.getByRole('button', { name: /^Кисть:/ }).textContent;

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 18, 12)); });
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('горячие клавиши кистей', () => {
  it('показывает номера кистей и выбирает нужное отсутствие или дежурство', () => {
    setup(); toggle();
    fireEvent.click(screen.getByRole('button', { name: /^Кисть:/ }));
    const choices = within(screen.getByRole('menu', { name: 'Кисть периода' })).getAllByRole('menuitemradio');
    const duty = choices.find((item) => item.textContent?.includes('Дежурство'))!;
    const index = choices.indexOf(duty) + 1;
    expect(duty).toHaveTextContent(String(index));
    fireEvent.keyDown(document, { key: 'Escape' });
    shortcut(...String(index));
    act(() => vi.advanceTimersByTime(800));
    expect(currentBrush()).toContain('Дежурство');
  });

  it('поддерживает многозначные номера и добавленные виды', () => {
    const state = initial();
    for (let i = 1; i <= 5; i++) state.dictionaries.push({ id: `new-${i}`, dictionary: 'absenceType', code: `custom-${i}`, title: `Особое отсутствие ${i}` });
    setup(state); toggle();
    fireEvent.click(screen.getByRole('button', { name: /^Кисть:/ }));
    const choices = within(screen.getByRole('menu', { name: 'Кисть периода' })).getAllByRole('menuitemradio');
    const wanted = choices.find((item) => item.textContent?.includes('Особое отсутствие 5'))!;
    const index = choices.indexOf(wanted) + 1;
    expect(index).toBeGreaterThan(9);
    fireEvent.keyDown(document, { key: 'Escape' });
    shortcut(...String(index));
    act(() => vi.advanceTimersByTime(800));
    expect(currentBrush()).toContain('Особое отсутствие 5');
  });

  it('не переключает кисть вне режима рисования, в поле ввода, диалоге и на другой вкладке', () => {
    setup();
    shortcut('4');
    toggle();
    const before = currentBrush();
    const input = document.createElement('input'); document.body.append(input);
    fireEvent.keyDown(input, { key: '4' });
    act(() => vi.advanceTimersByTime(900));
    expect(currentBrush()).toBe(before);
    input.remove();
    const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog'); document.body.append(dialog);
    shortcut('4'); act(() => vi.advanceTimersByTime(900));
    expect(currentBrush()).toBe(before);
    dialog.remove();
    fireEvent.click(screen.getByRole('tab', { name: 'Пересечения и заявки' }));
    shortcut('4'); act(() => vi.advanceTimersByTime(900));
    fireEvent.click(screen.getByRole('tab', { name: 'График' }));
    expect(currentBrush()).toBe(before);
  });
});
