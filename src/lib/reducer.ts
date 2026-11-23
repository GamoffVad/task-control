// Изменение данных приложения. Чистые функции без React: тот же код работает в браузере и на сервере,
// поэтому права проверяются одинаково в обоих местах.
import { employeeById, planRows, sortedPlanRows } from './data';
import { validHoliday } from './holidays';
import { ACCESS_VERSION, DEFAULT_AUTHENTICATION, DEFAULT_ROLES, DEFAULT_SCORING, DEFAULT_USERS, effectiveUser, hasPermission, PERMISSIONS, permissionsFor, withAddedPermissions, migrateAccess } from './access';
import { createSeed, DEFAULT_DICTIONARIES } from './seed';
import { normalizeAppearance } from './appearance';
import { buildReportEntries, clampScore, upsertReport, type TaskDraft } from './logic';
import { absenceAccess, isManager, taskAccess } from './permissions';
import { toDateKey } from './dates';
import { normalizePeriodSettings, validPeriodSettings, validReportRange, weeklyPeriodEnd } from './periods';
import type { PeriodSettings } from './types';
import { scopeOf, taskVisible, type Scope } from './visibility';
import { entitlementFor, validDayoffAccrued, validateAbsence, type AbsenceDraft } from './absences';
import { applyAbsenceStroke, type AbsenceStroke } from './absenceBrush';
import type { Absence, AbsenceStatus, AppearanceSettings, AppState, ChatRead, AuthenticationMode, Data, DictionaryEntry, DictionaryKind, Entitlement, ManagedUser, Message, Permission, PlanRow, Role, RoleDefinition, ScoringSettings, Task, TemplateScope, Unit, UnitKind, User } from './types';
import { DEFAULT_UNIT_OF, DEFAULT_UNITS, PARENT_KIND } from './units';
import { DEFAULT_TEMPLATES, parseTemplate, templateScope } from './templates';
import { addDefaultVacationTypes, annualVacationCode, previousVacationCode, normalizeVacationSettings, validVacationDays, validVacationSettings, vacationTypeCode, vacationTypes, vacationYear, withVacationTypes } from './vacations';
import type { VacationSettings } from './types';
import { dutyDictionaryInUse, dutyTypeCode, dutyTypes, eventTypeExists, systemEvent, withDutyTypes } from './eventTypes';
import { hasDictionaryColor } from './eventPresentation';
import { selectTaskTrip, tripLinksError } from './taskTrips';

export type DictionaryDraft = {
  id?: string;
  dictionary: DictionaryKind;
  code: string;
  title: string;
  color?: string;
  order?: number;
};

/** Цвет значения справочника: только #RRGGBB, иначе цвета нет. */
export const normalizeColor = (value: unknown): string | undefined =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toUpperCase() : undefined;

export type PlanRowDraft = {
  originalId?: string;
  id: string;
  title: string;
  isHeader: boolean;
  baseScore: number;
};

export type UnitDraft = { id?: string; parentId: string | null; kind: UnitKind; name: string; managesParent?: boolean; order?: number };

export type Action =
  | { type: 'login'; email: string; employeeId: number; role: Role; permissions?: Permission[] }
  | { type: 'logout' }
  | { type: 'saveTask'; draft: TaskDraft; newTrips?: AbsenceDraft[]; now?: Date }
  | { type: 'deleteTask'; id: string }
  | { type: 'submitReport'; weekStart: Date; periodEnd?: Date; now?: Date }
  | { type: 'sendMessage'; text: string; now?: Date }
  | { type: 'deleteMessage'; id: string }
  | { type: 'markChatRead'; now?: Date }
  | { type: 'markMessagesViewed'; ids: string[] }
  | { type: 'saveAbsence'; draft: AbsenceDraft; taskLinks?: { taskId: string; linked: boolean }[]; now?: Date }
  | { type: 'paintAbsences'; stroke: AbsenceStroke; now?: Date }
  | { type: 'deleteAbsence'; id: string }
  | { type: 'decideAbsence'; id: string; status: Exclude<AbsenceStatus, 'request'> }
  | { type: 'saveEntitlement'; entitlement: Entitlement; dayoffYear?: number; now?: Date }
  | { type: 'saveVacationSettings'; settings: VacationSettings }
  | { type: 'savePeriodSettings'; settings: PeriodSettings }
  | { type: 'saveHoliday'; holiday: import('./holidays').Holiday }
  | { type: 'deleteHoliday'; date: string }
  | { type: 'saveDictionary'; draft: DictionaryDraft }
  | { type: 'deleteDictionary'; id: string }
  | { type: 'savePlanRow'; draft: PlanRowDraft }
  | { type: 'deletePlanRow'; id: string }
  | { type: 'saveManagedUser'; employeeId: number; role: Role; active: boolean; hidden?: boolean; annualVacationDays?: number; vacationTypeDays?: Record<string, number>; dayoffAccrued?: number; windowsLogin?: string; unitId?: string; fullName?: string; position?: string; rank?: string; email?: string; now?: Date }
  | { type: 'saveUnit'; draft: UnitDraft }
  | { type: 'saveTemplate'; draft: { id?: string; name: string; body: string; scope: TemplateScope } }
  | { type: 'deleteTemplate'; id: string }
  | { type: 'deleteUnit'; id: string }
  | { type: 'addManagedUser'; account: ManagedUser }
  | { type: 'deleteManagedUser'; employeeId: number }
  | { type: 'saveRolePermissions'; role: Role; permissions: Permission[] }
  | { type: 'saveRole'; role: Role; name: string }
  | { type: 'deleteRole'; role: Role }
  | { type: 'saveAuthentication'; mode: AuthenticationMode; allowEmergencyForm: boolean }
  | { type: 'saveScoring'; scoring: ScoringSettings }
  /** Обнуление показателей: удаляет отчёты (все либо недель, начавшихся раньше даты YYYY-MM-DD). Баллы пересчитываются из отчётов. */
  | { type: 'resetScores'; before?: string }
  | { type: 'saveAppearance'; appearance: AppearanceSettings }
  | { type: 'reset'; now?: Date };

