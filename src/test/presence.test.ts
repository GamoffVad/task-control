// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createApi } from '../../server/app';
import { createMemoryRepo } from '../../server/repo';
import { toData } from '../lib/reducer';
import { createSeed } from '../lib/seed';

describe('присутствие сотрудников', () => {
  it('истекает после 90 секунд и не зависит от времени браузера', async () => {
    vi.useFakeTimers();
    try {
      const repo = createMemoryRepo();
      expect(await repo.presence!(1)).toEqual([1]);
      vi.advanceTimersByTime(60_000);
      expect(await repo.presence!(3)).toEqual([1, 3]);
      vi.advanceTimersByTime(31_000);
      expect(await repo.presence!(3)).toEqual([3]);
    } finally { vi.useRealTimers(); }
  });
  it('проверяет сеанс, возвращает общие статусы и не учитывает сервер уведомлений', async () => {
    const repo = createMemoryRepo(undefined, toData(createSeed()));
    const handler = createApi({ repo, secret: 'presence-test', windowsIdentity: (req) => typeof req.headers['x-windows-user'] === 'string' ? req.headers['x-windows-user'] : null });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const login = async (who: string) => (await (await fetch(`${base}/api/windows-login`, { method: 'POST', headers: { 'x-windows-user': `CORP\\${who}` } })).json()).token as string;
      const boss = await login('user');
      const worker = await login('sidorov');
      const beat = async (token?: string) => fetch(`${base}/api/presence`, { method: 'POST', headers: token ? { 'x-tc-token': token } : {} });
      expect((await beat()).status).toBe(403);
      expect((await (await beat(boss)).json()).employeeIds).toEqual([1]);
      expect((await (await beat(worker)).json()).employeeIds).toEqual([1, 3]);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});

