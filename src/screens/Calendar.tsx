import { holidayFor } from '../lib/holidays';
import { useEffect, useMemo, useState, type ReactNode, type PointerEvent } from 'react';
import { useTaskEditor } from '../components/taskEditor';
import { TaskTripLabel } from '../components/TaskTripLabel';
import { EmployeeFilter, GroupFilter } from '../components/ui';
import { Button, FilterCard, MultiSelect, PageHeader, SearchField, Segmented, Select, Stepper } from '../kit';
import { CATEGORIES, categoryLabel, groupMembers, shortName, unitOf } from '../lib/data';
import { catColor, useCategoryOptions, type CatKey } from '../lib/categories';
import {
  addDays,
  addMonths,
  fmtDate,
  fmtDateTime,
  fmtDayMonth,
  fmtMonthYear,
  fmtRange,
  fmtTime,
  fmtWeekday,
  isSameDay,
  startOfDay,
  startOfWeek,
} from '../lib/dates';
import { isOverdue, searchTasks } from '../lib/logic';
import { FIRST_HOUR, LAST_HOUR, layoutDay, movedTaskDates } from '../lib/calendarLayout';
import { isManager, taskAccess } from '../lib/permissions';
import { useCalendarDrag, type CalendarDrop } from '../lib/useCalendarDrag';
import { loadCalendarView, storeCalendarView } from '../lib/calendarView';
import { loadCalendarStatus, storeCalendarStatus, type CalendarTaskStatus } from '../lib/calendarStatus';
import { calendarOffset } from '../lib/calendarScale';
import { useCalendarScale } from '../lib/useCalendarScale';
import { useScope } from '../lib/useScope';
import { inScope } from '../lib/visibility';
import { unitWithDescendants } from '../lib/units';
import { useStore } from '../lib/store';
import { useClashes } from '../lib/useClashes';
import type { Clash } from '../lib/absences';
import type { CalendarView, Task } from '../lib/types';

const HOURS = Array.from({ length: LAST_HOUR - FIRST_HOUR }, (_, i) => FIRST_HOUR + i);

const VIEWS: { value: CalendarView; label: string }[] = [
  { value: 'day', label: 'День' },
  { value: 'week', label: 'Неделя' },
  { value: 'month', label: 'Месяц' },
];

const catStyle = (t: Pick<Task, 'category'>) => catColor(t.category ?? 'none');
const stateClass = (t: Task, now: Date) => (t.done ? ' done' : isOverdue(t, now) ? ' overdue' : '');
/** Исполнители мероприятия: в узком событии — первый и «+N», иначе все. */
const whoOf = (t: Task, short = false) => {
  const names = t.assigneeIds.map(shortName);
  return short && names.length > 1 ? `${names[0]} +${names.length - 1}` : names.join(', ');
};

/** Значок состояния: цвет события занят категорией, поэтому исполнение и просрочка — знаком. */
const StateMark = ({ task, now }: { task: Task; now: Date }) =>
  task.done ? (
    <span className="state ok" aria-label="исполнено">✓</span>
  ) : isOverdue(task, now) ? (
    <span className="state bad" aria-label="просрочено">!</span>
  ) : null;

/** Подсветка найденных слов в строке. */
const highlight = (text: string, query: string): ReactNode => {
  const words = query.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[её]/gi, '[её]'));
  if (!words.length) return text;
  const parts = text.split(new RegExp(`(${words.join('|')})`, 'gi'));
  return parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p));
};

