// HTTP API приложения. Работает в IIS (server/iis.ts) и внутри сервера разработки Vite (server/dev.ts).
//   POST /api/windows-login                → { token, user } — вход только доменной учётной записью Windows
//   GET  /api/state                        → { data }
//   POST /api/action  { action }           → { data }
//   GET  /api/health                       → { ok, storage } либо 503, если база не отвечает
//   GET  /api/notices?since=ISO            → { notices, now } — новые уведомления вошедшего сотрудника
//   GET  /api/windows-check                → что сервер видит в запросе для входа через Windows (администратору)
// Токен сеанса передаётся в заголовке X-TC-Token (прежний Authorization: Bearer тоже принимается).
// Ответ 401 — только запрос учётной записи Windows: IIS добавляет к нему WWW-Authenticate, и браузер
// входит доменной учётной записью. Истёкший сеанс и неверный пароль — 403 (сеанс — с признаком relogin),
// иначе за ними тоже последовал бы запрос Windows.
// Изменения выполняет тот же редьюсер, что и в браузере, с пользователем из подписанного токена,
// поэтому права проверяются на сервере независимо от интерфейса.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { validDayoffAccrued, validateAbsence, type AbsenceDraft } from '../src/lib/absences';
import { applyAbsenceStroke, strokeError, type AbsenceStroke } from '../src/lib/absenceBrush';
import { validHoliday } from '../src/lib/holidays';
import { DEFAULT_ROLES, DEFAULT_SCORING, DEFAULT_USERS, effectiveUser, hasPermission, PERMISSIONS, sessionUser, migrateAccess } from '../src/lib/access';
import { CATEGORIES, employeeById, planRows, syncCategories, syncStaff } from '../src/lib/data';
import { DEFAULT_UNITS, MAIN_DEPARTMENT_ID } from '../src/lib/units';
import { validateTask, type TaskDraft } from '../src/lib/logic';
import { tripLinksError } from '../src/lib/taskTrips';
import { fromData, PERSISTED, reducer, toData, type Action } from '../src/lib/reducer';
import { DEFAULT_DICTIONARIES } from '../src/lib/seed';
import { DEFAULT_TEMPLATES } from '../src/lib/templates';
import { addDefaultVacationTypes, annualVacationCode, validVacationDays, validVacationSettings, vacationTypeCode, vacationTypes } from '../src/lib/vacations';
import { dutyTypeCode, dutyTypes, eventTypeExists, withDutyTypes } from '../src/lib/eventTypes';
import type { VacationSettings } from '../src/lib/types';
import { normalizePeriodSettings, validPeriodSettings, validReportRange } from '../src/lib/periods';
import type { Absence, Data, DictionaryKind, Entitlement, ManagedUser, Permission, Role, ScoringSettings, UnitKind, User } from '../src/lib/types';
import { signToken, verifyToken } from './auth';
import type { Repo } from './repo';
import { DatabaseConnectionError, type DatabaseConnectionControl } from './databaseConnection';
import type { ActiveDirectory } from './activeDirectory';
import type { WindowsAuthCheck } from './windowsAuth';
import { dayKey, detectEvents, hourOf, overdueNotice, type NoticeEvent } from '../src/lib/notify';
import { newId } from '../src/lib/reducer';
import { scopeOf, visibleReports, visibleTasks } from '../src/lib/visibility';

export class HttpError extends Error {
  status: number;
  /** Дополнительные поля ответа. */
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Сеанс недействителен: клиент выходит и показывает экран входа. */
const sessionError = (message: string) => new HttpError(403, message, { relogin: true });

type Options = {
  repo: Repo;
  connection?: DatabaseConnectionControl;
  secret: string;
  now?: () => Date;
  /** Returns an identity only after a trusted proxy has completed Windows authentication. */
  windowsIdentity?: (req: IncomingMessage) => string | null;
  /** Разбор запроса для страницы проверки Windows-входа в администрировании. */
  windowsCheck?: (req: IncomingMessage) => WindowsAuthCheck;
  directory?: ActiveDirectory;
  /** Учётная запись Windows публикующего (TC_ADMIN_LOGIN): администратор, если войти больше некому. */
  administratorLogin?: string;
};

const MAX_BODY = 256 * 1024;

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
};

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Слишком большой запрос.');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Тело запроса — не JSON.');
  }
};

// ——— Проверка входящих данных: редьюсер доверяет форме объектов, поэтому мусор отсекается здесь. ———

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 2000) => typeof v === 'string' && v.length <= max;
const isoDate = (v: unknown) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
const dateKey = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const bad = (what: string): never => {
  throw new HttpError(400, `Неверные данные: ${what}.`);
};

