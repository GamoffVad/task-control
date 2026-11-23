import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TaskEditorProvider } from '../components/TaskModal';
import { useTaskEditor } from '../components/taskEditor';
import { createSeed } from '../lib/seed';
import { StoreProvider } from '../lib/StoreProvider';
import { useStore } from '../lib/store';
import { reducer } from '../lib/reducer';
import type { AppState, Task } from '../lib/types';

const Open = () => {
  const { openTask } = useTaskEditor();
  const { state } = useStore();
  return <><button onClick={() => openTask({ task: state.tasks[0] })}>Открыть</button><output data-testid="saved">{JSON.stringify(state.tasks[0])}</output></>;
};
const setup = (employeeId: number, taskOverrides: Partial<Task> = {}) => {
  const state: AppState = createSeed();
  const account = state.users.find((u) => u.employeeId === employeeId)!;
  state.user = { email: account.email, employeeId, role: account.role };
  state.tasks = [{ ...state.tasks[0], id: 'shared', title: 'Общая задача', assigneeIds: [3, 4], result: 'Готово', done: false, start: new Date(2026, 8, 17, 9).toISOString(), end: new Date(2026, 8, 17, 10).toISOString(), ...taskOverrides }];
  render(<StoreProvider initial={state}><TaskEditorProvider><Open /></TaskEditorProvider></StoreProvider>);
};

describe('форма задачи', () => {
  it('хранилище не принимает отметку общей задачи от исполнителя, сохраняя результат', () => {
    const state = createSeed();
    state.user = { email: 'sidorov@example.com', employeeId: 3, role: 'executor' };
    const task = { ...state.tasks[0], id: 'shared', assigneeIds: [3, 4], done: false, result: '' };
    state.tasks = [task];
    const next = reducer(state, { type: 'saveTask', draft: { ...task, done: true, result: 'Готово' } });
    expect(next.tasks[0].done).toBe(false);
    expect(next.tasks[0].result).toBe('Готово');
    const completed = { ...task, done: true, result: 'Готово', doneAt: new Date().toISOString() };
    const changed = reducer({ ...state, tasks: [completed] }, { type: 'saveTask', draft: { ...completed, done: false } });
    expect(changed.tasks[0].done).toBe(true);
  });
  it('позволяет исполнителю изменить результат, но не отметить общую задачу', async () => {
    const user = userEvent.setup(); setup(3);
    await user.click(screen.getByText('Открыть'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('checkbox', { name: /исполнение отмечает руководитель/ })).toBeDisabled();
    expect(within(dialog).getByLabelText('Результат исполнения')).not.toHaveAttribute('readonly');
  });
  it('разрешает руководителю отметить общую задачу', async () => {
    const user = userEvent.setup(); setup(1);
    await user.click(screen.getByText('Открыть'));
    expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Отметить как исполненное' })).toBeEnabled();
  });
  it('даёт исполнителю отметить личную заметку', async () => {
    const user = userEvent.setup(); setup(3, { local: true, assigneeIds: [3], rowId: null, category: null });
    await user.click(screen.getByText('Открыть'));
    expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Отметить как исполненное' })).toBeEnabled();
  });
  it('сохраняет одну дату и отдельно заданные часы', async () => {
    const user = userEvent.setup(); setup(1);
    await user.click(screen.getByText('Открыть'));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Дата выполнения (срок)'), { target: { value: '18.09.2026' } });
    fireEvent.change(within(dialog).getByLabelText('Время начала'), { target: { value: '11:00' } });
    fireEvent.change(within(dialog).getByLabelText('Время окончания'), { target: { value: '12:30' } });
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    const saved = JSON.parse(screen.getByTestId('saved').textContent!);
    expect(new Date(saved.start).getDate()).toBe(18);
    expect(new Date(saved.start).getHours()).toBe(11);
    expect(new Date(saved.end).getDate()).toBe(18);
    expect(new Date(saved.end).getHours()).toBe(12);
    expect(new Date(saved.end).getMinutes()).toBe(30);
  });
});