export const Calendar = () => {
  const { state, dispatch } = useStore();
  const { openTask } = useTaskEditor();
  const manager = isManager(state.user);
  const employeeId = state.user?.employeeId;
  // Вид запоминается за сотрудником: при следующем заходе календарь открывается в том же виде.
  const [view, setViewState] = useState<CalendarView>(() => loadCalendarView(employeeId));
  const setView = (next: CalendarView) => {
    setViewState(next);
    storeCalendarView(next, employeeId);
  };
  const [cursor, setCursor] = useState(() => startOfDay(new Date()));
  // Исполнитель видит свои задачи; руководитель может сузить доступную ему область фильтрами.
  const [employee, setEmployee] = useState<number | null>(manager ? null : (state.user?.employeeId ?? null));
  const [group, setGroup] = useState('all');
  const scope = useScope();
  const groupIds = useMemo(() => {
    const inside = unitWithDescendants(state.units, group);
    return new Set(state.users.filter((account) => inScope(scope, account.employeeId) &&
      (group === 'all' || (group === 'unit-none'
        ? groupMembers(group).some((person) => person.id === account.employeeId)
        : inside.has(unitOf(account) ?? '')))).map((account) => account.employeeId));
  }, [group, state.users, state.units, scope]);
  const people = groupMembers('all').filter((person) => groupIds.has(person.id));
  const changeGroup = (next: string) => {
    setGroup(next);
    if (employee !== null && !groupMembers(next).some((person) => person.id === employee)) setEmployee(null);
  };
  const [query, setQuery] = useState('');
  const [hideUnplanned, setHideUnplanned] = useState(false);
  const [status, setStatusState] = useState<CalendarTaskStatus>(() => loadCalendarStatus(employeeId));
  const setStatus = (next: CalendarTaskStatus) => {
    setStatusState(next);
    storeCalendarStatus(next, employeeId);
  };
  const { keys: allCats, options: catOptions } = useCategoryOptions();
  // Снятые категории хранятся отдельно: добавленная в словаре категория сразу показывается.
  const [hiddenCats, setHiddenCats] = useState<Set<CatKey>>(() => new Set());
  const cats = useMemo(() => new Set(allCats.filter((k) => !hiddenCats.has(k))), [allCats, hiddenCats]);
  const [now, setNow] = useState(() => new Date());
  const clashes = useClashes();
  const [moveMessage, setMoveMessage] = useState('');
  const [movementEnabled, setMovementEnabled] = useState(false);
  const canMove = (task: Task) => movementEnabled && taskAccess(state.user, task).plan;
  const moveTask = (task: Task, start: Date) => {
    if (!canMove(task) || start.getTime() === new Date(task.start).getTime()) return;
    dispatch({ type: 'saveTask', draft: { ...task, ...movedTaskDates(task, start) } });
    setMoveMessage(`Перенесено: ${task.title} — ${fmtDateTime(start)}`);
  };
  const resizeTask = (task: Task, start: Date, end: Date) => {
    if (!canMove(task) || end.getTime() - start.getTime() < 30 * 60_000 || (start.toISOString() === task.start && end.toISOString() === task.end)) return;
    dispatch({ type: 'saveTask', draft: { ...task, start: start.toISOString(), end: end.toISOString() } });
    setMoveMessage(`Период изменён: ${task.title} — ${fmtDateTime(start)} – ${fmtDateTime(end)}`);
  };
  const step = (dir: 1 | -1) => {
    if (view === 'day') setCursor((c) => addDays(c, dir));
    else if (view === 'month') setCursor((c) => addMonths(c, dir));
    else setCursor((c) => addDays(c, 7 * dir));
  };
  const { root, draggingId, resizing, drop, edgeDirection, onStart, ...dragEvents } = useCalendarDrag(state.tasks, canMove, moveTask, {
    onNavigate: step,
    periodKey: `${view}:${cursor.toISOString()}`,
    onResize: resizeTask,
  });
  const drag = { draggingId, drop, onStart, canMove };

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const tasks = useMemo(() => {
    const planIds = new Set(state.planRows.map((row) => row.id));
    const byFilters = state.tasks.filter(
      (t) => (!hideUnplanned || (!!t.rowId && planIds.has(t.rowId))) && (group === 'all' || t.assigneeIds.some((id) => groupIds.has(id))) && (employee === null || t.assigneeIds.includes(employee)) && cats.has(t.category ?? 'none') && (status === 'all' || t.done === (status === 'done')),
    );
    return searchTasks(byFilters, query, state.planRows);
  }, [state.tasks, state.planRows, group, groupIds, employee, cats, query, status, hideUnplanned]);

  const found = useMemo(() => (query.trim() ? [...tasks].sort((a, b) => b.start.localeCompare(a.start)) : []), [tasks, query]);

  const days = useMemo(() => {
    if (view === 'day') return [cursor];
    const monday = startOfWeek(cursor);
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  }, [view, cursor]);
  const { grid, heights } = useCalendarScale(tasks, days, view);

  const title =
    view === 'day'
      ? `${fmtWeekday(cursor)}, ${fmtDayMonth(cursor)}`
      : view === 'month'
        ? fmtMonthYear(cursor)
        : fmtRange(days[0], days[days.length - 1]);

  const create = (start: Date, minutes = 60) =>
    openTask({
      defaults: {
        start: start.toISOString(),
        end: new Date(start.getTime() + minutes * 60_000).toISOString(),
        assigneeIds: employee ? [employee] : [],
      },
    });


  const goTo = (t: Task) => {
    setCursor(startOfDay(new Date(t.start)));
    openTask({ task: t });
  };
  const interactionNote = resizing && drop
    ? `Новый период: ${fmtDateTime(drop.start)} – ${fmtDateTime(drop.end)}`
    : !movementEnabled ? 'Перемещение карточек заблокировано. Включите его в шапке календаря.' : moveMessage || 'Переносите задачу за середину, меняйте период за края. У края календаря — смена дня/недели/месяца. Escape — отмена.';

  return (
    <div className={`calendar-layout${draggingId ? ' calendar-dragging' : ''}${resizing ? ' calendar-resizing' : ''}`} ref={root} tabIndex={-1} {...dragEvents}>
      {/* Заголовок и фильтры закреплены под шапкой приложения: при прокрутке они остаются на месте. */}
      <div className="sticky-head">
      <PageHeader
        title="Календарь"
        toolbar={
          <>
            <div className="tool">
              <span className="caps">Период</span>
              <Stepper label="Период" value={title} onPrev={() => step(-1)} onNext={() => step(1)} onToday={() => setCursor(startOfDay(new Date()))} />
            </div>
            <div className="tool tool--calendar-view">
              <span className="caps">Вид</span>
              <Segmented label="Вид календаря" value={view} options={VIEWS} onChange={setView} />
            </div>
          </>
        }
        actions={manager && <div className="calendar-movement">
          <span className="caps">Перемещение карточек</span>
          <Button aria-label="Перемещение карточек" aria-pressed={movementEnabled} onClick={() => { setMovementEnabled((enabled) => !enabled); setMoveMessage(''); }}>{movementEnabled ? 'Разрешено' : 'Заблокировано'}</Button>
        </div>}
      />
      <div className="filters calendar-filters">
        <FilterCard label="Подразделение">
          <GroupFilter value={group} onChange={changeGroup} />
        </FilterCard>
        <FilterCard label="Исполнитель">
          <EmployeeFilter value={employee} onChange={setEmployee} people={people} />
        </FilterCard>
        <FilterCard label="Категории">
          <MultiSelect<CatKey>
            label="Категории мероприятий"
            allLabel="все категории"
            options={catOptions}
            value={allCats.filter((k) => cats.has(k))}
            onChange={(shown) => setHiddenCats(new Set(allCats.filter((k) => !shown.includes(k))))}
          />
        </FilterCard>
        <FilterCard label="Статус">
          <Select label="Статус задач" value={status} options={[
            { value: 'all', label: 'Все задачи' },
            { value: 'active', label: 'В работе' },
            { value: 'done', label: 'Исполнено' },
          ]} onChange={setStatus} />
        </FilterCard>
        <FilterCard label="Поиск">
          <SearchField value={query} onChange={setQuery} placeholder="Название, результат, документ…" label="Поиск мероприятий по содержанию" />
        </FilterCard>
        <FilterCard label="Планирование">
          <label><input type="checkbox" checked={hideUnplanned} onChange={(event) => setHideUnplanned(event.target.checked)} /> Скрыть задачи вне плана</label>
        </FilterCard>
      </div>
      </div>
      {manager && <p className="calendar-move-note" role="status" data-tip={interactionNote}>{interactionNote}</p>}
      {edgeDirection && <div className={`calendar-edge-hint calendar-edge-hint--${edgeDirection < 0 ? 'left' : 'right'}`} role="status">
        {edgeDirection < 0 ? '← ' : ''}{view === 'day' ? (edgeDirection < 0 ? 'Предыдущий день' : 'Следующий день') : view === 'month' ? (edgeDirection < 0 ? 'Предыдущий месяц' : 'Следующий месяц') : (edgeDirection < 0 ? 'Предыдущая неделя' : 'Следующая неделя')}{edgeDirection > 0 ? ' →' : ''}
      </div>}

      {query.trim() && (
        <section className="search-results" aria-label="Результаты поиска">
          <p className="caps" style={{ margin: '4px 0 6px' }} role="status">
            {found.length ? `Найдено: ${found.length}. Нажмите, чтобы перейти к дню и открыть задачу` : 'Ничего не найдено. Измените запрос или проверьте фильтры категорий, исполнителя и статуса.'}
          </p>
          {found.length > 0 && (
            <ul>
              {found.slice(0, 50).map((t) => (
                <li key={t.id}>
                  <button type="button" onClick={() => goTo(t)} style={catStyle(t)}>
                    <span className="num" style={{ color: 'var(--ink-3)', fontSize: 12 }}>{fmtDate(new Date(t.start))}</span>
                    <i aria-hidden data-tip={categoryLabel(t.category)} />
                    <span>
                      <StateMark task={t} now={now} />
                      {highlight(t.title, query)}
                      <span className="faint" style={{ fontSize: 12 }}> · {t.assigneeIds.map(shortName).join(', ')}</span>
                      {t.result && <span className="faint" style={{ display: 'block', fontSize: 12 }}>{highlight(t.result, query)}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {view === 'month' ? (
        <MonthView cursor={cursor} tasks={tasks} now={now} clashes={clashes} drag={drag} onCreate={(d) => { const s = new Date(d); s.setHours(10, 0, 0, 0); create(s); }} onOpen={(t) => openTask({ task: t })} />
      ) : (
        <div className="cal">
          <div className="cal-scroll" data-calendar-surface>
            <div ref={grid} className="cal-grid cal-grid--adaptive" style={{ gridTemplateColumns: `56px repeat(${days.length}, minmax(${view === 'day' ? 240 : 110}px, 1fr))` }}>
              <div className="cal-corner" />
              {days.map((d) => (
                <div data-tip={holidayFor(d, state.holidays)?.description} key={d.toISOString()} className={`cal-head${holidayFor(d, state.holidays) || [0, 6].includes(d.getDay()) ? ' holiday' : ''}${isSameDay(d, now) ? ' today' : ''}`}>
                  <span className="wd">{fmtWeekday(d)}</span>
                  <span className="d">{d.getDate()}</span>
                </div>
              ))}
              <div className="cal-hours" aria-hidden style={{ height: calendarOffset(heights, LAST_HOUR - FIRST_HOUR) }}>
                {HOURS.map((h) => (
                  <div key={h} className="cal-hour" style={{ position: 'absolute', top: calendarOffset(heights, h - FIRST_HOUR), width: '100%' }}>{h > FIRST_HOUR ? `${String(h).padStart(2, '0')}:00` : ''}</div>
                ))}
              </div>
              {days.map((d) => (
                <DayColumn key={d.toISOString()} day={d} tasks={tasks} now={now} clashes={clashes} drag={drag} heights={heights} onCreate={create} onOpen={(t) => openTask({ task: t })} />
              ))}
            </div>
          </div>
        </div>
      )}
      <div className="legend" style={{ marginTop: 12 }}>
        {CATEGORIES.map((c) => (
          <span key={c.key}><i className="cat" style={catColor(c.key)} />{c.short}</span>
        ))}
        <span><i className="cat" style={catColor('none')} />иное</span>
        <span><span className="state ok">✓</span>исполнено (зелёная полоса справа)</span>
        <span><span className="state bad">!</span>просрочено (красная полоса и рамка)</span>
        <span><i className="legend-bar" aria-hidden />отсутствует в день срока</span>
      </div>
    </div>
  );
};

type CalendarDrag = {
  draggingId: string | null;
  drop: CalendarDrop | null;
  onStart: (event: PointerEvent<HTMLButtonElement>, task: Task) => void;
  canMove: (task: Task) => boolean;
};

const DayColumn = ({ day, tasks, now, clashes, drag, heights, onCreate, onOpen }: {
  day: Date;
  tasks: Task[];
  now: Date;
  clashes: Clash[];
  drag: CalendarDrag;
  heights: number[];
  onCreate: (start: Date) => void;
  onOpen: (t: Task) => void;
}) => {
  const placed = useMemo(() => layoutDay(tasks, day), [tasks, day]);
  const today = isSameDay(day, now);
  const nowOffset = now.getHours() + now.getMinutes() / 60 - FIRST_HOUR;
  const previewTask = drag.drop && (drag.drop.mode !== 'move' || drag.drop.day === day.toISOString()) ? tasks.find((task) => task.id === drag.drop?.taskId) : null;
  const preview = previewTask && drag.drop ? layoutDay([{ ...previewTask, start: drag.drop.start.toISOString(), end: drag.drop.end.toISOString() }], day)[0] : null;
  return (
    <div className={`cal-day${today ? ' today' : ''}`} data-calendar-day={day.toISOString()} data-calendar-mode="time">
      {HOURS.flatMap((h) =>
        [0, 30].map((m) => {
          const s = new Date(day);
          s.setHours(h, m, 0, 0);
          return (
            <button
              key={`${h}:${m}`}
              type="button"
              className="cal-slot"
              data-calendar-minute={h * 60 + m}
              style={{ height: heights[(h - FIRST_HOUR) * 2 + m / 30] }}
              aria-label={`Создать задачу: ${fmtDayMonth(day)}, ${fmtTime(s)}`}
              onClick={() => onCreate(s)}
            />
          );
        }),
      )}
      {placed.map(({ task, top, height, lane, lanes }) => (
        <button
          key={task.id}
          type="button"
          className={`cal-event cat${task.local ? ' calendar-local-note' : ''}${stateClass(task, now)}${clashes.some((c) => c.task.id === task.id) ? ' absent' : ''}${drag.canMove(task) ? ' calendar-movable' : ''}${drag.draggingId === task.id ? ' calendar-moving' : ''}`}
          data-calendar-task={task.id}
          data-calendar-top={top}
          data-calendar-duration={height}
          draggable={false}
          onPointerDown={(event) => drag.onStart(event, task)}
          style={{
            ...catStyle(task),
            top: calendarOffset(heights, top),
            height: calendarOffset(heights, top + height) - calendarOffset(heights, top) - 2,
            left: `calc(${(lane / lanes) * 100}% + 3px)`,
            width: `calc(${100 / lanes}% - 6px)`,
            right: 'auto',
          }}
          onClick={() => onOpen(task)}
          data-tip={`${fmtTime(new Date(task.start))}–${fmtTime(new Date(task.end))} ${task.title}${task.category ? ` — ${categoryLabel(task.category)}` : ''} · ${whoOf(task)}${task.done ? '. Исполнено' : isOverdue(task, now) ? '. Просрочено' : ''}${clashes.some((c) => c.task.id === task.id) ? '. Исполнитель отсутствует в день срока' : ''}`}
        >
          {drag.canMove(task) && <>
            {isSameDay(new Date(task.start), day) && new Date(task.start).getHours() >= FIRST_HOUR && <span className="calendar-resize-handle calendar-resize-handle--start" data-calendar-resize="start" aria-hidden="true" data-tip="Изменить начало задачи" />}
            {isSameDay(new Date(task.end), day) && new Date(task.end).getHours() <= LAST_HOUR && <span className="calendar-resize-handle calendar-resize-handle--end" data-calendar-resize="end" aria-hidden="true" data-tip="Изменить окончание задачи" />}
          </>}
          <span className="cal-event-content" data-calendar-content>
            <span className="ti">
              <span className="t">
                {fmtTime(new Date(task.start))}–{fmtTime(new Date(task.end))}
              </span>
              <StateMark task={task} now={now} />
              {task.title}
            </span>
            <TaskTripLabel task={task} />
            <span className="who">{whoOf(task)}</span>
          </span>
        </button>
      ))}
      {preview && <div className="cal-drop-preview" aria-hidden style={{ top: calendarOffset(heights, preview.top), height: calendarOffset(heights, preview.top + preview.height) - calendarOffset(heights, preview.top) - 2 }}>
        <b>{fmtTime(new Date(preview.task.start))}–{fmtTime(new Date(preview.task.end))}</b><span>{preview.task.title}</span>
      </div>}
      {today && nowOffset >= 0 && nowOffset <= LAST_HOUR - FIRST_HOUR && (
        <div className="cal-now" style={{ top: calendarOffset(heights, nowOffset) }} aria-hidden />
      )}
    </div>
  );
};

const MonthView = ({ cursor, tasks, now, clashes, drag, onCreate, onOpen }: {
  cursor: Date;
  tasks: Task[];
  now: Date;
  clashes: Clash[];
  drag: CalendarDrag;
  onCreate: (d: Date) => void;
  onOpen: (t: Task) => void;
}) => {
  const { state } = useStore();
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const gridStart = startOfWeek(first);
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i));
  const byDay = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const t of tasks) {
      const key = startOfDay(new Date(t.start)).toDateString();
      map.set(key, [...(map.get(key) ?? []), t]);
    }
    for (const list of map.values()) list.sort((a, b) => a.start.localeCompare(b.start));
    return map;
  }, [tasks]);

  return (
    <div className="table-scroll cal cal--month" data-calendar-surface>
      <div className="month-grid">
        {cells.slice(0, 7).map((d) => (
          <div key={`wd-${d.getDay()}`} className="wd caps">{fmtWeekday(d)}</div>
        ))}
        {cells.map((d) => {
          const list = byDay.get(d.toDateString()) ?? [];
          const other = d.getMonth() !== cursor.getMonth();
          const resizeRange = drag.drop && drag.drop.mode !== 'move' && d < drag.drop.end && addDays(d, 1) > drag.drop.start;
          return (
            <div
              key={d.toISOString()}
              data-tip={holidayFor(d, state.holidays)?.description}
              className={`month-cell${holidayFor(d, state.holidays) || [0, 6].includes(d.getDay()) ? ' holiday' : ''}${other ? ' other' : ''}${isSameDay(d, now) ? ' today' : ''}${(drag.drop?.mode === 'move' && drag.drop.day === d.toISOString()) || resizeRange ? ' calendar-drop-day' : ''}`}
              data-calendar-day={d.toISOString()}
              data-calendar-mode="month"
              onClick={() => onCreate(d)}
              role="button"
              tabIndex={0}
              aria-label={`${fmtDayMonth(d)}${holidayFor(d, state.holidays) ? ` — ${holidayFor(d, state.holidays)!.description}` : ''}: задач ${list.length}. Создать задачу`}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onCreate(d);
                }
              }}
            >
              <span className="d">{d.getDate()}</span>
              <div className="month-tasks">
                {list.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`chip cat${t.local ? ' calendar-local-note' : ''}${stateClass(t, now)}${clashes.some((c) => c.task.id === t.id) ? ' absent' : ''}${drag.canMove(t) ? ' calendar-movable' : ''}${drag.draggingId === t.id ? ' calendar-moving' : ''}`}
                    data-calendar-task={t.id}
                    draggable={false}
                    onPointerDown={(event) => drag.onStart(event, t)}
                    style={catStyle(t)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(t);
                    }}
                    data-tip={`${fmtDateTime(new Date(t.start))} – ${fmtDateTime(new Date(t.end))} · ${t.title}${t.category ? ` — ${categoryLabel(t.category)}` : ''} · ${whoOf(t)}${t.done ? '. Исполнено' : isOverdue(t, now) ? '. Просрочено' : ''}${clashes.some((c) => c.task.id === t.id) ? '. Исполнитель отсутствует в день срока' : ''}`}
                  >
                    <span className="num" style={{ fontSize: 10.5, color: 'var(--ink-3)', marginRight: 4 }}>{fmtTime(new Date(t.start))}</span>
                    <StateMark task={t} now={now} />
                    {t.title}
                    {drag.canMove(t) && <>
                      <span className="calendar-resize-handle calendar-resize-handle--start" data-calendar-resize="start" aria-hidden="true" data-tip="Изменить дату начала задачи" />
                      <span className="calendar-resize-handle calendar-resize-handle--end" data-calendar-resize="end" aria-hidden="true" data-tip="Изменить дату окончания задачи" />
                    </>}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