const checkTaskDraft = (d: unknown, data: Data): TaskDraft => {
  if (!isObj(d)) return bad('задача');
  if (d.id !== undefined && !str(d.id, 100)) bad('идентификатор задачи');
  if (!str(d.title, 300)) bad('название');
  const rows = data.planRows ?? planRows;
  if (d.rowId !== null && !(typeof d.rowId === 'string' && rows.some((row) => row.id === d.rowId))) bad('позиция плана');
  if (d.category !== null && !CATEGORIES.some((c) => c.key === d.category)) bad('категория');
  if (!Array.isArray(d.assigneeIds) || d.assigneeIds.length > 20 || !d.assigneeIds.every((a) => typeof a === 'number' && employeeById.has(a))) bad('исполнители');
  if (!isoDate(d.start) || !isoDate(d.end)) bad('сроки');
  // Порядок дат проверяется и здесь: в интерфейсе он тоже проверяется, но сервер данным клиента не доверяет.
  if (new Date(d.end as string) < new Date(d.start as string)) bad('сроки: окончание раньше начала');
  if (!str(d.docName, 300) || !str(d.docNumber, 100) || !str(d.result, 4000)) bad('документ или результат');
  if (d.local !== undefined && typeof d.local !== 'boolean') bad('признак личной заметки');
  if (typeof d.done !== 'boolean') bad('отметка об исполнении');
  if (d.score !== null && typeof d.score !== 'number') bad('баллы');
  if (d.tripAbsenceIds !== undefined && (!Array.isArray(d.tripAbsenceIds) || d.tripAbsenceIds.length > 20 || !d.tripAbsenceIds.every((id) => str(id, 100)))) bad('связи с командировками');
  const draft: TaskDraft = {
    ...(d.id ? { id: d.id as string } : {}),
    title: d.title as string,
    ...(d.local === true ? { local: true } : {}),
    rowId: d.rowId as string | null,
    category: d.category as TaskDraft['category'],
    assigneeIds: d.assigneeIds as number[],
    ...(d.tripAbsenceIds !== undefined ? { tripAbsenceIds: d.tripAbsenceIds as string[] } : {}),
    start: new Date(d.start as string).toISOString(),
    end: new Date(d.end as string).toISOString(),
    docName: d.docName as string,
    docNumber: d.docNumber as string,
    result: d.result as string,
    done: d.done as boolean,
    score: d.score as number | null,
  };
  const errors = Object.values(validateTask(draft));
  if (errors.length) throw new HttpError(400, errors[0]!);
  const tripError = tripLinksError(draft, data.absences, data.tasks.find((task) => task.id === draft.id)?.tripAbsenceIds);
  if (tripError) throw new HttpError(400, tripError);
  return draft;
};

const checkAbsenceDraft = (d: unknown, data: Data, now: Date): AbsenceDraft => {
  if (!isObj(d)) return bad('отсутствие');
  if (d.id !== undefined && !str(d.id, 100)) bad('идентификатор отсутствия');
  if (typeof d.employeeId !== 'number' || !employeeById.has(d.employeeId)) bad('сотрудник');
  if (!eventTypeExists(d.type, data.dictionaries)) bad('вид события');
  if (!dateKey(d.from) || (d.to !== null && !dateKey(d.to))) bad('даты');
  if (d.to !== null && (d.to as string) < (d.from as string)) bad('даты: последний день раньше первого');
  if (!['request', 'approved', 'rejected'].includes(d.status as string)) bad('статус');
  if (!str(d.note, 500)) bad('комментарий');
  const vacationType = vacationTypeCode(d as AbsenceDraft, data.dictionaries);
  const dutyType = dutyTypeCode(d as AbsenceDraft, data.dictionaries);
  if (d.type === 'duty' && !dutyTypes(data.dictionaries).some((e) => e.code === dutyType)) bad('вид дежурства');
  if (d.type === 'vacation' && !vacationTypes(data.dictionaries).some((e) => e.code === vacationType)) bad('тип отпуска');
  if (d.type === 'vacation' && [d.travelDaysBefore, d.travelDaysAfter].some((n) => n !== undefined && !validVacationDays(n as number))) bad('дни на дорогу (целые числа от 0 до 366)');
  const draft: AbsenceDraft = {
    ...(d.id ? { id: d.id as string } : {}),
    employeeId: d.employeeId as number,
    type: d.type as AbsenceDraft['type'],
    ...(d.type === 'duty' ? { dutyType } : {}),
    ...(d.type === 'vacation' ? { vacationType } : {}),
    ...(d.type === 'vacation' ? { travelDaysBefore: (d.travelDaysBefore as number | undefined) ?? 0, travelDaysAfter: (d.travelDaysAfter as number | undefined) ?? 0 } : {}),
    from: d.from as string,
    to: d.to as string | null,
    status: d.status as AbsenceDraft['status'],
    note: d.note as string,
  };
  const errors = Object.values(validateAbsence(draft, data.absences, now));
  if (errors.length) throw new HttpError(400, errors[0]!);
  return draft;
};

