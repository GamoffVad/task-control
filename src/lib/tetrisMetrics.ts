import { addDays, fromDateKey, startOfDay, toDateKey } from './dates';
import { absenceEnd, covers, daysBetween } from './absences';
import { previousVacationCode, vacationPeriod, vacationYear } from './vacations';
import type { Absence, DictionaryEntry, VacationSettings } from './types';

/** Фактически наступившие дни согласованных событий, без двойного счёта пересечений. */
export const elapsedEventDays = (absences: Absence[], employeeId: number, type: string, from: Date, to: Date, today: Date): number => {
  const cutoff = startOfDay(today) < to ? startOfDay(today) : to;
  const dates = new Set<string>();
  for (const a of absences) {
    if (a.employeeId !== employeeId || a.type !== type || a.status !== 'approved') continue;
    const first = addDays(fromDateKey(a.from), a.type === 'vacation' ? a.travelDaysBefore ?? 0 : 0);
    const last = addDays(absenceEnd(a, today), a.type === 'vacation' ? -(a.travelDaysAfter ?? 0) : 0);
    for (let d = first > from ? first : from; d <= last && d <= cutoff; d = addDays(d, 1)) {
      if (daysBetween(type, d, d)) dates.add(toDateKey(d));
    }
  }
  return dates.size;
};

export const tetrisMetrics = (absences: Absence[], employeeId: number, year: number, today: Date, referenceDate: Date, settings?: VacationSettings) => {
  const from = new Date(year, 0, 1), to = new Date(year, 11, 31);
  const period = vacationPeriod(vacationYear(referenceDate, settings), settings);
  return {
    dayoff: elapsedEventDays(absences, employeeId, 'dayoff', from, to, today),
    sick: elapsedEventDays(absences, employeeId, 'sick', from, to, today),
    trip: elapsedEventDays(absences, employeeId, 'trip', from, to, today),
    study: elapsedEventDays(absences, employeeId, 'study', from, to, today),
    vacation: elapsedEventDays(absences, employeeId, 'vacation', period.from, period.to, today),
  };
};

/** Счёт сотрудников по видам (при пересечении видов сотрудник попадает в оба счётчика). */
export const staffingSummary = (absences: Absence[], employeeIds: number[], date: Date, today: Date): string => {
  const approved = absences.filter((a) => a.status === 'approved' && a.type !== 'duty' && employeeIds.includes(a.employeeId) && covers(a, date, today));
  const count = (type: string) => new Set(approved.filter((a) => a.type === type).map((a) => a.employeeId)).size;
  const away = new Set(approved.map((a) => a.employeeId));
  const other = new Set(approved.filter((a) => !['vacation', 'trip', 'sick', 'study'].includes(a.type)).map((a) => a.employeeId)).size;
  return `В отпуске: ${count('vacation')} · В командировке: ${count('trip')} · На больничном: ${count('sick')} · На учебе: ${count('study')}${other ? ` · Другие отсутствия: ${other}` : ''} · На месте: ${employeeIds.length - away.size}`;
};

export const previousVacationDetails = (balance: { vacationByType: Record<string, { total: number; used: number; current: number; planned: number; left: number }> }, dictionaries: DictionaryEntry[]): string | undefined => {
  const prior = balance.vacationByType[previousVacationCode(dictionaries)];
  if (!prior || prior.total <= 0) return undefined;
  return `Отпуск за прошлый год: положено ${prior.total}, использовано ${prior.used}, текущий ${prior.current}, запланировано ${prior.planned}, остаток ${prior.left} дн.`;
};
