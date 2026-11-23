import { createContext, useContext, useMemo } from 'react';
import { displayState } from './displayState';
import { createSeed } from './seed';
import { isStored, migrate } from './reducer';
import type { AppState, DirectoryUser } from './types';

export { reducer, migrate, newId, type Action } from './reducer';
export { authenticate } from './auth';

export const STORAGE_KEY = 'task-control:v1';

/** Данные в браузере — для режима без сервера (тесты, автономная работа). */
export const loadState = (): AppState => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isStored(parsed)) return migrate(parsed);
    }
  } catch {
    // Повреждённые или недоступные данные — начинаем с демонстрационных.
  }
  return createSeed();
};

export const saveState = (state: AppState) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Хранилище недоступно (приватный режим) — работаем в памяти.
  }
};

/** Состояние связи с базой данных. */
export type Sync = {
  mode: 'local' | 'remote';
  /** Идёт первая загрузка данных с сервера. */
  loading: boolean;
  /** Идёт сохранение. */
  saving: boolean;
  /** Время последней успешной синхронизации. */
  syncedAt: Date | null;
  /** Текст ошибки для пользователя. */
  error: string | null;
};

export type StoreCtx = {
  state: AppState;
  dispatch: (a: import('./reducer').Action) => void;
  /** Вход: null — успех, строка — причина отказа. */
  signIn: (email: string, password: string) => Promise<string | null>;
  /** Windows SSO: null — success, string — reason for failure. */
  signInWindows: () => Promise<string | null>;
  windowsAuthAvailable: boolean;
  authenticationReady: boolean;
  directoryAvailable: boolean;
  searchDirectory: (query: string) => Promise<DirectoryUser[]>;
  sync: Sync;
  /** Недавно подключённые к приложению пользователи; null — сведения недоступны. */
  onlineEmployeeIds: number[] | null;
  reload: () => void;
  /** Новые уведомления вошедшего сотрудника с момента since; null — уведомлений нет (работа без сервера). */
  fetchNotices: ((since: string | null) => Promise<{ notices: import('./notices').ServerNotice[]; now: string }>) | null;
  /** Проверка настройки Windows-входа; null — работа без сервера. */
  checkWindows: (() => Promise<import('./api').WindowsCheck>) | null;
};
export const StoreContext = createContext<StoreCtx | null>(null);

export const useStore = (options?: { includeHidden?: boolean }): StoreCtx => {
  const ctx = useContext(StoreContext);
  const includeHidden = options?.includeHidden;
  const displayed = useMemo(() => {
    if (!ctx) return ctx;
    const visibleTasks = ctx.state.tasks.filter((task) => !task.local || (task.assigneeIds.length === 1 && task.assigneeIds[0] === ctx.state.user?.employeeId));
    const privateState = visibleTasks.length === ctx.state.tasks.length ? ctx.state : { ...ctx.state, tasks: visibleTasks };
    const state = includeHidden ? privateState : displayState(privateState);
    if (state === ctx.state) return ctx;
    return { ...ctx, state, dispatch: (action: import('./reducer').Action) => {
      if (action.type === 'saveTask' && action.draft.id) {
        // Отредактированная общая задача не теряет скрытых исполнителей в исходных данных.
        const taskId = action.draft.id;
        const existing = ctx.state.tasks.find((task) => task.id === taskId);
        const hiddenIds = existing?.assigneeIds.filter((id) => ctx.state.users.some((user) => user.employeeId === id && user.hidden)) ?? [];
        if (hiddenIds.length) action = { ...action, draft: { ...action.draft, assigneeIds: [...new Set([...action.draft.assigneeIds, ...hiddenIds])] } };
      }
      ctx.dispatch(action);
    } };
  }, [ctx, includeHidden]);
  if (!displayed) throw new Error('useStore вызван вне StoreProvider');
  return displayed;
};