/** Проверяет форму действия и подставляет серверное время. */
export const parseAction = (raw: unknown, data: Data, now: Date): Action => {
  if (!isObj(raw) || typeof raw.type !== 'string' || !PERSISTED.includes(raw.type as Action['type'])) bad('действие');
  const a = raw as Record<string, unknown>;
  switch (a.type) {
    case 'saveTask': {
      if (a.newTrips !== undefined && (!Array.isArray(a.newTrips) || a.newTrips.length > 20)) bad('новые командировки');
      const temporary: Absence[] = [];
      const newTrips = ((a.newTrips ?? []) as unknown[]).map((value) => {
        const draft = checkAbsenceDraft(value, { ...data, absences: [...data.absences, ...temporary] }, now);
        if (!draft.id || draft.type !== 'trip' || draft.status === 'rejected' || [...data.absences, ...temporary].some((item) => item.id === draft.id)) bad('новая командировка');
        temporary.push({ ...draft, id: draft.id!, createdAt: now.toISOString(), decidedBy: null });
        return draft;
      });
      return { type: 'saveTask', draft: checkTaskDraft(a.draft, { ...data, absences: [...data.absences, ...temporary] }), ...(newTrips.length ? { newTrips } : {}), now };
    }
    case 'deleteTask':
      if (!str(a.id, 100)) bad('идентификатор задачи');
      return { type: 'deleteTask', id: a.id as string };
    case 'submitReport': {
      if (!isoDate(a.weekStart)) bad('неделя отчёта');
      if (a.periodEnd !== undefined && (!isoDate(a.periodEnd) || !validReportRange(new Date(a.weekStart as string), new Date(a.periodEnd as string)))) bad('конец отчётного периода');
      return { type: 'submitReport', weekStart: new Date(a.weekStart as string), ...(a.periodEnd !== undefined ? { periodEnd: new Date(a.periodEnd as string) } : {}), now };
    }
    case 'markChatRead':
      return { type: 'markChatRead', now };
    case 'markMessagesViewed':
      if (!Array.isArray(a.ids) || a.ids.length > 100 || !a.ids.every((id) => str(id, 100))) bad('сообщения');
      return { type: 'markMessagesViewed', ids: a.ids as string[] };
    case 'sendMessage':
      if (!str(a.text, 1000)) bad('сообщение');
      return { type: 'sendMessage', text: a.text as string, now };
    case 'deleteMessage':
      if (!str(a.id, 100)) bad('идентификатор сообщения');
      return { type: 'deleteMessage', id: a.id as string };
    case 'paintAbsences': {
      if (!isObj(a.stroke)) bad('движение кисти');
      const s = a.stroke as unknown as AbsenceStroke;
      const error = strokeError(s, data.dictionaries);
      if (error) throw new HttpError(400, error);
      return { type: 'paintAbsences', stroke: { employeeId: s.employeeId, type: s.type, from: s.from, to: s.to, mode: s.mode,
        ...(s.type === 'vacation' ? { vacationType: vacationTypeCode(s, data.dictionaries) } : {}),
        ...(s.type === 'duty' ? { dutyType: dutyTypeCode(s, data.dictionaries) } : {}),
      }, now };
    }
    case 'saveAbsence': {
      if (a.taskLinks !== undefined && (!Array.isArray(a.taskLinks) || a.taskLinks.length > 1000
        || !a.taskLinks.every((change) => isObj(change) && str(change.taskId, 100) && typeof change.linked === 'boolean' && data.tasks.some((task) => task.id === change.taskId))
        || new Set(a.taskLinks.map((change) => (change as { taskId: string }).taskId)).size !== a.taskLinks.length)) bad('связанные задачи');
      return { type: 'saveAbsence', draft: checkAbsenceDraft(a.draft, data, now), ...(a.taskLinks !== undefined ? { taskLinks: a.taskLinks as { taskId: string; linked: boolean }[] } : {}), now };
    }
    case 'deleteAbsence':
      if (!str(a.id, 100)) bad('идентификатор отсутствия');
      return { type: 'deleteAbsence', id: a.id as string };
    case 'decideAbsence':
      if (!str(a.id, 100) || (a.status !== 'approved' && a.status !== 'rejected')) bad('решение по заявке');
      return { type: 'decideAbsence', id: a.id as string, status: a.status as 'approved' | 'rejected' };
    case 'saveEntitlement': {
      const e = a.entitlement;
      if (!isObj(e) || typeof e.employeeId !== 'number' || !employeeById.has(e.employeeId)) bad('нормы сотрудника');
      const n = e as Record<string, unknown>;
      const nums = ['year', 'vacationDays', 'carriedOver', 'dayoffAccrued'].every(
        (k) => typeof n[k] === 'number' && Number.isFinite(n[k]) && (n[k] as number) >= 0 && (n[k] as number) <= 3000,
      );
      if (!nums) bad('нормы сотрудника');
      if (a.dayoffYear !== undefined && (typeof a.dayoffYear !== 'number' || !Number.isInteger(a.dayoffYear) || a.dayoffYear < 1900 || a.dayoffYear > 3000)) bad('год нормы отгулов');
      return { type: 'saveEntitlement', entitlement: e as unknown as Entitlement, ...(a.dayoffYear !== undefined ? { dayoffYear: a.dayoffYear as number } : {}), now };
    }
    case 'saveVacationSettings': {
      if (!isObj(a.settings) || !validVacationSettings(a.settings as VacationSettings)) bad('дату ежегодного сброса отпусков');
      return { type: 'saveVacationSettings', settings: { resetMonth: (a.settings as VacationSettings).resetMonth, resetDay: (a.settings as VacationSettings).resetDay } };
    }
    case 'saveHoliday': {
      if (!isObj(a.holiday) || !validHoliday(a.holiday as unknown as import('../src/lib/holidays').Holiday)) bad('праздничный день');
      return { type: 'saveHoliday', holiday: { date: (a.holiday as { date: string }).date, description: (a.holiday as { description: string }).description } };
    }
    case 'deleteHoliday':
      if (!dateKey(a.date)) bad('дату праздника');
      return { type: 'deleteHoliday', date: a.date as string };
    case 'savePeriodSettings':
      if (!validPeriodSettings(a.settings)) bad('настройки планового и отчётного периода');
      return { type: 'savePeriodSettings', settings: normalizePeriodSettings(a.settings as import('../src/lib/types').PeriodSettings) };
    case 'saveDictionary': {
      const draft = a.draft;
      if (!isObj(draft)) bad('значение справочника');
      const entry = draft as Record<string, unknown>;
      if (entry.id !== undefined && !str(entry.id, 100)) bad('идентификатор значения');
      if (!['taskCategory', 'absenceType', 'taskStatus', 'vacationType', 'dutyType', 'position', 'rank'].includes(entry.dictionary as string)) bad('справочник');
      if (entry.order !== undefined && (!Number.isInteger(entry.order) || (entry.order as number) < 1 || (entry.order as number) > 1000000)) bad('порядок значения');
      if (entry.color !== undefined && (typeof entry.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(entry.color))) bad('цвет значения');
      if (!str(entry.code, 48) || !str(entry.title, 160)) bad('код или название значения');
      return {
        type: 'saveDictionary',
        draft: {
          ...(entry.id ? { id: entry.id as string } : {}),
          dictionary: entry.dictionary as DictionaryKind,
          code: entry.code as string,
          title: entry.title as string,
          ...(typeof entry.color === 'string' ? { color: entry.color } : {}),
          ...(typeof entry.order === 'number' ? { order: entry.order } : {}),
        },
      };
    }
    case 'deleteDictionary':
      if (!str(a.id, 100)) bad('идентификатор значения');
      return { type: 'deleteDictionary', id: a.id as string };
    case 'savePlanRow': {
      if (!isObj(a.draft)) bad('позиция плана');
      const draft = a.draft as Record<string, unknown>;
      if (draft.originalId !== undefined && !str(draft.originalId, 48)) bad('исходный код позиции');
      if (!str(draft.id, 48) || !String(draft.id).trim() || !str(draft.title, 200) || !String(draft.title).trim()) bad('код или название позиции');
      if (typeof draft.isHeader !== 'boolean' || typeof draft.baseScore !== 'number' || !Number.isFinite(draft.baseScore)) bad('тип или вес позиции');
      return { type: 'savePlanRow', draft: { ...(draft.originalId ? { originalId: draft.originalId as string } : {}), id: draft.id as string, title: draft.title as string, isHeader: draft.isHeader as boolean, baseScore: draft.baseScore as number } };
    }
    case 'deletePlanRow':
      if (!str(a.id, 48)) bad('код позиции плана');
      return { type: 'deletePlanRow', id: a.id as string };
    case 'saveManagedUser':
      if (typeof a.employeeId !== 'number' || !data.users.some((user) => user.employeeId === a.employeeId)) bad('пользователь');
      if (a.hidden !== undefined && typeof a.hidden !== 'boolean') bad('скрытие сотрудника');
      if (a.annualVacationDays !== undefined && !validVacationDays(a.annualVacationDays as number)) bad('ежегодную норму отпуска (целое число от 0 до 366)');
      if (a.vacationTypeDays !== undefined && (!isObj(a.vacationTypeDays) || !Object.hasOwn(a.vacationTypeDays, annualVacationCode(data.dictionaries ?? DEFAULT_DICTIONARIES)) || Object.entries(a.vacationTypeDays).some(([code, days]) => !(data.dictionaries ?? DEFAULT_DICTIONARIES).some((d) => d.dictionary === 'vacationType' && d.code === code) || !validVacationDays(days as number)))) bad('нормы типов отпуска');
      if (a.dayoffAccrued !== undefined && !validDayoffAccrued(a.dayoffAccrued as number)) bad('начисленные вручную отгулы (целое число от 0 до 3000)');
      if (!(data.roles ?? DEFAULT_ROLES).some((r) => r.role === a.role) || typeof a.active !== 'boolean' || (a.windowsLogin !== undefined && (!str(a.windowsLogin, 128) || !(a.windowsLogin as string).trim()))) bad('роль или Windows-логин пользователя');
      if (a.unitId !== undefined && (typeof a.unitId !== 'string' || (a.unitId !== '' && !(data.units ?? DEFAULT_UNITS).some((u) => u.id === a.unitId)))) bad('подразделение пользователя');
      if (a.fullName !== undefined && (!str(a.fullName, 200) || !String(a.fullName).trim())) bad('ФИО сотрудника');
      if (a.rank !== undefined && !str(a.rank, 200)) bad('звание сотрудника');
      if (a.position !== undefined && !str(a.position, 200)) bad('должность сотрудника');
      if (a.email !== undefined && (!str(a.email, 200) || !String(a.email).trim())) bad('электронную почту сотрудника');
      return {
        type: 'saveManagedUser',
        employeeId: a.employeeId as number,
        role: a.role as Role,
        active: a.active as boolean,
        ...(a.hidden !== undefined ? { hidden: a.hidden as boolean } : {}),
        ...(a.annualVacationDays !== undefined ? { annualVacationDays: a.annualVacationDays as number } : {}),
        ...(a.vacationTypeDays !== undefined ? { vacationTypeDays: a.vacationTypeDays as Record<string, number> } : {}),
        ...(a.dayoffAccrued !== undefined ? { dayoffAccrued: a.dayoffAccrued as number } : {}),
        now,
        ...(a.windowsLogin !== undefined ? { windowsLogin: a.windowsLogin as string } : {}),
        ...(a.unitId !== undefined ? { unitId: a.unitId as string } : {}),
        ...(a.fullName !== undefined ? { fullName: a.fullName as string } : {}),
        ...(a.position !== undefined ? { position: a.position as string } : {}),
        ...(a.rank !== undefined ? { rank: a.rank as string } : {}),
        ...(a.email !== undefined ? { email: a.email as string } : {}),
      };
    case 'addManagedUser': {
      if (!isObj(a.account)) bad('пользователь');
      const account = a.account as Record<string, unknown>;
      if (typeof account.employeeId !== 'number' || !Number.isInteger(account.employeeId) || account.employeeId < 1) bad('идентификатор пользователя');
      if (!str(account.fullName, 200) || !String(account.fullName).trim() || !str(account.position, 200) || !str(account.email, 200) || !str(account.windowsLogin, 128) || !String(account.windowsLogin).trim()) bad('данные пользователя');
      if (account.rank !== undefined && !str(account.rank, 200)) bad('звание сотрудника');
      if (!(data.roles ?? DEFAULT_ROLES).some((r) => r.role === account.role) || typeof account.active !== 'boolean') bad('роль пользователя');
      if (account.hidden !== undefined && typeof account.hidden !== 'boolean') bad('скрытие сотрудника');
      if (account.annualVacationDays !== undefined && !validVacationDays(account.annualVacationDays as number)) bad('ежегодную норму отпуска (целое число от 0 до 366)');
      if (account.unitId !== undefined && (typeof account.unitId !== 'string' || !(data.units ?? DEFAULT_UNITS).some((u) => u.id === account.unitId))) bad('подразделение пользователя');
      return { type: 'addManagedUser', account: account as unknown as ManagedUser };
    }
    case 'saveUnit': {
      if (!isObj(a.draft)) bad('подразделение');
      const d = a.draft as Record<string, unknown>;
      if (d.id !== undefined && !str(d.id, 100)) bad('идентификатор подразделения');
      if (!['organization', 'directorate', 'department', 'section'].includes(d.kind as string)) bad('уровень подразделения');
      if (!str(d.name, 200) || !String(d.name).trim()) bad('название подразделения');
      if (d.parentId !== null && !str(d.parentId, 100)) bad('вышестоящее подразделение');
      if (d.managesParent !== undefined && typeof d.managesParent !== 'boolean') bad('руководство подразделения');
      if (d.order !== undefined && (!Number.isInteger(d.order) || (d.order as number) < 1 || (d.order as number) > 1000000)) bad('порядок подразделения');
      return { type: 'saveUnit', draft: { ...(d.id ? { id: d.id as string } : {}), parentId: d.parentId as string | null, kind: d.kind as UnitKind, name: d.name as string,
        ...(d.order !== undefined ? { order: d.order as number } : {}), ...(d.managesParent !== undefined ? { managesParent: d.managesParent as boolean } : {}) } };
    }
    case 'saveTemplate': {
      if (!isObj(a.draft)) bad('шаблон');
      const d = a.draft as Record<string, unknown>;
      if (d.id !== undefined && !str(d.id, 100)) bad('идентификатор шаблона');
      if (!str(d.name, 160) || !String(d.name).trim() || !str(d.body, 20000) || !String(d.body).trim()) bad('название или текст шаблона');
      if (d.scope !== 'planning' && d.scope !== 'reports') bad('раздел шаблона');
      return { type: 'saveTemplate', draft: { ...(d.id ? { id: d.id as string } : {}), name: d.name as string, body: d.body as string, scope: d.scope as 'planning' | 'reports' } };
    }
    case 'deleteTemplate':
      if (!str(a.id, 100)) bad('шаблон');
      return { type: 'deleteTemplate', id: a.id as string };
    case 'deleteUnit':
      if (!str(a.id, 100)) bad('подразделение');
      return { type: 'deleteUnit', id: a.id as string };
    case 'deleteManagedUser':
      if (typeof a.employeeId !== 'number' || !data.users.some((user) => user.employeeId === a.employeeId)) bad('пользователь');
      return { type: 'deleteManagedUser', employeeId: a.employeeId as number };
    case 'saveRole': {
      if (typeof a.role !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(a.role) || !str(a.name, 100) || !String(a.name).trim()) bad('роль');
      return { type: 'saveRole', role: a.role as string, name: a.name as string };
    }
    case 'deleteRole': {
      if (typeof a.role !== 'string' || !(data.roles ?? DEFAULT_ROLES).some((r) => r.role === a.role)) bad('роль');
      return { type: 'deleteRole', role: a.role as string };
    }
    case 'saveRolePermissions': {
      if (!(data.roles ?? DEFAULT_ROLES).some((r) => r.role === a.role) || !Array.isArray(a.permissions)) bad('роль');
      // Список берётся из общего справочника разрешений: вручную он отставал при добавлении новых.
      const allowed: Permission[] = PERMISSIONS.map((item) => item.key);
      const permissions = a.permissions as unknown[];
      if (!permissions.every((permission) => typeof permission === 'string' && allowed.includes(permission as Permission))) bad('разрешения');
      return { type: 'saveRolePermissions', role: a.role as Role, permissions: a.permissions as Permission[] };
    }
    case 'resetScores':
      if (a.before !== undefined && !dateKey(a.before)) bad('дата, до которой обнуляются показатели');
      return { type: 'resetScores', ...(a.before !== undefined ? { before: a.before as string } : {}) };
    case 'saveScoring': {
      const raw = a.scoring;
      if (!isObj(raw)) bad('правила подсчёта баллов');
      const settings = raw as Record<string, unknown>;
      const ids = settings.excludedUnitIds;
      const people = settings.excludedEmployeeIds;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) bad('список подразделений');
      if (!Array.isArray(people) || !people.every((id) => Number.isInteger(id))) bad('список сотрудников');
      if (!['staff', 'active', 'withScore'].includes(settings.averageBase as string)) bad('знаменатель среднего балла');
      if (typeof settings.byDirection !== 'boolean') bad('разрез по направлениям');
      return {
        type: 'saveScoring',
        scoring: {
          excludedUnitIds: ids as string[],
          excludedEmployeeIds: people as number[],
          averageBase: settings.averageBase as ScoringSettings['averageBase'],
          byDirection: settings.byDirection as boolean,
        },
      };
    }
  }
  return bad('действие');
};

