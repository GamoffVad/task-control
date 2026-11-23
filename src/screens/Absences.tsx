import { holidayFor } from '../lib/holidays';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AbsenceModal } from '../components/AbsenceModal';
import { useTetrisBrush } from '../components/useTetrisBrush';
import { TetrisRow } from '../components/TetrisRow';
import { TetrisCrosshair } from '../components/TetrisCrosshair';
import { absColor } from '../components/absColor';
import { Icon } from '../components/Icons';
import { useTaskEditor } from '../components/taskEditor';
import { GroupFilter } from '../components/ui';
import { MultiSelect, Stepper } from '../kit';
import {
  absenceDays,
  absenceEnd,
  balanceFor,
  covers,
  findClashes,
  fmtDayRanges,
  fmtShare,
  fmtSpan,
  isActive,
  shareIfApproved,
  vacationLoad,
  VACATION_LIMIT,
  type AbsenceDraft,
  type Clash,
} from '../lib/absences';
import { ABSENCE_TYPES, absenceType, department, employees, groupMembers, shortName } from '../lib/data';
import { addDays, addMonths, fmtDate, fmtMonthYear, fmtWeekday, isSameDay, plural, startOfDay, toDateKey } from '../lib/dates';
import { isManager } from '../lib/permissions';
import { visibleBottom } from '../lib/viewport';
import { tetrisXlsx } from '../lib/tetrisExport';
import { saveBlob } from '../lib/download';
import { useStore } from '../lib/store';
import type { Absence, AbsenceType, Task } from '../lib/types';
import { vacationPeriodLabel, vacationTypeTitle, vacationYear } from '../lib/vacations';
import { dutyTypeTitle } from '../lib/eventTypes';
import { hasPermission } from '../lib/access';
import { tetrisExtraColumns } from '../lib/tetrisSettings';
import { staffingSummary } from '../lib/tetrisMetrics';
import { Checkbox } from '../kit';
import './tetrisAdmin.css';

const SEVERITY: Record<Clash['severity'], [string, string]> = {
  overdue: ['Просрочено', 'var(--danger)'],
  risk: ['Под угрозой', 'var(--danger)'],
  request: ['По заявке', 'var(--amber)'],
};

type Editing = { absence?: Absence; defaults?: Partial<AbsenceDraft> } | null;
type TetrisTab = 'graph' | 'review';
const TETRIS_TABS = [{ id: 'graph', label: 'График' }, { id: 'review', label: 'Пересечения и заявки' }] as const;
const NO_ABSENCES: Absence[] = [], NO_TASKS: Task[] = [];