/** Сдвигает отметку «прочитано» сотрудника вперёд (назад не двигает). */
const markRead = (reads: ChatRead[], employeeId: number, at: string): ChatRead[] => {
  const prev = reads.find((r) => r.employeeId === employeeId);
  const readAt = prev && prev.readAt > at ? prev.readAt : at;
  return [...reads.filter((r) => r.employeeId !== employeeId), { employeeId, readAt }];
};

/** Действия, которые меняют общие данные и сохраняются в базе. */
export const PERSISTED: Action['type'][] = [
  'saveTask',
  'deleteTask',
  'submitReport',
  'sendMessage',
  'deleteMessage',
  'markChatRead',
  'markMessagesViewed',
  'saveAbsence',
  'paintAbsences',
  'deleteAbsence',
  'decideAbsence',
  'saveEntitlement',
  'saveVacationSettings',
  'savePeriodSettings',
  'saveHoliday',
  'deleteHoliday',
  'saveDictionary',
  'deleteDictionary',
  'savePlanRow',
  'deletePlanRow',
  'saveManagedUser',
  'addManagedUser',
  'saveUnit',
  'deleteUnit',
  'saveTemplate',
  'deleteTemplate',
  'deleteManagedUser',
  'saveRolePermissions',
  'saveRole',
  'deleteRole',
  'saveAuthentication',
  'saveScoring',
  'resetScores',
  'reset',
];

let counter = 0;
export const newId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Область видимости задач вошедшего пользователя по данным состояния. */
const userScope = (state: AppState): Scope => (state.user ? scopeOf(state.user.employeeId, state.users, state.units, state.roles) : new Set<number>());

/** Применяет правку с учётом прав: исполнитель меняет только поля исполнения своих задач. */
const applyDraft = (user: User | null, existing: Task | undefined, draft: TaskDraft, scope: Scope): TaskDraft | null => {
  const access = taskAccess(user, existing ?? null);
  // Задачу вне своей области видимости не изменить, а исполнителей можно назначать только из неё
  // (оставить уже назначенных вне области можно: иначе правка видимой задачи была бы невозможна).
  if (existing && !taskVisible(existing, scope, user?.employeeId)) return null;
  // (Исполнитель и так создаёт задачу только себе — его список подменяется ниже.)
  if (!existing && draft.local) return user ? { ...draft, local: true, rowId: null, category: null, assigneeIds: [user.employeeId], score: null, tripAbsenceIds: [] } : null;
  if (existing && !!draft.local !== !!existing.local) return null;
  if (existing?.local) return access.plan ? { ...draft, local: true, rowId: null, category: null, assigneeIds: existing.assigneeIds, score: null, tripAbsenceIds: [] } : null;
  if (access.plan && isManager(user) && scope !== null && !draft.assigneeIds.every((id) => scope.has(id) || existing?.assigneeIds.includes(id))) return null;
  if (!existing) {
    if (!access.plan) return null;
    // Исполнитель создаёт задачу только для себя и без индивидуальных баллов.
    return isManager(user) ? draft : { ...draft, assigneeIds: [user!.employeeId], score: null };
  }
  if (access.plan) return { ...draft, score: access.score ? draft.score : existing.score };
  if (!access.execution) return null;
  const { id: _id, doneAt: _doneAt, ...base } = existing;
  return { ...base, id: existing.id, docName: draft.docName, docNumber: draft.docNumber, result: draft.result, done: existing.assigneeIds.length > 1 ? existing.done : draft.done };
};

const saveAbsence = (state: AppState, draft: AbsenceDraft, now: Date): AppState => {
  const user = state.user;
  const existing = draft.id ? state.absences.find((a) => a.id === draft.id) : undefined;
  if (draft.id && !existing) return state;
  if (!absenceAccess(user, existing ?? null).edit) return state;
  const manager = hasPermission(user, 'absences.manage');
  const absence: Absence = {
    id: existing?.id ?? newId('abs'),
    // Исполнитель подаёт заявку только на себя; согласует её руководитель.
    employeeId: manager ? draft.employeeId : user!.employeeId,
    type: draft.type,
    ...(draft.type === 'duty' ? { dutyType: dutyTypeCode(draft, state.dictionaries) } : {}),
    ...(draft.type === 'vacation' && draft.vacationType ? { vacationType: draft.vacationType } : {}),
    ...(draft.type === 'vacation' ? { travelDaysBefore: draft.travelDaysBefore ?? 0, travelDaysAfter: draft.travelDaysAfter ?? 0 } : {}),
    from: draft.from,
    to: draft.type === 'sick' ? draft.to : (draft.to ?? draft.from),
    status: manager ? draft.status : 'request',
    note: draft.note.trim(),
    decidedBy: manager && draft.status !== 'request' ? user!.employeeId : null,
    createdAt: existing?.createdAt ?? now.toISOString(),
  };
  const absences = existing ? state.absences.map((a) => (a.id === absence.id ? absence : a)) : [...state.absences, absence];
  return { ...state, absences };
};