const bearer = (req: IncomingMessage) => {
  // Заголовок Authorization занят проверкой подлинности Windows в IIS, поэтому токен — в X-TC-Token.
  const own = req.headers['x-tc-token'];
  if (typeof own === 'string' && own) return own;
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
};

/** Доменный логин в разных видах: «DOMAIN\ivanov», «ivanov@corp.local» и просто «ivanov». */
const identityKeys = (value: string): string[] => {
  const normalized = value.trim().toLowerCase();
  const slash = normalized.lastIndexOf('\\');
  const short = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const at = short.indexOf('@');
  return [...new Set([normalized, short, at > 0 ? short.slice(0, at) : short])];
};

const normalizeUsers = (users: ManagedUser[]): ManagedUser[] => users.map((user) => {
  const employee = employeeById.get(user.employeeId);
  return {
    ...user,
    windowsLogin: user.windowsLogin || user.email.split('@')[0],
    fullName: user.fullName || (employee ? `${employee.lastname} ${employee.name} ${employee.patronymic}` : user.windowsLogin),
    position: user.position || employee?.position || '',
  };
});

const REQUIRED_ADMIN_PERMISSIONS: Permission[] = ['admin.access', 'users.manage', 'roles.manage'];

/**
 * Администратор, которого сервер добавляет, если войти администратором некому. С TC_ADMIN_LOGIN
 * (deploy-iis.bat записывает туда учётную запись Windows публикующего) — это он сам, иначе —
 * демонстрационный администратор. Номер 1: у него есть пароль для формы входа, пока не включён вход Windows.
 */
