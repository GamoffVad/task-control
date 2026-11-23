// Хранилище данных сервера: SQL Server (mssqlRepo.ts); хранилище в памяти — для тестов.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Data } from '../src/lib/types';

export interface Repo {
  /** Название хранилища для /api/health. */
  readonly kind: string;
  /** Текущие данные; null — база ещё пустая. */
  read(): Promise<Data | null>;
  /**
   * Изменение под блокировкой: читает данные, вызывает fn и сохраняет только изменившиеся записи.
   * Если fn бросает исключение, ничего не сохраняется.
   */
  update(fn: (current: Data | null) => Data): Promise<Data>;
  /** Проверка доступности хранилища для /api/health; бросает исключение, если база не отвечает. */
  ping?(): Promise<void>;
  /** Отметить активную вкладку и получить сотрудников с недавним heartbeat. */
  presence?(employeeId: number): Promise<number[]>;
  /** Закрыть соединения (тесты). */
  close?(): Promise<void>;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Хранилище в памяти; с file — переживает перезапуск сервера разработки. */
export const createMemoryRepo = (file?: string, initial: Data | null = null): Repo => {
  let data: Data | null = initial;
  if (file && existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      data = null;
    }
  }
  let chain: Promise<unknown> = Promise.resolve();
  const online = new Map<number, number>();
  return {
    kind: file ? 'file' : 'memory',
    // Файловое хранилище не синхронизировано между процессами: статус был бы недостоверен.
    ...(!file ? { async presence(employeeId: number) {
      const now = Date.now();
      online.set(employeeId, now);
      for (const [id, at] of online) if (now - at > 90_000) online.delete(id);
      return [...online.keys()];
    } } : {}),
    async read() {
      return data ? clone(data) : null;
    },
    update(fn) {
      const run = chain.then(() => {
        const next = fn(data ? clone(data) : null);
        data = clone(next);
        if (file) {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, JSON.stringify(data));
        }
        return clone(next);
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
};
