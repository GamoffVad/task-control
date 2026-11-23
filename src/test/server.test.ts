// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../../server/app';
import { signToken } from '../../server/auth';
import { createMemoryRepo, type Repo } from '../../server/repo';
import { DEFAULT_USERS } from '../lib/access';
import { toData } from '../lib/reducer';
import { createSeed } from '../lib/seed';
import type { Data } from '../lib/types';

// Четверг, 17 сентября 2026.
const NOW = new Date(2026, 8, 17, 12, 0);
const SECRET = 'test-secret';

let repo: Repo;
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => createApi({
    repo,
    secret: SECRET,
    now: () => NOW,
    windowsIdentity: (request) => typeof request.headers['x-windows-user'] === 'string' ? request.headers['x-windows-user'] : null,
    directory: { search: async () => [{ fullName: 'Кудрявцев Олег Игоревич', surname: 'Кудрявцев', givenName: 'Олег', patronymic: 'Игоревич', login: 'kudryavtsev.oi', email: 'kudryavtsev.oi@example.com', position: 'Инженер' }] },
  })(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
// Сервер тестовых данных не создаёт: демонстрационный отдел кладётся в хранилище самим тестом.
beforeEach(() => {
  repo = createMemoryRepo(undefined, toData(createSeed(NOW)));
});

const call = async (path: string, init: { method?: string; token?: string; body?: unknown; windowsUser?: string } = {}) => {
  const res = await fetch(base + path, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.token ? { 'x-tc-token': init.token } : {}), ...(init.windowsUser ? { 'x-windows-user': init.windowsUser } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as { data?: Data; error?: string; token?: string; user?: unknown; relogin?: boolean } };
};

/** Вход — только учётной записью Windows: доменный логин сотрудника приходит заголовком от «IIS». */
const windowsLoginOf = (who: string) => DEFAULT_USERS.find((u) => u.email.toLowerCase() === who.toLowerCase() || u.windowsLogin.toLowerCase() === who.toLowerCase())!.windowsLogin;
const login = async (who: string) => (await call('/api/windows-login', { method: 'POST', windowsUser: `CORP\\${windowsLoginOf(who)}` })).json.token!;

/** Отдельный экземпляр API со своими настройками. */
const withApi = async (options: Partial<Parameters<typeof createApi>[0]> & { repo: Repo }, run: (url: string) => Promise<void>) => {
  const handle = createApi({ secret: SECRET, now: () => NOW, windowsIdentity: (request) => (typeof request.headers['x-windows-user'] === 'string' ? request.headers['x-windows-user'] : null), ...options });
  const own = createServer((req, res) => void handle(req, res));
  await new Promise<void>((done) => own.listen(0, '127.0.0.1', done));
  try {
    await run(`http://127.0.0.1:${(own.address() as AddressInfo).port}`);
  } finally {
    own.close();
  }
};

describe('API', () => {
  it('сохраняет и удаляет праздничные дни с проверкой даты и прав', async () => {
    const admin = await login('user');
    const send = (token: string, action: unknown) => call('/api/action', { method: 'POST', token, body: { action } });
    const action = { type: 'saveHoliday', holiday: { date: '2026-11-04', description: 'Праздничный день' } };
    expect((await send(admin, action)).status).toBe(200);
    expect((await repo.read())!.holidays).toEqual([action.holiday]);
    expect((await send(admin, { ...action, holiday: { ...action.holiday, date: '2026-02-30' } })).status).toBe(400);
    expect((await send(await login('sidorov'), action)).status).toBe(403);
    expect((await send(admin, { type: 'deleteHoliday', date: action.holiday.date })).status).toBe(200);
    expect((await repo.read())!.holidays).toEqual([]);
  });
  it('сервер независимо проверяет настройки учетной записи и нормы', async () => {
    const original = (await repo.read())!;
    const run = async (permissions: import('../lib/types').Permission[], action: unknown) => {
      repo = createMemoryRepo(undefined, { ...original, roles: original.roles.map((r) => r.role === 'manager' ? { ...r, permissions } : r) });
      const token = await login('petrov');
      return call('/api/action', { method: 'POST', token, body: { action } });
    };
    const base = { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true };
    expect((await run(['users.manage'], { ...base, annualVacationDays: 30 })).status).toBe(403);
    expect((await run(['users.manage'], { ...base, fullName: 'Сидоров Иван' })).status).toBe(200);
    expect((await run(['users.entitlements'], { ...base, fullName: 'Сидоров Иван' })).status).toBe(403);
    expect((await run(['users.entitlements'], { ...base, annualVacationDays: 30, dayoffAccrued: 4 })).status).toBe(200);
  });
  it('создаёт, назначает, переименовывает и удаляет пользовательскую роль', async () => {
    const token = await login('user@example.com');
    const send = (action: unknown) => call('/api/action', { method: 'POST', token, body: { action } });
    expect((await send({ type: 'saveRole', role: 'reviewer', name: 'Проверяющий' })).status).toBe(200);
    expect((await send({ type: 'saveRolePermissions', role: 'reviewer', permissions: ['tasks.execute'] })).status).toBe(200);
    expect((await send({ type: 'saveManagedUser', employeeId: 3, role: 'reviewer', active: true })).status).toBe(200);
    expect((await login('sidorov'))).toBeTruthy();
    expect((await send({ type: 'saveRole', role: 'reviewer', name: 'Эксперт' })).status).toBe(200);
    expect((await repo.read())!.roles!.find((r) => r.role === 'reviewer')?.name).toBe('Эксперт');
    await send({ type: 'deleteRole', role: 'reviewer' });
    expect((await repo.read())!.roles!.some((r) => r.role === 'reviewer')).toBe(true);
    await send({ type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true });
    expect((await send({ type: 'deleteRole', role: 'reviewer' })).status).toBe(200);
    expect((await repo.read())!.roles!.some((r) => r.role === 'reviewer')).toBe(false);
  });
  it('сохраняет нормы отпусков по типам и проверяет их', async () => {
    const token = await login('user@example.com');
    const action = { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, vacationTypeDays: { annual: 28, 'previous-year': 5, veteran: 15 } };
    expect((await call('/api/action', { method: 'POST', token, body: { action } })).status).toBe(200);
    const ent = (await repo.read())!.entitlements.find((e) => e.employeeId === 3 && e.year === 2026)!;
    expect(ent).toMatchObject({ vacationDays: 28, carriedOver: 5, vacationTypeDays: { veteran: 15 } });
    expect((await call('/api/action', { method: 'POST', token, body: { action: { ...action, vacationTypeDays: { annual: 28, veteran: -1 } } } })).status).toBe(400);
  });

  it('принимает и сохраняет порядок подразделения, отклоняет неверное значение', async () => {
    const token = await login('user@example.com');
    const draft = { id: 'g-1', parentId: 'u-dept-dev', kind: 'section', name: 'Руководство', order: 7 };
    const saved = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveUnit', draft } } });
    expect(saved.status).toBe(200);
    expect((await repo.read())!.units!.find((unit) => unit.id === 'g-1')?.order).toBe(7);
    const bad = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveUnit', draft: { ...draft, order: 0 } } } });
    expect(bad.status).toBe(400);
  });

  it('личная заметка доступна только владельцу, не попадает в отчёты и не меняет тип', async () => {
    const original = (await repo.read())!;
    repo = createMemoryRepo(undefined, { ...original, tasks: [], notices: [] });
    const owner = await login('sidorov');
    const admin = await login('user');
    const manager = await login('petrov');
    const { id: _id, doneAt: _doneAt, ...base } = original.tasks[0];
    const draft = { ...base, title: 'Личная заметка', local: true, assigneeIds: [3], rowId: null, category: null, score: null, result: '', done: false, tripAbsenceIds: [] };
    const send = (token: string, action: unknown) => call('/api/action', { method: 'POST', token, body: { action } });
    const created = await send(owner, { type: 'saveTask', draft });
    expect(created.status).toBe(200);
    const note = created.json.data!.tasks.find((t) => t.title === 'Личная заметка')!;
    expect(note).toMatchObject({ local: true, rowId: null, category: null, assigneeIds: [3] });
    for (const token of [admin, manager]) {
      expect((await call('/api/state', { token })).json.data!.tasks.some((t) => t.id === note.id)).toBe(false);
      expect((await send(token, { type: 'deleteTask', id: note.id })).status).toBe(403);
      expect((await send(token, { type: 'saveTask', draft: { ...note, title: 'Подмена' } })).status).toBe(403);
    }
    expect((await send(owner, { type: 'saveTask', draft: { ...note, local: false } })).status).toBe(403);
    expect((await send(owner, { type: 'saveTask', draft: { ...note, done: true, result: '' } })).status).toBe(200);
    expect((await repo.read())!.notices).toEqual([]);
    expect((await send(owner, { type: 'deleteTask', id: note.id })).status).toBe(200);
    expect((await repo.read())!.tasks).toHaveLength(0);
  });

  it('однократно дополняет старый справочник типов отпусков', async () => {
    const old = (await repo.read())!;
    repo = createMemoryRepo(undefined, { ...old, vacationTypesVersion: undefined, dictionaries: old.dictionaries.filter((d) => d.dictionary !== 'vacationType' || d.code === 'annual') });
    const admin = await login('user');
    expect((await repo.read())!.dictionaries.filter((d) => d.dictionary === 'vacationType').map((d) => d.code)).toEqual(['annual', 'previous-year', 'veteran']);
    const deleted = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'deleteDictionary', id: 'dict-vacation-veteran' } } });
    expect(deleted.status).toBe(200);
    await call('/api/state', { token: admin });
    expect((await repo.read())!.dictionaries.some((d) => d.code === 'veteran')).toBe(false);
  });
  it('сохраняет связи поездок, валидирует подмены и разрешает правку после удаления поездки', async () => {
    const data = (await repo.read())!;
    const base = { ...data.tasks[0], id: 'trip-work', assigneeIds: [3], tripAbsenceIds: undefined,
      start: new Date(2030, 10, 12, 9).toISOString(), end: new Date(2030, 10, 12, 11).toISOString() };
    const trip = { id: 'trip-linked', employeeId: 3, type: 'trip', from: '2030-11-12', to: '2030-11-15', note: 'Приказ', status: 'approved' as const, createdAt: NOW.toISOString(), decidedBy: 1 };
    repo = createMemoryRepo(undefined, { ...data, tasks: [base], absences: [trip] });
    const admin = await login('user');
    const save = (draft: unknown, token = admin) => call('/api/action', { method: 'POST', token, body: { action: { type: 'saveTask', draft } } });
    expect((await save({ ...base, tripAbsenceIds: ['trip-linked'] })).status).toBe(200);
    expect((await repo.read())!.tasks[0].tripAbsenceIds).toEqual(['trip-linked']);
    for (const ids of [['missing'], ['trip-linked', 'trip-linked'], [12], 'trip-linked', null]) expect((await save({ ...base, tripAbsenceIds: ids })).status).toBe(400);
    const executor = await login('sidorov');
    expect((await save({ ...base, tripAbsenceIds: [], result: 'Результат' }, executor)).status).toBe(200);
    expect((await repo.read())!.tasks[0].tripAbsenceIds).toEqual(['trip-linked']);
    await repo.update((current) => ({ ...current!, absences: [] }));
    expect((await save({ ...base, tripAbsenceIds: ['trip-linked'], result: 'После удаления' })).status).toBe(200);
    expect((await save({ ...base, tripAbsenceIds: [] })).status).toBe(200);
    expect((await repo.read())!.tasks[0].tripAbsenceIds).toBeUndefined();
  });

  it('создаёт командировку вместе с задачей атомарно и проверяет права и корреляционные ссылки', async () => {
    const data = (await repo.read())!;
    repo = createMemoryRepo(undefined, { ...data, tasks: [], absences: [] });
    const { id: _id, doneAt: _doneAt, ...base } = data.tasks[0];
    const draft = { ...base, assigneeIds: [3], start: new Date(2030, 10, 12, 9).toISOString(), end: new Date(2030, 10, 12, 11).toISOString(), tripAbsenceIds: ['pending-trip'] };
    const trip = { id: 'pending-trip', employeeId: 3, type: 'trip', from: '2030-11-12', to: '2030-11-15', status: 'approved', note: 'Приказ' };
    const admin = await login('user');
    const save = (body: unknown, token = admin) => call('/api/action', { method: 'POST', token, body: { action: body } });
    const response = await save({ type: 'saveTask', draft, newTrips: [trip] });
    expect(response.status).toBe(200);
    const stored = (await repo.read())!;
    expect(stored.tasks).toHaveLength(1); expect(stored.absences).toHaveLength(1);
    expect(stored.tasks[0].tripAbsenceIds).toEqual([stored.absences[0].id]);
    expect(stored.absences[0].id).not.toBe('pending-trip');
    repo = createMemoryRepo(undefined, { ...data, tasks: [], absences: [] });
    expect((await save({ type: 'saveTask', draft: { ...draft, tripAbsenceIds: [] }, newTrips: [trip] })).status).toBe(403);
    expect((await repo.read())!.absences).toEqual([]);
    expect((await save({ type: 'saveTask', draft, newTrips: [trip, { ...trip, id: 'second' }] })).status).toBe(400);
    expect((await repo.read())!.tasks).toEqual([]);
    const executor = await login('sidorov');
    const own = await save({ type: 'saveTask', draft, newTrips: [trip] }, executor);
    expect(own.status).toBe(200);
    expect((await repo.read())!.absences[0]).toMatchObject({ employeeId: 3, status: 'request', decidedBy: null });
  });

  it('форма поездки связывает задачи без изменения их дат и не обходит права исполнителя', async () => {
    const data = (await repo.read())!;
    const task = { ...data.tasks[0], id: 'trip-work', assigneeIds: [3] };
    const trip = { id: 'trip-linked', employeeId: 3, type: 'trip', from: '2030-11-12', to: '2030-11-15', note: 'Приказ', status: 'approved' as const, createdAt: NOW.toISOString(), decidedBy: 1 };
    repo = createMemoryRepo(undefined, { ...data, tasks: [task], absences: [trip] });
    const admin = await login('user');
    const save = (taskLinks: unknown, token = admin) => call('/api/action', { method: 'POST', token, body: { action: { type: 'saveAbsence', draft: trip, taskLinks } } });
    expect((await save([{ taskId: task.id, linked: true }])).status).toBe(200);
    expect((await repo.read())!.tasks[0]).toMatchObject({ start: task.start, end: task.end, tripAbsenceIds: [trip.id] });
    for (const changes of [[{ taskId: 'missing', linked: true }], [{ taskId: task.id, linked: 'yes' }], [{ taskId: task.id, linked: false }, { taskId: task.id, linked: true }]]) expect((await save(changes)).status).toBe(400);
    await repo.update((current) => ({ ...current!, absences: [{ ...trip, status: 'request', decidedBy: null }] }));
    expect((await save([{ taskId: task.id, linked: false }], await login('sidorov'))).status).toBe(403);
    expect((await repo.read())!.tasks[0].tripAbsenceIds).toEqual([trip.id]);
  });

  it('сохраняет кисть одной транзакцией, разрезает период и проверяет права на сервере', async () => {
    const token = await login('user');
    const save = (stroke: unknown, as = token) => call('/api/action', { method: 'POST', token: as, body: { action: { type: 'paintAbsences', stroke } } });
    const stroke = { employeeId: 3, type: 'vacation', vacationType: 'annual', from: '2030-12-30', to: '2031-01-03', mode: 'paint' };
    expect((await save(stroke)).status).toBe(200);
    expect((await save({ ...stroke, type: 'trip' })).status).toBe(400);
    expect((await save({ ...stroke, mode: 'erase', from: '2030-12-31', to: '2031-01-01' })).status).toBe(200);
    expect((await repo.read())!.absences.filter((a) => a.from >= '2030').map((a) => [a.from, a.to])).toEqual([['2030-12-30', '2030-12-30'], ['2031-01-02', '2031-01-03']]);
    for (const invalid of [{ ...stroke, to: '2031-02-30' }, { ...stroke, type: 'unknown' }, { ...stroke, mode: 'toggle' }, null]) expect((await save(invalid)).status).toBe(400);
    const executor = await login('sidorov');
    expect((await save({ ...stroke, employeeId: 4, from: '2031-02-01', to: '2031-02-03' }, executor)).status).toBe(403);
    expect((await save({ ...stroke, mode: 'erase' }, executor)).status).toBe(403);
    expect((await save({ ...stroke, from: '2031-02-01', to: '2031-02-03' }, executor)).status).toBe(200);
    expect((await repo.read())!.absences.find((a) => a.from === '2031-02-01')).toMatchObject({ employeeId: 3, status: 'request' });
  });
  it('атомарно сохраняет ручные отгулы с карточкой, проверяет ввод и отдельное право', async () => {
    const token = await login('user');
    const action = { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, annualVacationDays: 42, dayoffAccrued: 5, now: '2000-01-01' };
    const save = (body: unknown, as = token) => call('/api/action', { method: 'POST', token: as, body: { action: body } });
    expect((await save(action)).status).toBe(200);
    expect((await repo.read())!.entitlements.find((e) => e.employeeId === 3 && e.year === 2026)).toMatchObject({ vacationDays: 42, dayoffAccrued: 5 });
    expect((await save({ ...action, dayoffAccrued: 0 })).status).toBe(200);
    expect((await repo.read())!.entitlements.find((e) => e.employeeId === 3 && e.year === 2026)?.dayoffAccrued).toBe(0);
    for (const dayoffAccrued of [-1, 1.5, 3001, '5', null]) expect((await save({ ...action, dayoffAccrued })).status).toBe(400);
    expect((await save(action, await login('sidorov'))).status).toBe(403);
    const data = (await repo.read())!;
    data.roles = data.roles.map((r) => r.role === 'administrator' ? { ...r, permissions: r.permissions.filter((p) => p !== 'users.entitlements') } : r);
    repo = createMemoryRepo(undefined, data);
    expect((await save(action)).status).toBe(403);
    expect((await repo.read())!.users.find((u) => u.employeeId === 3)?.annualVacationDays).toBe(42);
    const { dayoffAccrued: _dayoffs, annualVacationDays: _vacation, ...detailsOnly } = action;
    expect((await save({ ...detailsOnly, fullName: 'Сидоров Иван' })).status).toBe(200);
    expect((await repo.read())!.entitlements.find((e) => e.employeeId === 3 && e.year === 2026)).toMatchObject({ vacationDays: 42, dayoffAccrued: 0 });
  });
  it('сохраняет раздельные периоды, применяет их к отчёту и проверяет права и границы', async () => {
    const token = await login('user');
    const action = (body: unknown, as = token) => call('/api/action', { method: 'POST', token: as, body: { action: body } });
    const settings = { planning: { startDay: 1, endDay: 0 }, reporting: { startDay: 1, endDay: 5 } };
    expect((await action({ type: 'savePeriodSettings', settings })).status).toBe(200);
    expect((await call('/api/state', { token })).json.data?.periodSettings).toEqual(settings);
    const executor = await login('sidorov');
    expect((await action({ type: 'savePeriodSettings', settings }, executor)).status).toBe(403);
    for (const badSettings of [{}, { ...settings, reporting: { startDay: -1, endDay: 4 } }, { ...settings, planning: { startDay: 1.5, endDay: 0 } }, { ...settings, planning: { startDay: '1', endDay: 0 } }]) expect((await action({ type: 'savePeriodSettings', settings: badSettings })).status).toBe(400);
    expect((await action({ type: 'submitReport', weekStart: '2026-09-14' })).status).toBe(200);
    expect((await repo.read())!.reports.find((r) => r.weekStart === '2026-09-14')?.periodEnd).toBe('2026-09-18');
    for (const periodEnd of ['2026-09-13', '2026-09-21', 'wrong']) expect((await action({ type: 'submitReport', weekStart: '2026-09-14', periodEnd })).status).toBe(400);
    expect((await action({ type: 'submitReport', weekStart: '2026-09-14', periodEnd: '2026-09-16' })).status).toBe(200);
    expect((await repo.read())!.reports.find((r) => r.weekStart === '2026-09-14')?.periodEnd).toBe('2026-09-16');
  });
  it('принимает новые виды отсутствий и дежурств из словарей, проверяет ссылки', async () => {
    const token = await login('user');
    const action = (body: unknown) => call('/api/action', { method: 'POST', token, body: { action: body } });
    expect((await action({ type: 'saveDictionary', draft: { dictionary: 'absenceType', code: 'медосмотр', title: 'Медосмотр', color: '#446B46' } })).status).toBe(200);
    expect((await action({ type: 'saveDictionary', draft: { dictionary: 'dutyType', code: 'daily', title: 'Суточное дежурство', color: '#174ea6' } })).status).toBe(200);
    expect((await repo.read())!.dictionaries.find((entry) => entry.dictionary === 'dutyType' && entry.code === 'daily')?.color).toBe('#174EA6');
    const draft = { employeeId: 3, type: 'медосмотр', from: '2027-02-01', to: '2027-02-03', note: '', status: 'approved' };
    expect((await action({ type: 'saveAbsence', draft })).status).toBe(200);
    expect((await action({ type: 'saveAbsence', draft: { ...draft, type: 'unknown', from: '2027-02-06', to: '2027-02-07' } })).status).toBe(400);
    expect((await action({ type: 'saveAbsence', draft: { ...draft, type: 'duty', dutyType: 'unknown', from: '2027-02-06', to: '2027-02-07' } })).status).toBe(400);
    expect((await action({ type: 'saveAbsence', draft: { ...draft, type: 'duty', dutyType: 'daily', from: '2027-02-06', to: '2027-02-07' } })).status).toBe(200);
    expect((await action({ type: 'saveAbsence', draft: { ...draft, type: 'duty', dutyType: 'daily', from: '2027-02-08', to: null } })).status).toBe(400);
    const data = (await repo.read())!;
    expect(data.absences.find((a) => a.from === '2027-02-01')?.type).toBe('медосмотр');
    expect(data.absences.find((a) => a.from === '2027-02-06')).toMatchObject({ type: 'duty', dutyType: 'daily' });
    const executor = await login('sidorov');
    expect((await call('/api/action', { method: 'POST', token: executor, body: { action: { type: 'saveAbsence', draft: { ...draft, type: 'duty', dutyType: 'daily', from: '2027-02-13', to: '2027-02-14', employeeId: 4 } } } })).status).toBe(200);
    expect((await repo.read())!.absences.find((a) => a.from === '2027-02-13')).toMatchObject({ employeeId: 3, type: 'duty', status: 'request', decidedBy: null });
  });
  it('сохраняет ежегодный сброс, индивидуальную норму и словарный тип отпуска', async () => {
    const token = await login('user');
    const action = (body: unknown) => call('/api/action', { method: 'POST', token, body: { action: body } });
    expect((await action({ type: 'saveVacationSettings', settings: { resetMonth: 4, resetDay: 15 } })).status).toBe(200);
    expect((await action({ type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, annualVacationDays: 42 })).status).toBe(200);
    expect((await action({ type: 'saveDictionary', draft: { dictionary: 'vacationType', code: 'extra', title: 'Дополнительный отпуск', color: '#663399' } })).status).toBe(200);
    expect((await repo.read())!.dictionaries.find((entry) => entry.dictionary === 'vacationType' && entry.code === 'extra')?.color).toBe('#663399');
    const saved = await action({ type: 'saveAbsence', draft: { employeeId: 3, type: 'vacation', vacationType: 'extra', travelDaysBefore: 1, travelDaysAfter: 1, from: '2027-02-01', to: '2027-02-03', note: '', status: 'approved' } });
    expect(saved.status).toBe(200);
    const data = (await repo.read())!;
    expect(data.vacationSettings).toEqual({ resetMonth: 4, resetDay: 15 });
    expect(data.users.find((u) => u.employeeId === 3)?.annualVacationDays).toBe(42);
    expect(data.entitlements.find((e) => e.employeeId === 3 && e.year === 2026)?.vacationDays).toBe(42);
    expect(data.absences.find((a) => a.from === '2027-02-01')).toMatchObject({ vacationType: 'extra', travelDaysBefore: 1, travelDaysAfter: 1 });
    expect((await call('/api/state', { token })).json.data?.vacationSettings).toEqual(data.vacationSettings);
  });

  it('проверяет нормы, даты, ссылки на типы и права изменения настроек отпусков', async () => {
    const token = await login('user');
    for (const settings of [{ resetMonth: 4, resetDay: 31 }, { resetMonth: 0, resetDay: 1 }, { resetMonth: 1, resetDay: 1.5 }, { resetMonth: '1', resetDay: 1 }]) {
      expect((await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveVacationSettings', settings } } })).status).toBe(400);
    }
    for (const annualVacationDays of [-1, 367, 1.5, '30']) {
      expect((await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, annualVacationDays } } })).status).toBe(400);
    }
    for (const travelDaysBefore of [-1, 367, 1.5, '4', 4]) {
      expect((await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveAbsence', draft: { employeeId: 3, type: 'vacation', travelDaysBefore, from: '2027-02-01', to: '2027-02-03', note: '', status: 'approved' } } } })).status).toBe(400);
    }
    expect((await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveAbsence', draft: { employeeId: 3, type: 'vacation', vacationType: 'missing', from: '2027-02-01', to: '2027-02-03', note: '', status: 'approved' } } } })).status).toBe(400);
    const executor = await login('sidorov');
    expect((await call('/api/action', { method: 'POST', token: executor, body: { action: { type: 'saveVacationSettings', settings: { resetMonth: 4, resetDay: 15 } } } })).status).toBe(403);
  });

  it('сохраняет скрытие сотрудника и не блокирует Windows-вход', async () => {
    const token = await login('user');
    const result = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, hidden: true } } });
    expect(result.status).toBe(200);
    expect(result.json.data?.users.find((user) => user.employeeId === 3)).toMatchObject({ hidden: true, active: true });
    expect((await repo.read())?.users.find((user) => user.employeeId === 3)?.hidden).toBe(true);
    const entered = await call('/api/windows-login', { method: 'POST', windowsUser: 'CORP\\sidorov' });
    expect(entered.status).toBe(200);
    expect(entered.json.user).toMatchObject({ employeeId: 3 });
    const invalid = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveManagedUser', employeeId: 3, role: 'executor', active: true, hidden: 'true' } } });
    expect(invalid.status).toBe(400);
  });
  it('сообщает о состоянии', async () => {
    expect(await call('/api/health')).toEqual({ status: 200, json: { ok: true, storage: 'memory' } });
  });

  it('health отвечает 503, когда база настроена, но недоступна', async () => {
    // Настроенная, но недоступная база — частая причина «белого экрана» после публикации.
    const broken = { ...createMemoryRepo(), kind: 'sqlserver', ping: async () => { throw new Error('сеть недоступна'); } };
    const handle = createApi({ repo: broken, secret: 'test-secret' });
    const server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((done) => server.listen(0, done));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, storage: 'sqlserver', error: 'База данных недоступна.' });
    } finally {
      server.close();
    }
  });

  it('входит только учётной записью Windows: формы входа нет', async () => {
    // Входа по паролю больше нет.
    expect((await call('/api/login', { method: 'POST', body: { email: 'user@example.com', password: '123456' } })).status).toBe(404);
    const ok = await call('/api/windows-login', { method: 'POST', windowsUser: 'CORP\\sidorov' });
    expect(ok.status).toBe(200);
    expect(ok.json.user).toMatchObject({ email: 'sidorov@example.com', employeeId: 3, role: 'executor' });
    // Доменного пользователя нет в «Пользователях» — отказ с понятной причиной.
    const unknown = await call('/api/windows-login', { method: 'POST', windowsUser: 'CORP\\nobody' });
    expect(unknown.status).toBe(403);
    expect(unknown.json.error).toMatch(/CORP\\nobody.*не сопоставлена/);
    // Без доменного пользователя — 401: на него IIS запросит учётную запись Windows.
    expect((await call('/api/windows-login', { method: 'POST' })).status).toBe(401);
  });

  it('способ входа не переключается и демонстрационные данные не восстанавливаются', async () => {
    const admin = await login('user');
    expect((await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'saveAuthentication', mode: 'form', allowEmergencyForm: true } } })).status).toBe(400);
    expect((await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'reset' } } })).status).toBe(400);
    expect((await call('/api/authentication')).json).toMatchObject({ authentication: { mode: 'windows', allowEmergencyForm: false } });
  });

  it('без TC_ADMIN_LOGIN демонстрационный администратор «user» не подставляется', async () => {
    // Иначе администратором пустой базы стал бы любой доменный пользователь с логином «user».
    const empty = createMemoryRepo(undefined, { ...toData(createSeed(NOW)), users: [] });
    await withApi({ repo: empty, administratorLogin: '' }, async (url) => {
      const res = await fetch(`${url}/api/windows-login`, { method: 'POST', headers: { 'x-windows-user': 'CORP\\user' } });
      expect(res.status).toBe(403);
    });
  });

  it('без активного администратора администратором становится публикующий (TC_ADMIN_LOGIN)', async () => {
    const empty = createMemoryRepo(undefined, { ...toData(createSeed(NOW)), users: [] });
    await withApi({ repo: empty, administratorLogin: 'PRIBOY-S\\gamov' }, async (url) => {
      const res = await fetch(`${url}/api/windows-login`, { method: 'POST', headers: { 'x-windows-user': 'PRIBOY-S\\gamov' } });
      expect(res.status).toBe(200);
      const { token, user } = (await res.json()) as { token: string; user: unknown };
      expect(user).toMatchObject({ employeeId: 1, role: 'administrator' });
      const state = (await (await fetch(`${url}/api/state`, { headers: { 'x-tc-token': token } })).json()) as { data: Data };
      // Ни одного демонстрационного сотрудника: только сам публикующий.
      expect(state.data.users).toEqual([expect.objectContaining({ windowsLogin: 'PRIBOY-S\\gamov', fullName: 'PRIBOY-S\\gamov', role: 'administrator', active: true })]);
    });
  });

  it('не подставляет демонстрационного администратора, если свой администратор может войти', async () => {
    await login('user');
    await repo.update((current) => ({
      ...current!,
      users: current!.users.filter((user) => user.employeeId !== 1).map((user) => user.employeeId === 2 ? { ...user, role: 'administrator' as const } : user),
    }));
    const admin = await login('petrov@example.com');
    const users = (await call('/api/state', { token: admin })).json.data!.users;
    expect(users.some((user) => user.employeeId === 1)).toBe(false);
  });

  it('ищет сотрудника в каталоге и добавляет пользователя с доменным логином', async () => {
    const admin = await login('user');
    const found = await call('/api/directory-users?q=Кудр', { token: admin });
    expect(found.status).toBe(200);
    expect((found.json as { users: unknown[] }).users[0]).toMatchObject({ fullName: 'Кудрявцев Олег Игоревич', login: 'kudryavtsev.oi' });
    expect((await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'saveDictionary', draft: { dictionary: 'position', code: 'engineer', title: 'Инженер', order: 1 } } } })).status).toBe(200);
    const account = { employeeId: 1001, fullName: 'Кудрявцев Олег Игоревич', position: 'Инженер', windowsLogin: 'kudryavtsev.oi', email: 'kudryavtsev.oi@example.com', role: 'executor', active: true };
    const added = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'addManagedUser', account } } });
    expect(added.status).toBe(200);
    expect(added.json.data!.users).toContainEqual(account);
    const deleted = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'deleteManagedUser', employeeId: account.employeeId } } });
    expect(deleted.status).toBe(200);
    expect(deleted.json.data!.users).not.toContainEqual(account);
  });

  it('без токена или с поддельным токеном не отдаёт данные', async () => {
    const none = await call('/api/state');
    expect(none.status).toBe(403);
    expect(none.json.relogin).toBe(true);
    const forged = signToken({ email: 'x', employeeId: 1, role: 'manager' }, 'other-secret', NOW);
    expect((await call('/api/state', { token: forged })).status).toBe(403);
    const expired = signToken({ email: 'x', employeeId: 1, role: 'manager' }, `${SECRET}|windows`, new Date(2026, 0, 1));
    expect((await call('/api/state', { token: expired })).status).toBe(403);
    // Сеанс прежнего входа по паролю (подписан основным ключом) больше не действует.
    const formSession = signToken({ email: 'user@example.com', employeeId: 1, role: 'administrator' }, SECRET, NOW);
    expect((await call('/api/state', { token: formSession })).status).toBe(403);
  });

  it('хранит изменения', async () => {
    const token = await login('user@example.com');
    const first = await call('/api/state', { token });
    expect(first.json.data!.absences.length).toBeGreaterThan(0);
    const draft = { employeeId: 4, type: 'trip', from: '2026-10-12', to: '2026-10-14', status: 'approved', note: 'Филиал' };
    const saved = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveAbsence', draft } } });
    expect(saved.status).toBe(200);
    const again = await call('/api/state', { token });
    expect(again.json.data!.absences.some((a) => a.employeeId === 4 && a.from === '2026-10-12' && a.decidedBy === 1)).toBe(true);
  });

  it('обнуляет показатели: удаляет отчёты, а остальным ролям отказывает', async () => {
    const admin = await login('user@example.com');
    const before = (await call('/api/state', { token: admin })).json.data!.reports;
    expect(before.length).toBeGreaterThan(1);
    // Исполнитель и руководитель без права «Оценка» показатели не обнуляют.
    for (const who of ['sidorov@example.com', 'petrov@example.com']) {
      const denied = await call('/api/action', { method: 'POST', token: await login(who), body: { action: { type: 'resetScores' } } });
      expect(denied.status).toBe(403);
    }
    expect((await call('/api/state', { token: admin })).json.data!.reports).toHaveLength(before.length);
    // Неверная дата отклоняется.
    expect((await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'resetScores', before: 'вчера' } } })).status).toBe(400);
    // Отчёты недель до даты.
    const cut = before[before.length - 1].weekStart;
    const part = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'resetScores', before: cut } } });
    expect(part.status).toBe(200);
    expect(part.json.data!.reports.map((r) => r.weekStart)).toEqual([cut]);
    // Все отчёты; повторное обнуление пустого списка — не ошибка.
    for (let i = 0; i < 2; i++) {
      const all = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'resetScores' } } });
      expect(all.status).toBe(200);
      expect(all.json.data!.reports).toEqual([]);
    }
    expect((await call('/api/state', { token: admin })).json.data!.tasks.length).toBeGreaterThan(0);
  });

  it('сохраняет позиции плана и возвращает их в общем состоянии', async () => {
    const token = await login('user');
    const saved = await call('/api/action', { method: 'POST', token, body: { action: { type: 'savePlanRow', draft: { id: '1.9', title: 'Новая позиция', isHeader: false, baseScore: 3 } } } });
    expect(saved.status).toBe(200);
    expect(saved.json.data!.planRows).toContainEqual({ id: '1.9', title: 'Новая позиция', isHeader: false, baseScore: 3 });
    const again = await call('/api/state', { token });
    expect(again.json.data!.planRows).toContainEqual({ id: '1.9', title: 'Новая позиция', isHeader: false, baseScore: 3 });
  });

  it('проверяет права на сервере', async () => {
    // Чужую задачу исполнителю сервер не отдаёт вовсе, но и по известному идентификатору её не удалить.
    const admin = await login('user@example.com');
    const all = await call('/api/state', { token: admin });
    const foreign = all.json.data!.tasks.find((t) => !t.assigneeIds.includes(3))!;
    const token = await login('sidorov@example.com');
    const { json } = await call('/api/state', { token });
    expect(json.data!.tasks.some((t) => t.id === foreign.id)).toBe(false);
    const del = await call('/api/action', { method: 'POST', token, body: { action: { type: 'deleteTask', id: foreign.id } } });
    expect(del.status).toBe(403);
    const report = await call('/api/action', { method: 'POST', token, body: { action: { type: 'submitReport', weekStart: '2026-09-11T00:00:00.000Z' } } });
    expect(report.status).toBe(403);
    const after = await call('/api/state', { token: admin });
    expect(after.json.data!.tasks.some((t) => t.id === foreign.id)).toBe(true);
  });

  it('отдаёт задачи по иерархии: подчинённый — свои, руководитель — подразделения, администратор — все', async () => {
    const adminTasks = (await call('/api/state', { token: await login('user@example.com') })).json.data!.tasks;
    const executor = (await call('/api/state', { token: await login('sidorov@example.com') })).json.data!.tasks;
    const manager = (await call('/api/state', { token: await login('petrov@example.com') })).json.data!.tasks;
    expect(adminTasks.length).toBeGreaterThan(executor.length);
    expect(executor.length).toBeGreaterThan(0);
    expect(executor.every((t) => t.assigneeIds.includes(3))).toBe(true);
    // Петров из «Руководства» получает задачи всех дочерних отделений отдела.
    expect(manager.map((task) => task.id)).toEqual(adminTasks.map((task) => task.id));
    expect(manager.some((task) => task.assigneeIds.includes(3))).toBe(true);
  });

  it('настройка руководства сохраняется, применяется на сервере и не выдаётся исполнителю', async () => {
    const admin = await login('user');
    const deputy = await login('petrov');
    const save = (managesParent: unknown, token = admin) => call('/api/action', { method: 'POST', token,
      body: { action: { type: 'saveUnit', draft: { id: 'g-1', parentId: 'u-dept-dev', kind: 'section', name: 'Координация', managesParent } } } });
    expect((await save(true)).status).toBe(200);
    expect((await repo.read())!.units!.find((unit) => unit.id === 'g-1')?.managesParent).toBe(true);
    expect((await call('/api/state', { token: deputy })).json.data!.tasks.some((task) => task.assigneeIds.includes(3))).toBe(true);
    expect((await save(false)).status).toBe(200);
    expect((await call('/api/state', { token: deputy })).json.data!.tasks.every((task) => task.assigneeIds.some((id) => id === 1 || id === 2))).toBe(true);
    expect((await save('yes')).status).toBe(400);
    expect((await save(true, await login('sidorov'))).status).toBe(403);
  });

  it('исполнитель создаёт заявку только на себя, даже если прислал чужой id', async () => {
    const token = await login('sidorov@example.com');
    await call('/api/state', { token });
    const draft = { employeeId: 1, type: 'vacation', from: '2026-11-02', to: '2026-11-06', status: 'approved', note: '' };
    const { json } = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveAbsence', draft } } });
    expect(json.data!.absences.find((a) => a.from === '2026-11-02')).toMatchObject({ employeeId: 3, status: 'request' });
  });

  it('отклоняет перевёрнутые сроки задачи и события', async () => {
    // Интерфейс это проверяет, но сервер данным клиента не доверяет: запрос может прийти и мимо него.
    const token = await login('user@example.com');
    const state = await call('/api/state', { token });
    const task = state.json.data!.tasks[0];
    const reversed = await call('/api/action', {
      method: 'POST',
      token,
      body: { action: { type: 'saveTask', draft: { ...task, start: '2026-09-20T12:00:00.000Z', end: '2026-09-18T09:00:00.000Z' } } },
    });
    expect(reversed.status).toBe(400);
    expect(reversed.json.error).toContain('окончание раньше начала');

    const absence = await call('/api/action', {
      method: 'POST',
      token,
      body: { action: { type: 'saveAbsence', draft: { employeeId: 4, type: 'vacation', from: '2026-12-10', to: '2026-12-01', status: 'approved', note: '' } } },
    });
    expect(absence.status).toBe(400);
    expect(absence.json.error).toContain('последний день раньше первого');

    // Одинаковые даты — это один день, их отклонять нельзя.
    const sameDay = await call('/api/action', {
      method: 'POST',
      token,
      body: { action: { type: 'saveAbsence', draft: { employeeId: 4, type: 'dayoff', from: '2026-12-10', to: '2026-12-10', status: 'approved', note: '' } } },
    });
    expect(sameDay.status).toBe(200);
    const after = await call('/api/state', { token });
    expect(after.json.data!.tasks.find((t) => t.id === task.id)!.end).toBe(task.end);
  });

  it('отклоняет неверные данные с понятной причиной', async () => {
    const token = await login('user@example.com');
    await call('/api/state', { token });
    const junk = await call('/api/action', { method: 'POST', token, body: { action: { type: 'saveTask', draft: { title: 1 } } } });
    expect(junk.status).toBe(400);
    const unknown = await call('/api/action', { method: 'POST', token, body: { action: { type: 'login' } } });
    expect(unknown.status).toBe(400);
    const overlap = await call('/api/action', {
      method: 'POST',
      token,
      body: { action: { type: 'saveAbsence', draft: { employeeId: 2, type: 'vacation', from: '2026-09-16', to: '2026-09-17', status: 'approved', note: '' } } },
    });
    expect(overlap.status).toBe(400);
    expect(overlap.json.error).toMatch(/пересекаются/);
  });

  it('при отказе ничего не сохраняет', async () => {
    const token = await login('user@example.com');
    const before = (await call('/api/state', { token })).json.data!;
    await call('/api/action', { method: 'POST', token, body: { action: { type: 'deleteAbsence', id: 'нет-такого' } } });
    const after = (await call('/api/state', { token })).json.data!;
    expect(after).toEqual(before);
  });

  it('последовательные правки разных пользователей не теряются', async () => {
    const boss = await login('user@example.com');
    const worker = await login('sidorov@example.com');
    await call('/api/state', { token: boss });
    await Promise.all([
      call('/api/action', { method: 'POST', token: boss, body: { action: { type: 'sendMessage', text: 'Первое' } } }),
      call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'sendMessage', text: 'Второе' } } }),
    ]);
    const texts = (await call('/api/state', { token: boss })).json.data!.messages.map((m) => m.text);
    expect(texts).toEqual(expect.arrayContaining(['Первое', 'Второе']));
  });

  it('отметка «прочитано» — своя, по серверному времени, чужие не выдаются', async () => {
    const boss = await login('user@example.com');
    const worker = await login('sidorov@example.com');
    await call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'markChatRead' } } });
    const res = await call('/api/action', { method: 'POST', token: boss, body: { action: { type: 'markChatRead', now: '2000-01-01' } } });
    expect(res.status).toBe(200);
    const reads = res.json.data!.chatReads!;
    expect(reads.map((r) => r.employeeId)).toEqual([1]);
    expect(reads[0]!.readAt > '2020').toBe(true);
    expect((await call('/api/state', { token: worker })).json.data!.chatReads!.map((r) => r.employeeId)).toEqual([3]);
  });

  it('хранит просмотры отдельных сообщений и отдаёт их только автору', async () => {
    const boss = await login('user@example.com');
    const worker = await login('sidorov@example.com');
    const sent = await call('/api/action', { method: 'POST', token: boss, body: { action: { type: 'sendMessage', text: 'Просмотр конкретного сообщения' } } });
    const message = sent.json.data!.messages.find((m) => m.text === 'Просмотр конкретного сообщения')!;
    expect(sent.json.data!.chatViewers![message.id]).toEqual([]);
    await call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'markChatRead' } } });
    expect((await call('/api/state', { token: boss })).json.data!.chatViewers![message.id]).toEqual([]);
    const view = { type: 'markMessagesViewed', ids: [message.id, message.id, 'несуществующее'], employeeId: 7 };
    await call('/api/action', { method: 'POST', token: worker, body: { action: view } });
    await call('/api/action', { method: 'POST', token: worker, body: { action: view } });
    const author = (await call('/api/state', { token: boss })).json.data!;
    expect(author.chatViewers![message.id]).toEqual([3]);
    expect(author.messageViews).toEqual([]);
    const reader = (await call('/api/state', { token: worker })).json.data!;
    expect(reader.chatViewers![message.id]).toBeUndefined();
    expect(reader.messageViews).toEqual([{ messageId: message.id, employeeId: 3 }]);
    expect((await repo.read())!.messageViews).toEqual([{ messageId: message.id, employeeId: 3 }]);
    await call('/api/action', { method: 'POST', token: boss, body: { action: { type: 'deleteMessage', id: message.id } } });
    expect((await repo.read())!.messageViews).toEqual([]);
  });

  it('передаёт список просмотревших только автору сообщения, не раскрывая чужие отметки времени', async () => {
    const boss = await login('user@example.com');
    const worker = await login('sidorov@example.com');
    const sent = await call('/api/action', { method: 'POST', token: boss, body: { action: { type: 'sendMessage', text: 'Проверка просмотров' } } });
    const message = sent.json.data!.messages.find((m) => m.text === 'Проверка просмотров')!;
    expect(sent.json.data!.chatViewers![message.id]).toEqual([]);
    await call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'markMessagesViewed', ids: [message.id] } } });
    const authorData = (await call('/api/state', { token: boss })).json.data!;
    expect(authorData.chatViewers![message.id]).toEqual([3]);
    expect(authorData.chatReads!.map((r) => r.employeeId)).toEqual([1]);
    const otherData = (await call('/api/state', { token: worker })).json.data!;
    expect(otherData.chatViewers![message.id]).toBeUndefined();
  });

  it('пустая база получает справочники без тестовых данных; войти можно администратором по умолчанию', async () => {
    repo = createMemoryRepo();
    const admin = await login('user@example.com');
    const { json } = await call('/api/state', { token: admin });
    expect(json.data!.tasks).toEqual([]);
    expect(json.data!.messages).toEqual([]);
    expect(json.data!.absences).toEqual([]);
    expect(json.data!.entitlements).toEqual([]);
    expect(json.data!.reports).toEqual([]);
    expect(json.data!.users.map((u) => u.email)).toEqual(['user@example.com']);
    // Справочники и роли нужны для работы и записываются.
    expect(json.data!.dictionaries.length).toBeGreaterThan(0);
    expect(json.data!.roles.length).toBeGreaterThan(0);
    // Сохранение не подмешивает демоданные.
    await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'sendMessage', text: 'Первое сообщение' } } });
    const after = (await call('/api/state', { token: admin })).json.data!;
    expect(after.messages.map((m) => m.text)).toEqual(['Первое сообщение']);
    expect(after.tasks).toEqual([]);
    // Из подразделений — только ведомство, управление и отдел, без демонстрационных групп.
    expect(after.units!.map((u) => u.kind).sort()).toEqual(['department', 'directorate', 'organization']);
  });

  it('удаляет сообщение переписки только с правом «Переписка: удалять сообщения»', async () => {
    const admin = await login('user@example.com');
    const worker = await login('sidorov@example.com');
    const sent = await call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'sendMessage', text: 'Лишнее сообщение' } } });
    const message = sent.json.data!.messages.find((m) => m.text === 'Лишнее сообщение')!;
    // Исполнитель удалить не может — даже своё сообщение.
    expect((await call('/api/action', { method: 'POST', token: worker, body: { action: { type: 'deleteMessage', id: message.id } } })).status).toBe(403);
    const removed = await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'deleteMessage', id: message.id } } });
    expect(removed.status).toBe(200);
    expect(removed.json.data!.messages.some((m) => m.id === message.id)).toBe(false);
    // Повторное удаление того же сообщения ничего не меняет.
    expect((await call('/api/action', { method: 'POST', token: admin, body: { action: { type: 'deleteMessage', id: message.id } } })).status).toBe(403);
  });

  it('неизвестный адрес — 404', async () => {
    expect((await call('/api/nothing')).status).toBe(404);
  });
});