export const bootstrapAdministrator = (login?: string): ManagedUser | null => {
  const base = { ...DEFAULT_USERS[0], unitId: MAIN_DEPARTMENT_ID };
  // Не задано вовсе (проверки, разработка) — демонстрационный администратор. Задано пустым (IIS без
  // TC_ADMIN_LOGIN) — никого: иначе администратором стал бы любой доменный пользователь с логином «user».
  if (login === undefined) return base;
  const windowsLogin = login.trim();
  if (!windowsLogin) return null;
  const slash = windowsLogin.lastIndexOf('\\');
  const short = (slash >= 0 ? windowsLogin.slice(slash + 1) : windowsLogin).split('@')[0].toLowerCase();
  const domain = (slash >= 0 ? windowsLogin.slice(0, slash) : 'local').toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'local';
  return { ...base, email: `${short}@${domain}.local`, windowsLogin, fullName: windowsLogin, position: 'Администратор' };
};

/**
 * Не оставляет приложение без входа администратора: пустая или повреждённая таблица пользователей,
 * неполная миграция. Своих сотрудников не подменяет — добавляет администратора, только если
 * активного администратора нет.
 */
const recoverAdministrativeAccess = (users: ManagedUser[], roles: Data['roles'], fallback: ManagedUser | null): { users: ManagedUser[]; roles: Data['roles'] } => {
  const defaultAdminRole = DEFAULT_ROLES.find((item) => item.role === 'administrator')!;
  const roleCanAdminister = (role: Role, definitions = roles) => {
    const permissions = definitions.find((item) => item.role === role)?.permissions ?? [];
    return REQUIRED_ADMIN_PERMISSIONS.every((permission) => permissions.includes(permission));
  };
  const safeRoles = roles.some((role) => roleCanAdminister(role.role))
    ? roles
    : [...roles.filter((role) => role.role !== 'administrator'), { ...defaultAdminRole, permissions: [...defaultAdminRole.permissions] }];
  if (!fallback || users.some((user) => user.active && roleCanAdminister(user.role, safeRoles))) return { users, roles: safeRoles };
  const safeUsers = [fallback, ...users.filter((user) =>
    user.employeeId !== fallback.employeeId
    && user.email.toLowerCase() !== fallback.email.toLowerCase()
    && user.windowsLogin.toLowerCase() !== fallback.windowsLogin.toLowerCase(),
  )];
  return { users: safeUsers, roles: safeRoles };
};