export const reducer = (state: AppState, action: Action): AppState => {
  switch (action.type) {
    case 'login':
      return { ...state, user: { email: action.email, employeeId: action.employeeId, role: action.role, permissions: action.permissions ?? permissionsFor(action.role, state.roles) } };
    case 'logout':
      return { ...state, user: null };
    case 'saveTask': {
      const now = action.now ?? new Date();
      const existing = action.draft.id ? state.tasks.find((t) => t.id === action.draft.id) : undefined;
      if (action.draft.id && !existing) return state;
      const allowed = applyDraft(state.user, existing, action.draft, userScope(state));
      if (!allowed) return state;
      let working = state;
      let tripIds = allowed.tripAbsenceIds ?? existing?.tripAbsenceIds ?? [];
      const newTrips = action.newTrips ?? [];
      if (newTrips.length > 20 || (newTrips.length && !taskAccess(state.user, existing ?? null).plan)) return state;
      const seen = new Set<string>();
      for (const draft of newTrips) {
        if (!draft.id || seen.has(draft.id) || state.absences.some((item) => item.id === draft.id) || !tripIds.includes(draft.id)
          || draft.type !== 'trip' || !eventTypeExists('trip', working.dictionaries) || !allowed.assigneeIds.includes(draft.employeeId)
          || (!hasPermission(state.user, 'absences.manage') && draft.employeeId !== state.user?.employeeId)
          || Object.keys(validateAbsence({ ...draft, id: undefined }, working.absences, now)).length) return state;
        seen.add(draft.id);
        const next = saveAbsence(working, { ...draft, id: undefined }, now);
        if (next === working) return state;
        const created = next.absences[next.absences.length - 1];
        tripIds = tripIds.map((id) => id === draft.id ? created.id : id);
        working = next;
      }
      if (tripLinksError({ ...allowed, tripAbsenceIds: tripIds }, working.absences, existing?.tripAbsenceIds)) return state;
      const { id: _id, tripAbsenceIds: _tripIds, ...rest } = allowed;
      const doneAt = rest.done ? (existing?.done && existing.doneAt ? existing.doneAt : now.toISOString()) : null;
      const score = rest.score === null ? null : clampScore(rest.score);
      const task: Task = { ...rest, ...(tripIds.length ? { tripAbsenceIds: tripIds } : {}), score, id: existing?.id ?? newId('task'), doneAt };
      const tasks = existing ? state.tasks.map((t) => (t.id === task.id ? task : t)) : [...state.tasks, task];
      return { ...working, tasks };
    }
    case 'deleteTask': {
      const target = state.tasks.find((t) => t.id === action.id);
      if (!target || !taskVisible(target, userScope(state), state.user?.employeeId) || !taskAccess(state.user, target).delete) return state;
      return { ...state, tasks: state.tasks.filter((t) => t.id !== action.id) };
    }
    case 'submitReport': {
      if (!hasPermission(state.user, 'reports.view') || !hasPermission(state.user, 'tasks.plan')) return state;
      const now = action.now ?? new Date();
      const periodEnd = action.periodEnd ?? weeklyPeriodEnd(action.weekStart, normalizePeriodSettings(state.periodSettings).reporting);
      if (!validReportRange(action.weekStart, periodEnd)) return state;
      const report = {
        weekStart: toDateKey(action.weekStart),
        periodEnd: toDateKey(periodEnd),
        submittedAt: now.toISOString(),
        entries: buildReportEntries(state, action.weekStart, periodEnd),
      };
      return { ...state, reports: upsertReport(state.reports, report) };
    }
    case 'sendMessage': {
      const text = action.text.trim().slice(0, 1000);
      if (!text || !state.user) return state;
      const message: Message = {
        id: newId('msg'),
        authorId: state.user.employeeId,
        text,
        sentAt: (action.now ?? new Date()).toISOString(),
      };
      return { ...state, messages: [...state.messages, message], chatReads: markRead(state.chatReads, state.user.employeeId, message.sentAt) };
    }
    case 'deleteMessage':
      // Удаляет сообщение из общего канала тот, кому выдано право (по умолчанию — администратор).
      if (!hasPermission(state.user, 'chat.moderate') || !state.messages.some((m) => m.id === action.id)) return state;
      return { ...state, messages: state.messages.filter((m) => m.id !== action.id), messageViews: (state.messageViews ?? []).filter((view) => view.messageId !== action.id) };
    case 'markChatRead':
      // Отметка «прочитано» только для себя; время — серверное, поэтому состояние всегда новое.
      if (!state.user) return state;
      return { ...state, chatReads: markRead(state.chatReads, state.user.employeeId, (action.now ?? new Date()).toISOString()) };
    case 'markMessagesViewed': {
      if (!state.user) return state;
      const employeeId = state.user.employeeId;
      const previous = state.messageViews ?? [];
      const seen = new Set(previous.filter((v) => v.employeeId === employeeId).map((v) => v.messageId));
      const ids = new Set(action.ids);
      const added = state.messages.filter((m) => ids.has(m.id) && m.authorId !== employeeId && !seen.has(m.id)).map((m) => ({ messageId: m.id, employeeId }));
      return { ...state, messageViews: [...previous, ...added] };
    }
    case 'paintAbsences': {
      const result = applyAbsenceStroke(state, action.stroke, action.now ?? new Date(), () => newId('abs'));
      return result.error ? state : { ...state, absences: result.absences };
    }
    case 'saveAbsence': {
      const draft = action.draft;
      if (!eventTypeExists(draft.type, state.dictionaries)) return state;
      if (validateAbsence(draft, state.absences, action.now ?? new Date()).travel) return state;
      if (draft.type === 'duty' && !dutyTypes(state.dictionaries).some((e) => e.code === dutyTypeCode(draft, state.dictionaries))) return state;
      const code = vacationTypeCode(draft, state.dictionaries);
      if (draft.type === 'vacation' && !vacationTypes(state.dictionaries).some((e) => e.code === code)) return state;
      const saved = saveAbsence(state, { ...draft, vacationType: draft.type === 'vacation' ? code : undefined }, action.now ?? new Date());
      if (saved === state || action.taskLinks === undefined) return saved;
      const absence = draft.id ? saved.absences.find((item) => item.id === draft.id)! : saved.absences[saved.absences.length - 1];
      const changes = action.taskLinks;
      if (!Array.isArray(changes) || changes.length > 1000 || new Set(changes.map((change) => change.taskId)).size !== changes.length
        || changes.some((change) => typeof change.linked !== 'boolean' || !state.tasks.some((task) => task.id === change.taskId))) return state;
      let denied = false;
      const tasks = state.tasks.map((task) => {
        const change = changes.find((item) => item.taskId === task.id);
        if (!change) return task;
        const before = !!task.tripAbsenceIds?.includes(absence.id), after = change.linked;
        if (before === after) return task;
        if (task.local || !taskVisible(task, userScope(state), state.user?.employeeId) || !taskAccess(state.user, task).plan
          || (after && (absence.type !== 'trip' || absence.status === 'rejected' || !task.assigneeIds.includes(absence.employeeId)))) { denied = true; return task; }
        const ids = after ? selectTaskTrip(task, absence.employeeId, absence.id, saved.absences) : (task.tripAbsenceIds ?? []).filter((id) => id !== absence.id);
        const { tripAbsenceIds: _links, ...base } = task;
        return { ...base, ...(ids.length ? { tripAbsenceIds: ids } : {}) };
      });
      return denied ? state : { ...saved, tasks };
    }
    case 'saveVacationSettings':
      return hasPermission(state.user, 'entitlements.manage') && validVacationSettings(action.settings) ? { ...state, vacationSettings: { ...action.settings } } : state;
    case 'saveHoliday': {
      if (!hasPermission(state.user, 'periods.manage') || !validHoliday(action.holiday)) return state;
      const holiday = { date: action.holiday.date, description: action.holiday.description.trim() };
      return { ...state, holidays: [...(state.holidays ?? []).filter((h) => h.date !== holiday.date), holiday].sort((a, b) => a.date.localeCompare(b.date)) };
    }
    case 'deleteHoliday':
      return hasPermission(state.user, 'periods.manage') && (state.holidays ?? []).some((h) => h.date === action.date) ? { ...state, holidays: (state.holidays ?? []).filter((h) => h.date !== action.date) } : state;
    case 'savePeriodSettings':
      return hasPermission(state.user, 'periods.manage') && validPeriodSettings(action.settings) ? { ...state, periodSettings: normalizePeriodSettings(action.settings) } : state;
    case 'deleteAbsence': {
      const a = state.absences.find((x) => x.id === action.id);
      if (!a || !absenceAccess(state.user, a).delete) return state;
      return { ...state, absences: state.absences.filter((x) => x.id !== action.id) };
    }
    case 'decideAbsence': {
      if (!hasPermission(state.user, 'absences.manage')) return state;
      const absences = state.absences.map((a) =>
        a.id === action.id ? { ...a, status: action.status, decidedBy: state.user!.employeeId } : a,
      );
      return { ...state, absences };
    }
    case 'saveEntitlement': {
      if (!hasPermission(state.user, 'users.entitlements')) return state;
      const e = action.entitlement;
      const clean: Entitlement = {
        employeeId: e.employeeId,
        year: e.year,
        vacationDays: Math.max(0, Math.round(e.vacationDays)),
        carriedOver: Math.max(0, Math.round(e.carriedOver)),
        ...(entitlementFor(state.entitlements, e.employeeId, e.year, state.users).vacationTypeDays ? { vacationTypeDays: entitlementFor(state.entitlements, e.employeeId, e.year, state.users).vacationTypeDays } : {}),
        dayoffAccrued: action.dayoffYear !== undefined && action.dayoffYear !== e.year ? entitlementFor(state.entitlements, e.employeeId, e.year, state.users).dayoffAccrued : Math.max(0, Math.round(e.dayoffAccrued)),
      };
      const rest = state.entitlements.filter((x) => !(x.employeeId === clean.employeeId && x.year === clean.year));
      let entitlements = [...rest, clean];
      if (action.dayoffYear !== undefined && action.dayoffYear !== e.year) {
        const calendarEnt = { ...entitlementFor(state.entitlements, e.employeeId, action.dayoffYear, state.users), dayoffAccrued: Math.max(0, Math.round(e.dayoffAccrued)) };
        entitlements = [...entitlements.filter((x) => !(x.employeeId === e.employeeId && x.year === action.dayoffYear)), calendarEnt];
      }
      const users = clean.year === vacationYear(action.now ?? new Date(), state.vacationSettings) ? state.users.map((u) => u.employeeId === clean.employeeId ? { ...u, annualVacationDays: clean.vacationDays } : u) : state.users;
      return { ...state, entitlements, users };
    }
    case 'saveDictionary': {
      if (!hasPermission(state.user, 'dictionaries.manage')) return state;
      const draft = action.draft;
      const code = draft.code.trim().replace(/\s+/g, '-').slice(0, 48);
      const title = draft.title.trim().slice(0, 160);
      if (!code || !title) return state;
      if ((draft.dictionary === 'position' || draft.dictionary === 'rank') && (draft.order !== undefined && (!Number.isInteger(draft.order) || draft.order < 1 || draft.order > 1000000) || state.dictionaries.some((e) => e.id !== draft.id && e.dictionary === draft.dictionary && e.title.toLowerCase() === title.toLowerCase()))) return state;
      const existing = draft.id ? state.dictionaries.find((entry) => entry.id === draft.id) : undefined;
      if (draft.id && !existing) return state;
      if (existing && existing.dictionary !== draft.dictionary) return state;
      // Системные коды определяют правила расчёта; название и цвет можно менять.
      if (existing?.dictionary === 'absenceType' && systemEvent(existing.code) && existing.code !== code) return state;
      if (existing?.dictionary === 'absenceType' && existing.code !== code && systemEvent(code)) return state;
      const duplicate = state.dictionaries.some((entry) =>
        entry.id !== existing?.id && entry.dictionary === draft.dictionary && entry.code.toLowerCase() === code.toLowerCase(),
      );
      if (duplicate) return state;
      const color = hasDictionaryColor(draft.dictionary) ? normalizeColor(draft.color) : undefined;
      const ordered = draft.dictionary === 'position' || draft.dictionary === 'rank';
      const order = ordered ? (draft.order ?? existing?.order ?? Math.max(0, ...state.dictionaries.filter((e) => e.dictionary === draft.dictionary).map((e) => e.order ?? 0)) + 1) : undefined;
      const entry: DictionaryEntry = { id: existing?.id ?? newId('dict'), dictionary: draft.dictionary, code, title, ...(color ? { color } : {}), ...(order !== undefined ? { order } : {}) };
      const dictionaries = existing
        ? state.dictionaries.map((item) => (item.id === entry.id ? entry : item))
        : [...state.dictionaries, entry];
      const absences = !existing || existing.code === code ? state.absences : state.absences.map((a) => {
        if (existing.dictionary === 'absenceType' && a.type === existing.code) return { ...a, type: code };
        if (existing.dictionary === 'vacationType' && a.type === 'vacation' && vacationTypeCode(a, state.dictionaries) === existing.code) return { ...a, vacationType: code };
        if (existing.dictionary === 'dutyType' && a.type === 'duty' && dutyTypeCode(a, state.dictionaries) === existing.code) return { ...a, dutyType: code };
        return a;
      });
      const users = existing && existing.title !== title && ordered ? state.users.map((u) => existing.dictionary === 'position' && u.position === existing.title ? { ...u, position: title } : existing.dictionary === 'rank' && u.rank === existing.title ? { ...u, rank: title } : u) : state.users;
      const entitlements = existing?.dictionary === 'vacationType' && existing.code !== code ? state.entitlements.map((e) => { if (!e.vacationTypeDays || !Object.hasOwn(e.vacationTypeDays, existing.code)) return e; const { [existing.code]: days, ...rest } = e.vacationTypeDays; return { ...e, vacationTypeDays: { ...rest, [code]: days } }; }) : state.entitlements;
      return { ...state, dictionaries, absences, users, entitlements };
    }
    case 'deleteDictionary': {
      if (!hasPermission(state.user, 'dictionaries.manage') || !state.dictionaries.some((entry) => entry.id === action.id)) return state;
      const entry = state.dictionaries.find((e) => e.id === action.id)!;
      if (dutyDictionaryInUse(entry, state.dictionaries, state.absences)) return state;
      if (entry.dictionary === 'position' && state.users.some((u) => u.position === entry.title) || entry.dictionary === 'rank' && state.users.some((u) => u.rank === entry.title)) return state;
      if (entry.dictionary === 'vacationType' && (['dict-vacation-annual', 'dict-vacation-previous-year'].includes(entry.id) || state.entitlements.some((e) => Object.hasOwn(e.vacationTypeDays ?? {}, entry.code)))) return state;
      if (entry.dictionary === 'vacationType' && (vacationTypes(state.dictionaries).length <= 1 || state.absences.some((a) => a.type === 'vacation' && vacationTypeCode(a, state.dictionaries) === entry.code))) return state;
      return { ...state, dictionaries: state.dictionaries.filter((entry) => entry.id !== action.id) };
    }
    case 'savePlanRow': {
      if (!hasPermission(state.user, 'planRows.manage')) return state;
      const originalId = action.draft.originalId;
      const id = action.draft.id.trim().slice(0, 48);
      const title = action.draft.title.trim().slice(0, 200);
      const validId = /^[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*$/u.test(id);
      const existing = originalId ? state.planRows.find((row) => row.id === originalId) : undefined;
      if (!validId || !title || (originalId && !existing)) return state;
      if (existing && action.draft.isHeader && state.tasks.some((task) => task.rowId === existing.id)) return state;
      // Родитель — раздел плана; позицию нельзя вложить в неё саму или в её потомка.
      const parentId = id.includes('.') ? id.slice(0, id.lastIndexOf('.')) : null;
      if (parentId && !state.planRows.some((row) => row.id === parentId && row.isHeader && row.id !== originalId)) return state;
      if (originalId && (id === originalId || id.startsWith(`${originalId}.`)) && id !== originalId) return state;
      // При смене кода вложенные позиции переезжают вместе с разделом, задачи — вместе с позициями.
      const moved = new Map<string, string>();
      if (originalId && originalId !== id) {
        moved.set(originalId, id);
        for (const item of state.planRows) if (item.id.startsWith(`${originalId}.`)) moved.set(item.id, id + item.id.slice(originalId.length));
      }
      const lower = (value: string) => value.toLocaleLowerCase('ru');
      const targets = new Set([...moved.values(), id].map(lower));
      if (state.planRows.some((row) => !moved.has(row.id) && row.id !== originalId && targets.has(lower(row.id)))) return state;
      if (!action.draft.isHeader && state.planRows.some((row) => row.id.startsWith(`${originalId ?? id}.`))) return state;
      const baseScore = action.draft.isHeader ? 0 : clampScore(action.draft.baseScore);
      const row: PlanRow = { id, title, isHeader: action.draft.isHeader, baseScore };
      const rows = existing
        ? state.planRows.map((item) => (item.id === originalId ? row : moved.has(item.id) ? { ...item, id: moved.get(item.id)! } : item))
        : [...state.planRows, row];
      const tasks = moved.size ? state.tasks.map((task) => (task.rowId && moved.has(task.rowId) ? { ...task, rowId: moved.get(task.rowId)! } : task)) : state.tasks;
      return { ...state, tasks, planRows: sortedPlanRows(rows) };
    }
    case 'deletePlanRow': {
      if (!hasPermission(state.user, 'planRows.manage') || !state.planRows.some((row) => row.id === action.id)) return state;
      if (state.tasks.some((task) => task.rowId === action.id)) return state;
      return { ...state, planRows: state.planRows.filter((row) => row.id !== action.id) };
    }
    case 'saveManagedUser': {
      const canAccount = hasPermission(state.user, 'users.manage'), canLeave = hasPermission(state.user, 'users.entitlements');
      if (!canAccount && !canLeave) return state;
      if (!state.roles.some((role) => role.role === action.role)) return state;
      const current = state.users.find((item) => item.employeeId === action.employeeId);
      if (!current) return state;
      if (!canAccount && (action.role !== current.role || action.active !== current.active || action.hidden !== undefined && action.hidden !== (current.hidden ?? false) || action.fullName !== undefined && action.fullName !== current.fullName || action.position !== undefined && action.position !== current.position || action.rank !== undefined && action.rank !== (current.rank ?? '') || action.email !== undefined && action.email !== current.email || action.windowsLogin !== undefined && action.windowsLogin !== current.windowsLogin || action.unitId !== undefined && action.unitId !== (current.unitId ?? DEFAULT_UNIT_OF[current.employeeId] ?? ''))) return state;
      if (!canLeave && (action.annualVacationDays !== undefined || action.vacationTypeDays !== undefined || action.dayoffAccrued !== undefined)) return state;
      if (action.annualVacationDays !== undefined && !validVacationDays(action.annualVacationDays)) return state;
      if (action.vacationTypeDays !== undefined && (Object.entries(action.vacationTypeDays).some(([code, days]) => !state.dictionaries.some((d) => d.dictionary === 'vacationType' && d.code === code) || !validVacationDays(days)) || !Object.hasOwn(action.vacationTypeDays, annualVacationCode(state.dictionaries)))) return state;
      if (action.dayoffAccrued !== undefined && !validDayoffAccrued(action.dayoffAccrued)) return state;
      const windowsLogin = (action.windowsLogin ?? current.windowsLogin).trim().slice(0, 128);
      if (!windowsLogin || state.users.some((item) => item.employeeId !== action.employeeId && item.windowsLogin.toLowerCase() === windowsLogin.toLowerCase())) return state;
      if (action.unitId !== undefined && action.unitId !== '' && !state.units.some((u) => u.id === action.unitId)) return state;
      const unitId = action.unitId === undefined ? current.unitId : action.unitId || undefined;
      // ФИО, должность и почта правятся здесь же: данные сотрудника ведёт администратор,
      // независимо от способа входа и наличия Active Directory.
      const fullName = (action.fullName ?? current.fullName).trim().slice(0, 200);
      const position = (action.position ?? current.position).trim().slice(0, 200);
      const rank = (action.rank ?? current.rank ?? '').trim().slice(0, 200);
      if (action.position !== undefined && position !== current.position && position && !state.dictionaries.some((d) => d.dictionary === 'position' && d.title === position)) return state;
      if (action.rank !== undefined && rank !== (current.rank ?? '') && rank && !state.dictionaries.some((d) => d.dictionary === 'rank' && d.title === rank)) return state;
      const email = (action.email ?? current.email).trim().toLowerCase().slice(0, 200);
      if (!fullName || !email) return state;
      if (state.users.some((item) => item.employeeId !== action.employeeId && item.email.toLowerCase() === email)) return state;
      const users = state.users.map((item) => item.employeeId === action.employeeId ? { ...item, role: action.role, active: action.active, hidden: action.hidden ?? item.hidden ?? false, ...(action.vacationTypeDays !== undefined ? { annualVacationDays: action.vacationTypeDays[annualVacationCode(state.dictionaries)] } : action.annualVacationDays !== undefined ? { annualVacationDays: action.annualVacationDays } : {}), windowsLogin, unitId, fullName, position, rank, email } : item);
      const hasAdmin = users.some((item) => item.active && ['admin.access', 'users.manage', 'roles.manage'].every((permission) => permissionsFor(item.role, state.roles).includes(permission as Permission)));
      if (!hasAdmin) return state;
      const user = effectiveUser(state.user, users, state.roles);
      const now = action.now ?? new Date();
      const year = vacationYear(now, state.vacationSettings);
      const currentEntitlement = entitlementFor(state.entitlements, action.employeeId, year, state.users);
      let entitlements = action.annualVacationDays === undefined && action.vacationTypeDays === undefined ? state.entitlements : [
        ...state.entitlements.filter((e) => !(e.employeeId === action.employeeId && e.year === year)),
        { ...currentEntitlement, vacationDays: action.vacationTypeDays?.[annualVacationCode(state.dictionaries)] ?? action.annualVacationDays ?? currentEntitlement.vacationDays, ...(action.vacationTypeDays !== undefined ? { carriedOver: action.vacationTypeDays[previousVacationCode(state.dictionaries)] ?? 0, vacationTypeDays: Object.fromEntries(Object.entries(action.vacationTypeDays).filter(([code]) => code !== annualVacationCode(state.dictionaries) && code !== previousVacationCode(state.dictionaries))) } : {}) },
      ];
      if (action.dayoffAccrued !== undefined) {
        // Отгулы относятся к календарному году, даже если отпускной период начинается в другом году.
        const calendarYear = now.getFullYear();
        const calendarEntitlement = entitlementFor(entitlements, action.employeeId, calendarYear, users);
        entitlements = [
          ...entitlements.filter((e) => !(e.employeeId === action.employeeId && e.year === calendarYear)),
          { ...calendarEntitlement, dayoffAccrued: action.dayoffAccrued },
        ];
      }
      return { ...state, users, user, entitlements };
    }
    case 'addManagedUser': {
      if (!hasPermission(state.user, 'users.manage')) return state;
      const account = action.account;
      if (account.annualVacationDays !== undefined && !hasPermission(state.user, 'users.entitlements')) return state;
      if (!state.roles.some((role) => role.role === account.role)) return state;
      if (account.annualVacationDays !== undefined && !validVacationDays(account.annualVacationDays)) return state;
      const login = account.windowsLogin.trim().slice(0, 128);
      const fullName = account.fullName.trim().slice(0, 200);
      const email = account.email.trim().toLowerCase().slice(0, 200);
      if (account.position && !state.dictionaries.some((d) => d.dictionary === 'position' && d.title === account.position) || account.rank && !state.dictionaries.some((d) => d.dictionary === 'rank' && d.title === account.rank)) return state;
      if (!fullName || !login || !Number.isInteger(account.employeeId) || account.employeeId < 1) return state;
      if (state.users.some((item) => item.employeeId === account.employeeId || item.windowsLogin.toLowerCase() === login.toLowerCase())) return state;
      if (account.unitId && !state.units.some((u) => u.id === account.unitId)) return state;
      const users = [...state.users, { ...account, fullName, email, windowsLogin: login, position: account.position.trim().slice(0, 200) }];
      return { ...state, users };
    }
    case 'saveUnit': {
      // Подразделения: организация → управление → отдел → отделение, родитель — строго уровнем выше.
      if (!hasPermission(state.user, 'units.manage')) return state;
      const d = action.draft;
      const name = d.name.trim().slice(0, 200);
      if (!name || !(d.kind in PARENT_KIND)) return state;
      const existing = d.id ? state.units.find((u) => u.id === d.id) : undefined;
      if (d.id && !existing) return state;
      const parentKind = PARENT_KIND[d.kind];
      const parent = d.parentId ? state.units.find((u) => u.id === d.parentId) : undefined;
      if (parentKind ? parent?.kind !== parentKind : d.parentId !== null) return state;
      // Смена уровня у подразделения с вложенными нарушила бы иерархию.
      if (existing && existing.kind !== d.kind && state.units.some((u) => u.parentId === existing.id)) return state;
      if (d.managesParent !== undefined && typeof d.managesParent !== 'boolean') return state;
      if (d.order !== undefined && (!Number.isInteger(d.order) || d.order < 1 || d.order > 1000000)) return state;
      const order = d.order ?? existing?.order ?? (existing ? undefined : Math.min(1000000, Math.max(0, ...state.units.filter((u) => u.parentId === d.parentId).map((u) => u.order ?? 0)) + 1));
      const managesParent = d.managesParent ?? existing?.managesParent;
      const unit: Unit = { id: existing?.id ?? newId('unit'), parentId: parentKind ? d.parentId : null, kind: d.kind, name,
        ...(order !== undefined ? { order } : {}), ...(d.kind === 'section' && managesParent !== undefined ? { managesParent } : {}) };
      const units = existing ? state.units.map((u) => (u.id === unit.id ? unit : u)) : [...state.units, unit];
      return { ...state, units };
    }
    case 'saveTemplate': {
      // Шаблоны документов: название и текст с подстановками; неразбираемый шаблон не сохраняется.
      if (!hasPermission(state.user, 'templates.manage')) return state;
      const name = action.draft.name.trim().slice(0, 160);
      const body = action.draft.body.slice(0, 20000);
      if (!name || !body.trim()) return state;
      try {
        parseTemplate(body);
      } catch {
        return state;
      }
      const existing = action.draft.id ? state.templates.find((t) => t.id === action.draft.id) : undefined;
      if (action.draft.id && !existing) return state;
      const template = { id: existing?.id ?? newId('tpl'), name, body, scope: templateScope(action.draft) };
      const templates = existing ? state.templates.map((t) => (t.id === template.id ? template : t)) : [...state.templates, template];
      return { ...state, templates };
    }
    case 'deleteTemplate': {
      if (!hasPermission(state.user, 'templates.manage') || !state.templates.some((t) => t.id === action.id)) return state;
      return { ...state, templates: state.templates.filter((t) => t.id !== action.id) };
    }
    case 'deleteUnit': {
      if (!hasPermission(state.user, 'units.manage')) return state;
      if (!state.units.some((u) => u.id === action.id)) return state;
      // Удалить можно только пустое подразделение: без вложенных и без сотрудников.
      if (state.units.some((u) => u.parentId === action.id) || state.users.some((u) => (u.unitId ?? DEFAULT_UNIT_OF[u.employeeId]) === action.id)) return state;
      return { ...state, units: state.units.filter((u) => u.id !== action.id) };
    }
    case 'deleteManagedUser': {
      if (!hasPermission(state.user, 'users.manage') || state.user?.employeeId === action.employeeId) return state;
      if (!state.users.some((item) => item.employeeId === action.employeeId)) return state;
      const users = state.users.filter((item) => item.employeeId !== action.employeeId);
      const hasAdmin = users.some((item) => item.active && ['admin.access', 'users.manage', 'roles.manage'].every((permission) => permissionsFor(item.role, state.roles).includes(permission as Permission)));
      return hasAdmin ? { ...state, users } : state;
    }
    case 'saveRole': {
      if (!hasPermission(state.user, 'roles.manage') || !/^[a-z][a-z0-9_-]{0,31}$/.test(action.role) || !action.name.trim() || action.name.trim().length > 100) return state;
      const existing = state.roles.find((item) => item.role === action.role);
      if (state.roles.some((item) => item.role !== action.role && item.name.toLowerCase() === action.name.trim().toLowerCase())) return state;
      return { ...state, roles: existing ? state.roles.map((item) => item.role === action.role ? { ...item, name: action.name.trim() } : item) : [...state.roles, { role: action.role, name: action.name.trim(), permissions: [] }] };
    }
    case 'deleteRole': {
      if (!hasPermission(state.user, 'roles.manage') || ['administrator', 'manager', 'executor'].includes(action.role) || state.users.some((u) => u.role === action.role)) return state;
      return { ...state, roles: state.roles.filter((item) => item.role !== action.role) };
    }
    case 'saveRolePermissions': {
      if (!hasPermission(state.user, 'roles.manage')) return state;
      // Допустимое — всё из общего справочника. Ручной список отставал и молча отбрасывал новые права:
      // достаточно было один раз поставить флажок, и роль теряла вкладки, которых в нём не было.
      const allowed = new Set<Permission>(PERMISSIONS.map((item) => item.key));
      const permissions = [...new Set(action.permissions.filter((permission) => allowed.has(permission)))];
      const roles = state.roles.map((item) => item.role === action.role ? { ...item, permissions } : item);
      const hasAdmin = state.users.some((item) => item.active && ['admin.access', 'users.manage', 'roles.manage'].every((permission) => permissionsFor(item.role, roles).includes(permission as Permission)));
      if (!hasAdmin) return state;
      const user = effectiveUser(state.user, state.users, roles);
      return { ...state, roles, user };
    }
    case 'saveAuthentication':
      if (!hasPermission(state.user, 'authentication.manage')) return state;
      return { ...state, authentication: { mode: action.mode, allowEmergencyForm: action.allowEmergencyForm } };
    case 'saveScoring': {
      if (!hasPermission(state.user, 'scoring.manage')) return state;
      const { excludedUnitIds, excludedEmployeeIds, averageBase, byDirection } = action.scoring;
      // Исключения хранятся без повторов: список приходит из флажков и может содержать дубли.
      return {
        ...state,
        scoring: {
          excludedUnitIds: [...new Set(excludedUnitIds)],
          excludedEmployeeIds: [...new Set(excludedEmployeeIds)],
          averageBase,
          byDirection,
        },
      };
    }
    case 'resetScores': {
      // Права те же, что у правил подсчёта баллов: обнуление — их часть. Всегда возвращаем новое состояние,
      // даже если отчётов не было: иначе сервер принял бы «ничего не изменилось» за отказ в праве.
      if (!hasPermission(state.user, 'scoring.manage')) return state;
      const before = action.before;
      return { ...state, reports: before ? state.reports.filter((report) => report.weekStart >= before) : [] };
    }
    case 'saveAppearance':
      // Оформление у каждого своё и хранится в браузере, поэтому отдельного разрешения не требует.
      return { ...state, appearance: normalizeAppearance(action.appearance) };
    case 'reset':
      if (!hasPermission(state.user, 'data.reset')) return state;
      return { ...createSeed(action.now), user: effectiveUser(state.user, DEFAULT_USERS, DEFAULT_ROLES) };
  }
};

/** Сохранённые данные прежних версий (1 и 2) приводятся к текущей модели. */
type Stored = {
  version: number;
  tasks: (Partial<Task> & Omit<Task, 'category' | 'score'>)[];
  reports: AppState['reports'];
  messages: AppState['messages'];
  chatReads?: AppState['chatReads'];
  messageViews?: AppState['messageViews'];
  absences?: Absence[];
  entitlements?: Entitlement[];
  vacationSettings?: VacationSettings;
  periodSettings?: PeriodSettings;
  holidays?: import('./holidays').Holiday[];
  planRows?: PlanRow[];
  dictionaries?: DictionaryEntry[];
  users?: ManagedUser[];
  roles?: RoleDefinition[];
  accessVersion?: string;
  units?: Unit[];
  templates?: AppState['templates'];
  authentication?: AppState['authentication'];
  user: (Omit<User, 'role'> & { role?: Role }) | null;
  scores?: Record<string, number>;
};

export const isStored = (v: unknown): v is Stored =>
  typeof v === 'object' &&
  v !== null &&
  [1, 2, 3, 4, 5, 6].includes((v as Stored).version) &&
  Array.isArray((v as Stored).tasks) &&
  Array.isArray((v as Stored).reports) &&
  Array.isArray((v as Stored).messages);

export const migrate = (s: Stored): AppState => {
  const scores = s.scores ?? {};
  const roleOf = (id: number): Role => employeeById.get(id)?.role ?? 'executor';
  const users = (s.users ?? DEFAULT_USERS).map((user) => {
    const employee = employeeById.get(user.employeeId);
    return { ...user, windowsLogin: user.windowsLogin || user.email.split('@')[0], fullName: user.fullName || (employee ? `${employee.lastname} ${employee.name} ${employee.patronymic}` : user.windowsLogin), position: user.position || employee?.position || '', unitId: user.unitId ?? DEFAULT_UNIT_OF[user.employeeId] };
  });
  const roles = (s.roles ?? DEFAULT_ROLES).map((role) => s.version < 4 && role.role === 'administrator' && !role.permissions.includes('authentication.manage')
    ? { ...role, permissions: [...role.permissions, 'authentication.manage' as Permission] }
    : role);
  const state: AppState = {
    version: 6,
    tasks: s.tasks.map((t) => ({
      ...t,
      category: t.category ?? null,
      // Изменённый в версии 1 вес строки переносится в задачи этой строки.
      score: t.score !== undefined ? t.score : t.rowId && scores[t.rowId] !== undefined ? scores[t.rowId] : null,
    })),
    reports: s.reports,
    messages: s.messages,
    chatReads: s.chatReads ?? [],
    messageViews: s.messageViews ?? [],
    absences: s.absences ?? [],
    entitlements: s.entitlements ?? [],
    vacationSettings: normalizeVacationSettings(s.vacationSettings),
    periodSettings: normalizePeriodSettings(s.periodSettings),
    holidays: s.holidays ?? [],
    planRows: sortedPlanRows(s.planRows ?? planRows),
    dictionaries: withDutyTypes(withVacationTypes(s.version < 6 ? addDefaultVacationTypes(s.dictionaries ?? DEFAULT_DICTIONARIES) : (s.dictionaries ?? DEFAULT_DICTIONARIES))),
    users,
    roles: migrateAccess(s.periodSettings === undefined ? withAddedPermissions(roles) : roles, s.accessVersion),
    accessVersion: ACCESS_VERSION,
    authentication: s.authentication ?? { ...DEFAULT_AUTHENTICATION },
    scoring: { ...DEFAULT_SCORING },
    appearance: normalizeAppearance(undefined),
    units: s.units ?? DEFAULT_UNITS.map((u) => ({ ...u })),
    templates: (s.templates ?? DEFAULT_TEMPLATES).map((t) => ({ ...t, scope: templateScope(t) })),
    user: null,
  };
  const legacyUser = s.user ? { ...s.user, role: s.user.role ?? roleOf(s.user.employeeId) } : null;
  return { ...state, user: effectiveUser(legacyUser, users, state.roles) };
};

export const toData = (s: AppState): Data => ({
  tasks: s.tasks,
  reports: s.reports,
  messages: s.messages,
  chatReads: s.chatReads,
  messageViews: s.messageViews ?? [],
  absences: s.absences,
  entitlements: s.entitlements,
  vacationSettings: normalizeVacationSettings(s.vacationSettings),
  periodSettings: normalizePeriodSettings(s.periodSettings),
  holidays: s.holidays ?? [],
  planRows: s.planRows,
  dictionaries: s.dictionaries,
  users: s.users,
  roles: s.roles,
  units: s.units,
  templates: s.templates,
  authentication: s.authentication,
  scoring: s.scoring,
  accessVersion: ACCESS_VERSION,
  vacationTypesVersion: 1,
});

export const fromData = (d: Data, user: User | null): AppState => {
  const users = d.users ?? DEFAULT_USERS;
  // Отметка версии прав: если она отстала, администратору дописываются права, добавленные позже.
  // В SQL Server ту же роль играет access-version в tc_meta.
  const roles = migrateAccess(d.roles ?? DEFAULT_ROLES, d.accessVersion);
  const normalizedUsers = users.map((account) => {
    const employee = employeeById.get(account.employeeId);
    return { ...account, windowsLogin: account.windowsLogin || account.email.split('@')[0], fullName: account.fullName || (employee ? `${employee.lastname} ${employee.name} ${employee.patronymic}` : account.windowsLogin), position: account.position || employee?.position || '', unitId: account.unitId ?? DEFAULT_UNIT_OF[account.employeeId] };
  });
  const { notices: _notices, accessVersion: _accessVersion, ...rest } = d;
  return { version: 6, ...rest, accessVersion: ACCESS_VERSION, chatReads: d.chatReads ?? [], units: d.units ?? DEFAULT_UNITS.map((u) => ({ ...u })), templates: (d.templates ?? DEFAULT_TEMPLATES).map((t) => ({ ...t, scope: templateScope(t) })), planRows: sortedPlanRows(d.planRows ?? planRows), dictionaries: withDutyTypes(withVacationTypes(d.dictionaries ?? DEFAULT_DICTIONARIES)), vacationSettings: normalizeVacationSettings(d.vacationSettings), periodSettings: normalizePeriodSettings(d.periodSettings), users: normalizedUsers, roles, authentication: d.authentication ?? { ...DEFAULT_AUTHENTICATION }, scoring: d.scoring ?? { ...DEFAULT_SCORING }, appearance: normalizeAppearance(undefined), user: effectiveUser(user, normalizedUsers, roles) };
};
