import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, writeSession } from '../lib/api';
import { toData } from '../lib/reducer';
import { createSeed } from '../lib/seed';
import { StoreProvider } from '../lib/StoreProvider';
import { useStore } from '../lib/store';
import type { Data } from '../lib/types';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const Harness = () => {
  const { state, dispatch, sync } = useStore();
  return <><button onClick={() => { dispatch({ type: 'sendMessage', text: 'Первое' }); dispatch({ type: 'sendMessage', text: 'Второе' }); }}>Два действия</button><div data-testid="messages">{state.messages.map((m) => m.text).join('|')}</div><div role="status">{sync.error}</div></>;
};
afterEach(() => { vi.restoreAllMocks(); writeSession(null); });
describe('синхронизация параллельных действий', () => {
  it('не заменяет данные устаревшим успешным ответом, пришедшим последним', async () => {
    const seed = createSeed();
    const user = { email: 'user@example.com', employeeId: 1, role: 'administrator' as const };
    const before = toData(seed);
    const oldMessage = { id: 'a', authorId: 1, text: 'Первое', sentAt: new Date().toISOString() };
    const old = { ...before, messages: [oldMessage] };
    const latest = { ...before, messages: [oldMessage, { ...oldMessage, id: 'b', text: 'Второе' }] };
    const first = deferred<{ data: Data }>();
    const second = deferred<{ data: Data }>();
    vi.spyOn(api, 'authentication').mockResolvedValue({ authentication: before.authentication, windowsAvailable: true, directoryAvailable: false });
    vi.spyOn(api, 'presence').mockResolvedValue({ available: true, employeeIds: [1] });
    const read = vi.spyOn(api, 'state').mockResolvedValueOnce({ data: before }).mockResolvedValue({ data: latest });
    vi.spyOn(api, 'action').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    writeSession({ token: 'test-token', user });
    render(<StoreProvider mode="remote"><Harness /></StoreProvider>);
    await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent(before.messages[0].text));
    fireEvent.click(screen.getByRole('button', { name: 'Два действия' }));
    await act(async () => { second.resolve({ data: latest }); await second.promise; });
    await act(async () => { first.resolve({ data: old }); await first.promise; });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('Первое|Второе'));
  });
  it('после ответов в обратном порядке перечитывает свежие данные, сохраняя ошибку', async () => {
    const seed = createSeed();
    const user = { email: 'user@example.com', employeeId: 1, role: 'administrator' as const };
    const before = toData(seed);
    const latest: Data = { ...before, messages: [{ id: 'a', authorId: 1, text: 'Первое', sentAt: new Date().toISOString() }, { id: 'b', authorId: 1, text: 'Второе', sentAt: new Date().toISOString() }] };
    const first = deferred<{ data: Data }>();
    const second = deferred<{ data: Data }>();
    vi.spyOn(api, 'authentication').mockResolvedValue({ authentication: before.authentication, windowsAvailable: true, directoryAvailable: false });
    vi.spyOn(api, 'presence').mockResolvedValue({ available: true, employeeIds: [1] });
    const read = vi.spyOn(api, 'state').mockResolvedValueOnce({ data: before }).mockResolvedValue({ data: latest });
    vi.spyOn(api, 'action').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    writeSession({ token: 'test-token', user });
    render(<StoreProvider mode="remote"><Harness /></StoreProvider>);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent(before.messages[0].text));
    fireEvent.click(screen.getByRole('button', { name: 'Два действия' }));
    await act(async () => { second.resolve({ data: latest }); await second.promise; });
    await act(async () => { first.reject(new Error('Ошибка записи первого действия')); await first.promise.catch(() => undefined); });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('Первое|Второе'));
    expect(screen.getByRole('status')).toHaveTextContent('Ошибка записи первого действия');
  });
});