/** Действия, о которых сообщают уведомлениями (восстановление демоданных и администрирование — нет). */
const NOTIFYING = new Set(['saveTask', 'sendMessage', 'saveAbsence', 'paintAbsences', 'decideAbsence', 'submitReport']);

/** Уведомления хранятся неделю. */
const NOTICE_TTL_MS = 7 * 24 * 3600 * 1000;
/** Напоминание о просрочке — не раньше этого часа по времени отдела. */
const OVERDUE_HOUR = 9;
const toNotices = (events: NoticeEvent[], at: Date) => events.map((e) => ({ id: newId('ntc'), at: at.toISOString(), ...e }));
const fresh = (data: Data, now: Date) => (data.notices ?? []).filter((n) => now.getTime() - Date.parse(n.at) < NOTICE_TTL_MS);

/** Чужие отметки времени и журнал уведомлений клиенту не передаются. */
const forUser = (data: Data, user: User): Data => {
  const { notices: _notices, ...rest } = data;
  // Задачи и строки отчётов — только по иерархии: подчинённый видит свои, начальник отделения — своего подразделения,
  // начальник отдела и администратор — все (src/lib/visibility.ts).
  const scope = scopeOf(user.employeeId, data.users, data.units ?? DEFAULT_UNITS, data.roles);
  return {
    ...rest,
    tasks: visibleTasks(data.tasks, scope, user.employeeId),
    reports: visibleReports(data.reports, scope),
    chatReads: (data.chatReads ?? []).filter((r) => r.employeeId === user.employeeId),
    messageViews: (data.messageViews ?? []).filter((v) => v.employeeId === user.employeeId),
    chatViewers: Object.fromEntries(data.messages.filter((m) => m.authorId === user.employeeId).map((m) => [
      m.id,
      (data.messageViews ?? []).filter((v) => v.messageId === m.id && v.employeeId !== m.authorId).map((v) => v.employeeId),
    ])),
  };
};

