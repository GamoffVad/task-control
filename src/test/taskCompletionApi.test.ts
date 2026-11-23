// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi } from '../../server/app';
import { createMemoryRepo } from '../../server/repo';
import { toData } from '../lib/reducer';
import { createSeed } from '../lib/seed';
import type { Data, Task } from '../lib/types';

const now = new Date(2026, 8, 17, 12);
const seed = createSeed(now);
const shared: Task = { ...seed.tasks[0], id: 'shared-test', title: 'Общая задача', assigneeIds: [3, 4], done: false, doneAt: null, result: '', tripAbsenceIds: [] };
const local: Task = { ...shared, id: 'local-test', title: 'Личная заметка', local: true, assigneeIds: [3], rowId: null, category: null, score: null };
seed.tasks = [shared, local];
const repo = createMemoryRepo(undefined, toData(seed));
let server: Server;
let base: string;

beforeAll(async () => {
  const api = createApi({ repo, secret: 'task-test', now: () => now, windowsIdentity: (req) => typeof req.headers['x-windows-user'] === 'string' ? req.headers['x-windows-user'] : null });
  server = createServer((req, res) => void api(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
const login = async (user: string) => {
  const res = await fetch(base + '/api/windows-login', { method: 'POST', headers: { 'x-windows-user': `CORP\\${user}` } });
  return ((await res.json()) as { token: string }).token;
};
const save = async (token: string, task: Task) => {
  const res = await fetch(base + '/api/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-tc-token': token }, body: JSON.stringify({ action: { type: 'saveTask', draft: task } }) });
  return { status: res.status, body: await res.json() as { data?: Data; error?: string } };
};

describe('права на исполнение задачи через API', () => {
  it('исполнитель не может менять отметку общей задачи, руководитель и владелец заметки могут', async () => {
    const worker = await login('sidorov');
    const boss = await login('user');
    const attempt = await save(worker, { ...shared, result: 'Результат', done: true });
    expect(attempt.status).toBe(200);
    expect((await repo.read())!.tasks.find((t) => t.id === shared.id)!.done).toBe(false);
    expect((await repo.read())!.tasks.find((t) => t.id === shared.id)!.result).toBe('Результат');
    const approved = await save(boss, { ...shared, result: 'Результат', done: true });
    expect(approved.status).toBe(200);
    expect((await repo.read())!.tasks.find((t) => t.id === shared.id)!.done).toBe(true);
    const note = await save(worker, { ...local, done: true });
    expect(note.status).toBe(200);
    expect((await repo.read())!.tasks.find((t) => t.id === local.id)!.done).toBe(true);
  });
});