export const Absences = () => {
  const { state, dispatch } = useStore();
  const { openTask } = useTaskEditor();
  const manager = isManager(state.user);
  const me = state.user?.employeeId ?? 0;
  const todayKey = toDateKey(new Date());
  const today = useMemo(() => startOfDay(new Date(`${todayKey}T00:00`)), [todayKey]);
  const [month, setMonth] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [group, setGroup] = useState('all');
  const [hidden, setHidden] = useState<Set<AbsenceType>>(new Set());
  const [editing, setEditing] = useState<Editing>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [tab, setTab] = useState<TetrisTab>('graph');
  const [adminMode, setAdminMode] = useState(false);
  const extraEnabled = hasPermission(state.user, 'admin.access') && tetrisExtraColumns(state.user?.employeeId);
  const showExtra = extraEnabled && adminMode;
  const pendingReveal = useRef<string | null>(null);

  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const days = useMemo(() => Array.from({ length: new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate() }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1)), [month]);
  const monthStart = days[0];
  const monthEnd = days[days.length - 1];
  const year = month.getFullYear();
  const balanceDate = today >= monthStart && today <= monthEnd ? today : month;

  // Подразделения идут целыми группами; внутри — общий порядок должностей.
  const { people, staffGroup, allPeople } = useMemo(() => {
    const allPeople = [...employees];
    const staffGroup = new Map(department.groups.flatMap((g) => g.employeeIds.map((id) => [id, g.id] as const)));
    if (group !== 'all') return { allPeople, staffGroup, people: [...groupMembers(group)] };
    const positionOrder = new Map(state.dictionaries.filter((d) => d.dictionary === 'position').map((d) => [d.title, d.order ?? Number.MAX_SAFE_INTEGER]));
    const buckets = department.groups.map((g, index) => {
      const members = allPeople.filter((person) => staffGroup.get(person.id) === g.id);
      const highest = Math.min(Number.MAX_SAFE_INTEGER, ...members.map((person) => positionOrder.get(person.position) ?? Number.MAX_SAFE_INTEGER));
      return { index, highest, members, order: state.units.find((unit) => unit.id === g.id)?.order ?? Number.MAX_SAFE_INTEGER };
    }).filter((bucket) => bucket.members.length);
    buckets.sort((a, b) => a.order - b.order || a.highest - b.highest || a.index - b.index);
    const ungrouped = allPeople.filter((person) => !staffGroup.has(person.id));
    return { allPeople, staffGroup, people: [...buckets.flatMap((bucket) => bucket.members), ...ungrouped] };
    // syncStaff обновляет живые employees/department при изменении этих двух наборов.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group, state.users, state.units, state.dictionaries]);
  const clashes = useMemo(() => findClashes(state.tasks, state.absences), [state.tasks, state.absences]);
  // Исполнитель видит пересечения только по своим задачам.
  const myClashes = manager ? clashes : clashes.filter((c) => c.employeeId === me);
  const requests = useMemo(() => state.absences.filter((a) => a.status === 'request').sort((a, b) => a.from.localeCompare(b.from)), [state.absences]);

  const absentToday = useMemo(() => allPeople.filter((e) => state.absences.some((a) => a.type !== 'duty' && a.employeeId === e.id && a.status === 'approved' && today >= new Date(`${a.from}T00:00`) && today <= absenceEnd(a))), [state.absences, allPeople, today]);
  // Сколько сотрудников группы одновременно в отпуске: при доле выше порога — предупреждение.
  const load = useMemo(() => vacationLoad(state.absences, people.map((e) => e.id), days, today), [state.absences, people, days, today]);
  const overDays = new Set(load.over.map((d) => d.getDate()));
  const overReqDays = new Set(load.overWithRequests.map((d) => d.getDate()));
  const allIds = useMemo(() => allPeople.map((e) => e.id), [allPeople]);
  const seniorPosition = useMemo(() => state.dictionaries.filter((d) => d.dictionary === 'position').sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))[0]?.title, [state.dictionaries]);
  // Итоговая строка графика: сколько сотрудников отсутствует в каждый день (согласованные отсутствия любого вида).
  const absentByDay = useMemo(() => days.map((d) => people.filter((e) => state.absences.some((a) => a.type !== 'duty' && a.employeeId === e.id && a.status === 'approved' && covers(a, d, today)))), [state.absences, days, people, today]);

  // График занимает высоту окна под шапкой раздела и прокручивается внутри себя:
  // строка дней закреплена сверху, итоговая строка «Отсутствуют, %» — снизу.
  // Легенда стоит под графиком — график оставляет под неё место, чтобы она была видна без прокрутки страницы.
  const board = useRef<HTMLDivElement>(null);
  const legend = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const brush = useTetrisBrush(board, month, setMonth, (type) => setHidden((prev) => prev.has(type) ? new Set([...prev].filter((t) => t !== type)) : prev));
  const visibleByEmployee = useMemo(() => {
    const byEmployee = new Map<number, Absence[]>();
    for (const a of state.absences) if (isActive(a) && !hidden.has(a.type)) {
      const list = byEmployee.get(a.employeeId) ?? [];
      list.push(a); byEmployee.set(a.employeeId, list);
    }
    return byEmployee;
  }, [state.absences, hidden]);
  const previewAbsences = useMemo(() => brush.preview && !brush.preview.error ? brush.preview.absences.filter((a) => isActive(a) && !hidden.has(a.type)) : null, [brush.preview, hidden]);
  const tasksByEmployee = useMemo(() => {
    const byEmployee = new Map<number, Task[]>(), end = addDays(monthEnd, 1);
    for (const t of state.tasks) if (!t.local && new Date(t.end) >= monthStart && new Date(t.end) < end) for (const employeeId of new Set(t.assigneeIds)) {
      const list = byEmployee.get(employeeId) ?? [];
      list.push(t); byEmployee.set(employeeId, list);
    }
    return byEmployee;
  }, [state.tasks, monthStart, monthEnd]);
  useLayoutEffect(() => {
    const el = board.current;
    if (!el || tab !== 'graph') return;
    const fit = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      const below = legend.current?.offsetHeight ?? 0;
      const available = Math.floor(visibleBottom() - top - 16 - below);
      // Если шапка занимает почти всё окно (телефон, сильный масштаб), оставляем
      // только прокрутку страницы, а не вторую вертикальную прокрутку матрицы.
      el.style.setProperty('--tl-max', window.innerWidth >= 768 && available >= 144 ? `${available}px` : 'none');
    };
    fit();
    window.addEventListener('resize', fit);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    if (controls.current) observer?.observe(controls.current);
    if (legend.current) observer?.observe(legend.current);
    const header = document.querySelector('.topbar');
    if (header) observer?.observe(header);
    const toolbar = document.querySelector('.tt-head');
    if (toolbar) observer?.observe(toolbar);
    return () => { window.removeEventListener('resize', fit); observer?.disconnect(); };
  }, [tab]);

  useLayoutEffect(() => {
    if (tab !== 'graph' || !pendingReveal.current) return;
    const target = document.getElementById(`abs-${pendingReveal.current}`);
    target?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
    target?.focus({ preventScroll: true });
    pendingReveal.current = null;
  });

  const selectTab = (next: TetrisTab) => {
    if (next !== tab) brush.suspend();
    setTab(next);
  };


  // Выгрузка матрицы месяца: те же сотрудники, дни и цвета видов, что на графике.
  const exportExcel = () => {
    const file = tetrisXlsx({
      month,
      days,
      people,
      absences: state.absences.filter((a) => !hidden.has(a.type)),
      tasks: state.tasks.filter((task) => !task.local),
      dictionaries: state.dictionaries,
      holidays: state.holidays,
      vacationPeriodLabel: vacationPeriodLabel(vacationYear(balanceDate, state.vacationSettings), state.vacationSettings),
      types: ABSENCE_TYPES.map((t) => ({ key: t.key, label: t.label, full: t.full })),
      balance: (employeeId) => {
        if (!manager && employeeId !== me) return null;
        const bal = balanceFor(state.absences, state.entitlements, employeeId, year, today, { users: state.users, settings: state.vacationSettings, dictionaries: state.dictionaries, referenceDate: balanceDate });
        return { vacation: bal.vacation.left, dayoff: bal.dayoff.left };
      },
      clashes,
      today,
    });
    saveBlob(`tetris-${toDateKey(month).slice(0, 7)}.xlsx`, file);
  };

  const create = useCallback((employeeId: number, day?: Date) =>
    setEditing({ defaults: { employeeId, from: toDateKey(day ?? today), to: toDateKey(day ?? today) } }), [today]);
  const edit = useCallback((absence: Absence) => setEditing({ absence }), []);


  return (
    <div className="tetris-page">
      <h1 className="sr-only">Тетрис</h1>
      <div className="tt-head">
        <div className="seg tt-tabs" role="tablist" aria-label="Раздел Тетриса" onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          const index = e.key === 'Home' ? 0 : e.key === 'End' ? 1 : tab === 'graph' ? 1 : 0;
          const next = TETRIS_TABS[index].id;
          selectTab(next);
          document.getElementById(`tt-tab-${next}`)?.focus();
        }}>
          {TETRIS_TABS.map((item) => <button key={item.id} type="button" role="tab" id={`tt-tab-${item.id}`} data-label={item.label} aria-controls={`tt-panel-${item.id}`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => selectTab(item.id)}><span className="seg-label">{item.label}</span></button>)}
        </div>
        <div className="tt-tools" hidden={tab !== 'graph'}>
          <Stepper
            compact
            label="Месяц"
            value={fmtMonthYear(month)}
            onPrev={() => setMonth((m) => addMonths(m, -1))}
            onNext={() => setMonth((m) => addMonths(m, 1))}
            onToday={() => setMonth(new Date(today.getFullYear(), today.getMonth(), 1))}
            todayLabel="Текущий"
          />
          <div className="tt-group">
            <span className="caps">Группа</span>
            <GroupFilter value={group} onChange={setGroup} />
          </div>
          {/* Виды событий — после группы, перед выгрузкой: выгрузка учитывает и этот фильтр. */}
          <div className="tt-group tt-filter">
            <span className="caps">Виды</span>
            <MultiSelect<AbsenceType>
              label="Виды событий"
              allLabel="все виды"
              options={ABSENCE_TYPES.map((t) => ({ value: t.key, label: t.label, style: absColor(t.key) }))}
              value={ABSENCE_TYPES.map((t) => t.key).filter((k) => !hidden.has(k))}
              onChange={(shown) => setHidden(new Set(ABSENCE_TYPES.map((t) => t.key).filter((k) => !shown.includes(k))))}
            />
          </div>
          {brush.tools}
          {extraEnabled && <Checkbox checked={adminMode} onChange={setAdminMode}>Административный режим</Checkbox>}
        </div>
        <div className="tt-actions" hidden={tab !== 'graph'}>
            <button type="button" className="icon-btn file-export" aria-label="Выгрузить в Excel" data-tip="Выгрузить в Excel" onClick={exportExcel}>
              <Icon.Excel size={22} />
            </button>
        </div>
      </div>

      <div id="tt-panel-graph" role="tabpanel" aria-labelledby="tt-tab-graph" hidden={tab !== 'graph'}>
      <div className="tt-graph-controls" ref={controls}>

      <section className="tt-stats" aria-label="Сводка">
        <div className="tt-stat" data-tip={staffingSummary(state.absences, allIds, today, today)}>
          <span className="caps">Сегодня отсутствуют</span>
          <b className="num">{absentToday.length}</b>
          <span className="expl" data-tip={`${absentToday.length ? `${absentToday.map((e) => shortName(e.id)).join(', ')}. ` : ''}${staffingSummary(state.absences, allIds, today, today)}`}>
            {absentToday.length === 0
              ? 'все на месте'
              : absentToday.length > 3
                ? `${absentToday.slice(0, 3).map((e) => shortName(e.id)).join(', ')} и ещё ${absentToday.length - 3}`
                : absentToday.map((e) => shortName(e.id)).join(', ')}
          </span>
        </div>
        <div className="tt-stat">
          <span className="caps">Пересечения со сроками</span>
          <b className={`num${myClashes.length ? ' danger' : ''}`}>{myClashes.length}</b>
          <span className="expl">{manager ? 'задачи, исполнитель которых отсутствует' : 'Ваши задачи на время события'}</span>
        </div>
        <div className={`tt-stat${load.over.length ? ' bad' : load.overWithRequests.length ? ' warn' : ''}`} data-tip={`Порог — ${fmtShare(VACATION_LIMIT)} сотрудников одновременно`}>
          <span className="caps">Пик отпусков</span>
          <b className="num">{fmtShare(load.share)}</b>
          <span className="expl">
            {load.peak > 0 ? `${load.peak} из ${load.size} · ${fmtDayRanges(load.peakDays)}` : 'в этом месяце никого'}
          </span>
        </div>
        <div className="tt-stat">
          <span className="caps">{manager ? 'Заявки' : 'Мои заявки'}</span>
          <b className="num">{manager ? requests.length : requests.filter((r) => r.employeeId === me).length}</b>
          <span className="expl">ожидают решения{manager ? '' : ' руководителя'}</span>
        </div>
      </section>
      {(load.over.length > 0 || load.overWithRequests.length > 0) && (
        <p className={`tt-warn${load.over.length ? '' : ' soft'}`} role="status">
          {load.over.length > 0 ? (
            <>
              <b>В отпуске больше {fmtShare(VACATION_LIMIT)} {group === 'all' ? 'отдела' : 'группы'}</b> — до {fmtShare(load.share)} ({load.peak} из {load.size}): {fmtDayRanges(load.over)}. Сдвиньте отпуск или договоритесь о замене.
            </>
          ) : (
            <>
              <b>Заявки превысят порог {fmtShare(VACATION_LIMIT)}</b>: если их согласовать, в отпуске будет до {fmtShare(load.shareWithRequests)} ({load.peakWithRequests} из {load.size}) — {fmtDayRanges(load.overWithRequests)}.
            </>
          )}
        </p>
      )}

      {brush.hint}
      {brush.menu}
      </div>
      <div className={`tl-board${brush.drawing ? ' tl-brush-mode' : ''}`} ref={board} {...brush.bindings}>
        <div className={`tl${showExtra ? ' tl-admin' : ''}`} style={{ ['--days' as string]: daysInMonth, ['--rows' as string]: people.length }} role="grid" aria-label={`График событий: ${fmtMonthYear(month)}`}>
          <div className="tl-corner"><span className="caps">Сотрудник</span></div>
          {showExtra && <div className="tl-metrics-head" aria-label="Дополнительные показатели"><span title="Начислено отгулов за календарный год, включая начисленные вручную">Отгулы<br />начислено</span><span title="Остаток отгулов за календарный год">Отгулы<br />остаток</span><span title="Фактически использовано отгулов за календарный год">Отгулы<br />использ.</span><span>Болезнь<br />дни</span><span>Командир.<br />дни</span><span>Учёба<br />дни</span><span title="Остаток отпуска / фактически использованные дни в отпускном периоде">Отпуск<br />ост. / исп.</span></div>}
          {days.map((d) => (
            <div
              key={d.getDate()}
              className={`tl-dh${[0, 6].includes(d.getDay()) ? ' we' : ''}${holidayFor(d, state.holidays) ? ' holiday' : ''}${isSameDay(d, today) ? ' today' : ''}${overDays.has(d.getDate()) ? ' over' : overReqDays.has(d.getDate()) ? ' over-req' : ''}`}
              data-tip={[holidayFor(d, state.holidays)?.description, overDays.has(d.getDate()) ? `В отпуске больше ${fmtShare(VACATION_LIMIT)}` : overReqDays.has(d.getDate()) ? `С заявками в отпуске будет больше ${fmtShare(VACATION_LIMIT)}` : ''].filter(Boolean).join(' · ') || undefined}
            >
              <b>{d.getDate()}</b>
              {fmtWeekday(d)}
            </div>
          ))}
          {people.map((e, index) => <TetrisRow key={e.id} employee={e}
            showExtra={showExtra} senior={!!seniorPosition && e.position === seniorPosition}
            groupStart={index > 0 && staffGroup.get(e.id) !== staffGroup.get(people[index - 1].id)}
            days={days} today={today} balanceDate={balanceDate} tasks={tasksByEmployee.get(e.id) ?? NO_TASKS}
            absences={brush.stroke?.employeeId === e.id && previewAbsences ? previewAbsences : visibleByEmployee.get(e.id) ?? NO_ABSENCES}
            clashes={clashes} flash={flash} stroke={brush.stroke?.employeeId === e.id ? brush.stroke : null}
            invalid={brush.stroke?.employeeId === e.id && !!brush.preview?.error} onCreate={create} onEdit={edit} />)}
          <div className="tl-foot-label" data-tip="Доля сотрудников с согласованным событием любого вида">
            <span className="caps">Отсутствуют, %</span>
          </div>
          {showExtra && <div className="tl-metrics-foot" aria-hidden="true" />}
          {absentByDay.map((list, i) => {
            const share = people.length ? list.length / people.length : 0;
            return (
              <div
                key={i + 1}
                className={`tl-foot${share > VACATION_LIMIT ? ' hi' : list.length ? ' some' : ''}${[0, 6].includes(days[i].getDay()) ? ' we' : ''}`}
                data-tip={`${fmtDate(days[i])}: ${list.length} из ${people.length}${list.length ? ` — ${list.map((e) => shortName(e.id)).join(', ')}` : ''}. ${staffingSummary(state.absences, people.map((e) => e.id), days[i], today)}`}
              >
                {list.length ? fmtShare(share) : '—'}
              </div>
            );
          })}
        </div>
      </div>

      <TetrisCrosshair board={board} month={month} people={people} active={tab === 'graph' && editing === null} />
      <div className="tl-legend tt-legend" ref={legend}>
        <span><i className="lg-bar" />согласовано</span>
        <span><i className="lg-req" />заявка</span>
        <span className="tl-legend-title">Сроки задач:</span>
        <span><i className="lg-dl" />назначен</span>
        <span><i className="lg-dl done" />выполнен</span>
        <span><i className="lg-dl bad" />во время события</span>
        {manager && <span>остаток отпуска и отгулов — в подсказке у фамилии</span>}
      </div>
      </div>

      <div id="tt-panel-review" role="tabpanel" aria-labelledby="tt-tab-review" hidden={tab !== 'review'}>
      {tab === 'review' && <div className="split split--half">
        <section className="card" aria-label="Пересечения со сроками задач">
          <div className="card-head">
            <h2>Пересечения со сроками задач</h2>
            <span className="caps">{myClashes.length} {plural(myClashes.length, 'задача', 'задачи', 'задач')}</span>
          </div>
          {myClashes.length === 0 && <p className="empty">Сроки задач не приходятся на события исполнителей.</p>}
          <ul className="clash-list">
            {myClashes.map((c) => {
              const [label, color] = SEVERITY[c.severity];
              return (
                <li key={`${c.task.id}-${c.employeeId}`} style={{ ['--sev' as string]: color }}>
                  <button type="button" className="t" onClick={() => openTask({ task: c.task })}>
                    {c.task.title}
                  </button>
                  <span className="sev">{label}</span>
                  <span className="m">
                    {shortName(c.employeeId)} · срок <span className="num">{fmtDate(new Date(c.task.end))}</span> · {(c.absence.type === 'vacation' ? vacationTypeTitle(c.absence, state.dictionaries) : absenceType(c.absence.type).full).toLowerCase()} {fmtSpan(c.absence)}
                    {c.absence.status === 'request' && ' (заявка)'}
                  </span>
                  <span className="act">
                    <button type="button" className="text-action" onClick={() => openTask({ task: c.task })}>
                      {manager ? 'Перенести срок или передать задачу' : 'Открыть задачу'}
                    </button>
                    <button
                      type="button"
                      className="text-action"
                      onClick={() => {
                        const d = new Date(`${c.absence.from}T00:00`);
                        setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
                        setGroup('all');
                        setHidden((prev) => new Set([...prev].filter((type) => type !== c.absence.type)));
                        setFlash(c.absence.id);
                        pendingReveal.current = c.absence.id;
                        selectTab('graph');
                      }}
                    >
                      Показать на графике
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="card" aria-label="Заявки">
          <div className="card-head">
            <h2>{manager ? 'Заявки на согласование' : 'Мои заявки'}</h2>
            <span className="caps">{fmtMonthYear(today)}</span>
          </div>
          {(manager ? requests : requests.filter((r) => r.employeeId === me)).length === 0 && <p className="empty">Заявок нет.</p>}
          <ul className="clash-list">
            {(manager ? requests : requests.filter((r) => r.employeeId === me)).map((r) => {
              const affected = clashes.filter((c) => c.absence.id === r.id).length;
              return (
                <li key={r.id} style={{ ...absColor(r, state.dictionaries), ['--sev' as string]: 'var(--c)' }}>
                  <button type="button" className="t" onClick={() => setEditing({ absence: r })}>
                    {shortName(r.employeeId)} — {(r.type === 'vacation' ? vacationTypeTitle(r, state.dictionaries) : r.type === 'duty' ? dutyTypeTitle(r, state.dictionaries) : absenceType(r.type).full).toLowerCase()}
                  </button>
                  <span className="sev" style={{ color: 'var(--amber)' }}>заявка</span>
                  <span className="m">
                    {fmtSpan(r)} · {absenceDays(r)} дн.
                    {affected > 0 && <span className="absent-mark"> · задевает {affected} {plural(affected, 'задачу', 'задачи', 'задач')}</span>}
                    {shareIfApproved(state.absences, r, allIds) > VACATION_LIMIT && (
                      <span className="absent-mark"> · в отпуске будет {fmtShare(shareIfApproved(state.absences, r, allIds))} отдела</span>
                    )}
                  </span>
                  {manager && (
                    <span className="act">
                      <button type="button" className="text-action" style={{ color: 'var(--ok)' }} onClick={() => dispatch({ type: 'decideAbsence', id: r.id, status: 'approved' })}>
                        Согласовать
                      </button>
                      <button type="button" className="text-action danger" onClick={() => dispatch({ type: 'decideAbsence', id: r.id, status: 'rejected' })}>
                        Отклонить
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>}
      </div>

      {editing && <AbsenceModal key={editing.absence?.id ?? 'new'} absence={editing.absence} defaults={editing.defaults} onClose={() => setEditing(null)} />}
    </div>
  );
};