export const createApi = ({ repo, connection, secret, now = () => new Date(), windowsIdentity, windowsCheck, directory, administratorLogin }: Options) => {
  const fallbackAdministrator = bootstrapAdministrator(administratorLogin);
  // Сеансы подписываются отдельным ключом: токены, выданные прежним входом по паролю, недействительны.
  const tokenSecret = `${secret}|windows`;
  const normalizeData = (data: Data): Data => {
    // Вход в приложение — только доменной учётной записью Windows; формы входа нет.
    const authentication = { mode: 'windows', allowEmergencyForm: false } as const;
    // Права, добавленные после выпуска базы (например, «Видеть задачи всего отдела»), дописываются при чтении,
    // а не только при первой записи: иначе до неё администратор видел бы лишь своё подразделение.
    const storedRoles = data.roles ?? DEFAULT_ROLES;
    const roles = migrateAccess(storedRoles, data.accessVersion);
    const access = recoverAdministrativeAccess(normalizeUsers(data.users ?? []), roles, fallbackAdministrator);
    return { ...data, ...access, authentication, dictionaries: withDutyTypes(data.vacationTypesVersion === 1 ? (data.dictionaries ?? DEFAULT_DICTIONARIES) : addDefaultVacationTypes(data.dictionaries ?? DEFAULT_DICTIONARIES)), vacationTypesVersion: 1 };
  };
  /**
   * Начальные данные пустой базы — без тестовых данных: справочники, роли, шаблоны и разделы плана
   * по умолчанию, из подразделений — только ведомство, управление и отдел. Сотрудников нет: администратором
   * становится учётная запись из TC_ADMIN_LOGIN (тот, кто публиковал), остальных заводят в администрировании.
   */
  const initialData = (): Data => {
    const structure = new Set(['u-org', 'u-dir-it', MAIN_DEPARTMENT_ID]);
    return {
      tasks: [], absences: [], entitlements: [], reports: [], messages: [], chatReads: [], notices: [], users: [],
      dictionaries: DEFAULT_DICTIONARIES.map((entry) => ({ ...entry })),
      roles: DEFAULT_ROLES.map((role) => ({ ...role, permissions: [...role.permissions] })),
      planRows: planRows.map((row) => ({ ...row })),
      templates: DEFAULT_TEMPLATES.map((template) => ({ ...template })),
      scoring: { ...DEFAULT_SCORING },
      units: DEFAULT_UNITS.filter((unit) => structure.has(unit.id)).map((unit) => ({ ...unit })),
      authentication: { mode: 'windows', allowEmergencyForm: false },
    };
  };
  /** Данные; пустая база получает справочники по умолчанию, без тестовых данных. */
  const load = async (): Promise<Data> => {
    let data = (await repo.read()) ?? await repo.update((cur) => cur ?? initialData());
    if (data.vacationTypesVersion !== 1) data = await repo.update((cur) => {
      const current = cur ?? initialData();
      return current.vacationTypesVersion === 1 ? current : { ...current, dictionaries: addDefaultVacationTypes(current.dictionaries ?? DEFAULT_DICTIONARIES), vacationTypesVersion: 1 };
    });
    // Проверки сотрудников (исполнители, отсутствия, нормы) — по актуальному составу из базы.
    syncStaff(data.users ?? DEFAULT_USERS, data.units ?? DEFAULT_UNITS, data.dictionaries ?? DEFAULT_DICTIONARIES);
    syncCategories(data.dictionaries ?? DEFAULT_DICTIONARIES);
    return normalizeData(data);
  };

  const authed = (req: IncomingMessage): User => {
    const user = verifyToken(bearer(req), tokenSecret, now());
    if (!user) throw sessionError('Сеанс истёк. Войдите заново.');
    return user;
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = `${req.method} ${url.pathname.replace(/\/+$/, '')}`;
      switch (route) {
        case 'GET /api/database-connection':
        case 'POST /api/database-connection/test':
        case 'POST /api/database-connection': {
          const tokenUser = authed(req);
          const current = await load();
          const user = effectiveUser(tokenUser, current.users, current.roles);
          if (!user) throw sessionError('Учётная запись отключена.');
          if (!hasPermission(user, 'database.manage')) throw new HttpError(403, 'Недостаточно прав для настройки базы данных.');
          if (!connection) throw new HttpError(503, 'Настройки SQL Server доступны только в серверной версии приложения.');
          try {
            if (route.startsWith('GET ')) return send(res, 200, connection.get());
            const draft = await readBody(req);
            return send(res, 200, route.endsWith('/test') ? await connection.test(draft) : await connection.save(draft));
          } catch (error) {
            if (error instanceof DatabaseConnectionError) throw new HttpError(400, error.message);
            throw error;
          }
        }
        case 'GET /api/health': {
          // Проверяем само соединение: настроенная, но недоступная база — частая причина «белого экрана».
          try {
            await repo.ping?.();
          } catch (e) {
            console.error('Хранилище недоступно:', e);
            return send(res, 503, { ok: false, storage: repo.kind, error: 'База данных недоступна.' });
          }
          return send(res, 200, { ok: true, storage: repo.kind });
        }
        case 'GET /api/authentication': {
          const current = await load();
          return send(res, 200, { authentication: current.authentication, windowsAvailable: !!windowsIdentity, directoryAvailable: !!directory });
        }
        case 'GET /api/windows-check': {
          // Проверка настройки для администратора: что сервер видит в этом самом запросе.
          const tokenUser = authed(req);
          const current = await load();
          const user = effectiveUser(tokenUser, current.users, current.roles);
          if (!user) throw sessionError('Учётная запись отключена.');
          if (!hasPermission(user, 'authentication.manage')) throw new HttpError(403, 'Недостаточно прав для проверки способа входа.');
          const check = windowsCheck?.(req) ?? {
            enabled: false,
            secretRequired: false,
            secretOk: false,
            seen: [],
            identity: null,
            problem: 'Windows-вход выключен на сервере: задайте переменную WINDOWS_AUTH_TRUST_PROXY=true и перезапустите приложение.',
          };
          // Сопоставление с пользователем приложения: без него вход не состоится даже при верном заголовке.
          const keys = check.identity ? identityKeys(check.identity) : [];
          const match = current.users.find((item) => keys.includes(item.windowsLogin.trim().toLowerCase()));
          // Доменного пользователя нет — отвечаем 401: IIS запросит учётную запись Windows, и браузер
          // повторит запрос уже с ней. Не вышло — клиент покажет этот же ответ с причиной.
          return send(res, check.enabled && !check.identity ? 401 : 200, {
            ...check,
            matched: match ? { employeeId: match.employeeId, fullName: match.fullName, windowsLogin: match.windowsLogin, active: match.active } : null,
            problem:
              check.problem ??
              (!match
                ? `Доменный пользователь «${check.identity}» не сопоставлен: добавьте этот логин в столбец «Windows-логин» нужного сотрудника.`
                : !match.active
                  ? `Сотрудник ${match.fullName} отключён — включите учётную запись.`
                  : null),
          });
        }
        case 'GET /api/directory-users': {
          const tokenUser = authed(req);
          const current = await load();
          const user = effectiveUser(tokenUser, current.users, current.roles);
          if (!user) throw sessionError('Учётная запись отключена.');
          if (!hasPermission(user, 'users.manage')) throw new HttpError(403, 'Недостаточно прав для поиска пользователей.');
          if (!directory) throw new HttpError(503, 'Поиск в Active Directory не настроен на сервере.');
          const query = url.searchParams.get('q')?.trim() ?? '';
          if (query.length < 2) return send(res, 200, { users: [] });
          try {
            return send(res, 200, { users: await directory.search(query) });
          } catch (error) {
            console.error(error);
            throw new HttpError(503, 'Active Directory недоступен. Проверьте подключение к домену и модуль ActiveDirectory.');
          }
        }
        case 'POST /api/windows-login': {
          const current = await load();
          if (!windowsIdentity) throw new HttpError(503, 'Windows-аутентификация не настроена на сервере.');
          const identity = windowsIdentity(req);
          if (!identity) throw new HttpError(401, 'Сервер не получил подтверждённую учётную запись Windows.');
          const keys = identityKeys(identity);
          const account = current.users.find((item) => item.active && keys.includes(item.windowsLogin.trim().toLowerCase()));
          if (!account) throw new HttpError(403, `Учётная запись Windows ${identity} не сопоставлена с активным пользователем приложения. Обратитесь к администратору.`);
          const user = sessionUser(account, current.roles);
          return send(res, 200, { token: signToken(user, tokenSecret, now()), user });
        }
        case 'GET /api/notices': {
          // Вкладка приложения периодически забирает новые уведомления сотрудника и показывает их средствами Chrome.
          const tokenUser = authed(req);
          const t = now();
          let data = await load();
          const user = effectiveUser(tokenUser, data.users, data.roles);
          if (!user) throw sessionError('Учётная запись отключена.');
          const me = user.employeeId;
          // Напоминание о просрочке — раз в день, при первом обращении сотрудника после 9:00. Внешний планировщик не нужен.
          const overdueId = `ntc-overdue-${me}-${dayKey(t)}`;
          if (hourOf(t) >= OVERDUE_HOUR && !(data.notices ?? []).some((n) => n.id === overdueId)) {
            const event = overdueNotice(data, me, t);
            if (event) {
              data = await repo.update((cur) => {
                const base = cur ?? data;
                if ((base.notices ?? []).some((n) => n.id === overdueId)) return base;
                return { ...base, notices: [...fresh(base, t), { id: overdueId, at: t.toISOString(), ...event }] };
              });
            }
          }
          const since = Date.parse(url.searchParams.get('since') ?? '');
          const notices = Number.isNaN(since)
            ? []
            : (data.notices ?? [])
                .filter((n) => n.to.includes(me) && Date.parse(n.at) > since)
                .sort((a, b) => a.at.localeCompare(b.at))
                .slice(-20)
                .map(({ to: _to, ...n }) => n);
          return send(res, 200, { notices, now: t.toISOString() });
        }
        case 'POST /api/presence': {
          const tokenUser = authed(req);
          const data = await load();
          const user = effectiveUser(tokenUser, data.users, data.roles);
          if (!user) throw sessionError('Учётная запись отключена.');
          if (!repo.presence) return send(res, 200, { available: false, employeeIds: [] });
          const active = new Set(data.users.filter((account) => account.active && (!account.hidden || account.employeeId === user.employeeId)).map((account) => account.employeeId));
          return send(res, 200, { available: true, employeeIds: (await repo.presence(user.employeeId)).filter((id) => active.has(id)) });
        }
        case 'GET /api/state': {
          const tokenUser = authed(req);
          const data = await load();
          const stateUser = effectiveUser(tokenUser, data.users, data.roles);
          if (!stateUser) throw sessionError('Учётная запись отключена.');
          return send(res, 200, { data: forUser(data, stateUser) });
        }
        case 'POST /api/action': {
          const tokenUser = authed(req);
          const body = await readBody(req);
          const t = now();
          const data = await repo.update((cur) => {
            const raw = cur ?? initialData();
            const current = normalizeData(raw);
            const action = parseAction(isObj(body) ? body.action : undefined, current, t);
            const user = effectiveUser(tokenUser, current.users, current.roles);
            if (!user) throw sessionError('Учётная запись отключена.');
            const before = fromData(current, user);
            if (action.type === 'paintAbsences') {
              const result = applyAbsenceStroke(before, action.stroke, t);
              if (result.error) throw new HttpError(result.forbidden ? 403 : 400, result.error);
            }
            const after = reducer(before, action);
            // Редьюсер возвращает прежнее состояние, если у пользователя нет прав на действие.
            if (after === before) throw new HttpError(403, 'Изменение не сохранено: недостаточно прав для этого действия.');
            const next: Data = toData(after);
            // Уведомления о событии — в журнал; устаревшие (старше недели) удаляются.
            const events = NOTIFYING.has(action.type) ? detectEvents(current, next, user) : [];
            return { ...next, notices: [...fresh(current, t), ...toNotices(events, t)] };
          });
          // Права после действия могли измениться (например, роль), поэтому видимость считаем по новым данным.
          return send(res, 200, { data: forUser(data, effectiveUser(tokenUser, data.users, data.roles) ?? tokenUser) });
        }
        default:
          throw new HttpError(404, 'Нет такого адреса API.');
      }
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...e.extra });
      console.error(e);
      return send(res, 500, { error: 'Ошибка сервера. Повторите попытку позже.' });
    }
  };
};
