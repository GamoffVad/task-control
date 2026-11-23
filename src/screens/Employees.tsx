import { useMemo, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { AbsencePanel } from '../components/AbsencePanel';
import { Pagination, usePagination } from '../components/Pagination';
import { useTaskEditor } from '../components/taskEditor';
import { PeriodPicker } from '../components/ui';
import { FilterCard } from '../kit';
import { department, employeesByUnitAndPosition, employeeById, fullName, initials, shortName } from '../lib/data';
import { fmtDate, fmtNum, PERIOD_LABELS, plural } from '../lib/dates';
import { employeeScoreContext, entriesInPeriod, isOverdue } from '../lib/logic';
import { isManager } from '../lib/permissions';
import { absenceInPeriod } from '../lib/absences';
import { AbsentTag } from '../components/AbsentTag';
import { useStore } from '../lib/store';
import { useScope } from '../lib/useScope';
import { inScope } from '../lib/visibility';
import type { Period } from '../lib/types';

export const Employees = () => {
  const { id } = useParams();
  const { state, onlineEmployeeIds } = useStore();
  const scope = useScope();
  const selected = id ? Number(id) : null;

  const counts = useMemo(() => {
    const m = new Map<number, { open: number; overdue: number }>();
    for (const t of state.tasks) {
      if (t.local || t.done) continue;
      for (const a of t.assigneeIds) {
        const c = m.get(a) ?? { open: 0, overdue: 0 };
        c.open += 1;
        if (isOverdue(t)) c.overdue += 1;
        m.set(a, c);
      }
    }
    return m;
  }, [state.tasks]);

  const me = state.user?.employeeId ?? 1;
  const ownVisible = state.users.some((account) => account.employeeId === me);
  const firstVisible = state.users.find((account) => inScope(scope, account.employeeId));
  const fallback = ownVisible ? `/employees/${me}` : firstVisible ? `/employees/${firstVisible.employeeId}` : '/calendar';
  if (selected === null) return <Navigate to={fallback} replace />;
  if (!state.users.some((account) => account.employeeId === selected)) return <div className="not-found"><h1>Сотрудник не найден</h1><p className="subtitle">Выберите сотрудника в списке.</p></div>;
  // Исполнитель видит только свою карточку.
  if (!isManager(state.user)) {
    if (selected !== me) return <Navigate to={fallback} replace />;
    return <EmployeeCard key={me} id={me} />;
  }
  // Начальник отделения видит карточки своего подразделения, начальник отдела — всех.
  if (!inScope(scope, selected)) return <Navigate to={fallback} replace />;

  return (
    <div className="split split--300 employees-layout">
      <aside className="panel employee-directory" aria-label="Структура подразделения">
        <span className="caps">{department.name}</span>
        <div className="tree-group">
          {employeesByUnitAndPosition(state.units, state.dictionaries).filter((e) => inScope(scope, e.id)).map((e) => {
            const eid = e.id;
            const c = counts.get(eid);
            const group = department.groups.find((g) => g.employeeIds.includes(eid));
            return (
              <Link key={eid} to={`/employees/${eid}`} className={`tree-row${eid === selected ? ' active' : ''}`} aria-current={eid === selected ? 'page' : undefined}>
                <span className={`avatar${onlineEmployeeIds?.includes(eid) ? ' avatar--online' : ''}`} title={onlineEmployeeIds?.includes(eid) ? 'В сети' : undefined}>{initials(eid)}</span>
                <span className="grow">
                  {shortName(eid)}
                  {(() => { const a = absenceInPeriod(state.absences, eid, new Date(), new Date()); return a && <AbsentTag absence={a} from={new Date()} dot focusable={false} />; })()}
                  <span className="sub">{e.position}{group && group.id !== 'unit-none' ? ` · ${group.name}` : ''}</span>
                </span>
                {c?.overdue ? <span className="meta danger" data-tip="Просрочено">{c.overdue}!</span> : <span className="meta" data-tip="В работе">{c?.open ?? 0}</span>}
              </Link>
            );
          })}
        </div>
        {scope === null && state.users.some((account) => !employeeById.has(account.employeeId)) && <div className="tree-group">
          <span className="caps" style={{ color: 'var(--ink-4)' }}>Active Directory</span>
          {state.users.filter((account) => !employeeById.has(account.employeeId)).map((account) => {
            const parts = account.fullName.split(/\s+/);
            const compact = `${parts[0] ?? ''} ${parts.slice(1, 3).map((part) => `${part[0]}.`).join('')}`;
            const avatar = `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`;
            return <Link key={account.employeeId} to={`/employees/${account.employeeId}`} className={`tree-row${account.employeeId === selected ? ' active' : ''}`} aria-current={account.employeeId === selected ? 'page' : undefined}>
              <span className="avatar">{avatar}</span><span className="grow">{compact}<span className="sub">{account.position || 'Сотрудник'}</span></span>
            </Link>;
          })}
        </div>}
      </aside>
      {employeeById.has(selected) || state.users.some((account) => account.employeeId === selected) ? (
        <EmployeeCard key={selected} id={selected} />
      ) : (
        <div className="not-found">
          <h1>Сотрудник не найден</h1>
          <p className="subtitle">Выберите сотрудника в списке слева.</p>
        </div>
      )}
    </div>
  );
};

const EmployeeCard = ({ id }: { id: number }) => {
  const { state, onlineEmployeeIds } = useStore();
  const { openTask } = useTaskEditor();
  const [period, setPeriod] = useState<Period>('all');
  const [tab, setTab] = useState<'tasks' | 'events'>('tasks');
  const e = employeeById.get(id);
  const managed = state.users.find((account) => account.employeeId === id);
  const group = department.groups.find((g) => g.employeeIds.includes(id));
  const now = new Date();

  const open = useMemo(
    () => state.tasks.filter((t) => !t.local && !t.done && t.assigneeIds.includes(id)).sort((a, b) => a.end.localeCompare(b.end)),
    [state.tasks, id],
  );
  const periodEntries = useMemo(() => entriesInPeriod(state.reports, period), [state.reports, period]);
  const done = useMemo(() => periodEntries.filter((entry) => entry.assigneeId === id).sort((a, b) => b.doneAt.localeCompare(a.doneAt)), [periodEntries, id]);
  const plannedPages = usePagination(open);
  const donePages = usePagination(done);
  // Заметки остаются личными: показываем их только владельцу и не включаем в показатели.
  const notes = useMemo(() => id === state.user?.employeeId
    ? state.tasks.filter((task) => task.local && task.assigneeIds.length === 1 && task.assigneeIds[0] === id).sort((a, b) => Number(a.done) - Number(b.done) || a.end.localeCompare(b.end))
    : [], [state.tasks, state.user?.employeeId, id]);
  const notePages = usePagination(notes);
  const departmentSize = useMemo(() => new Set([...department.groups.flatMap((item) => item.employeeIds), ...state.users.map((account) => account.employeeId)]).size, [state.users]);
  const scoringCtx = useMemo(() => ({ scoring: state.scoring, users: state.users, units: state.units }), [state.scoring, state.users, state.units]);
  const scoreContext = useMemo(() => employeeScoreContext(periodEntries, id, departmentSize, scoringCtx), [periodEntries, id, departmentSize, scoringCtx]);
  const total = scoreContext.employeeTotal;
  const relativeExplanation = scoreContext.relativeToAverage === null
    ? 'нет баллов за период'
    : scoreContext.relativeToAverage === 100
      ? 'на уровне среднего'
      : `на ${fmtNum(Math.abs(scoreContext.relativeToAverage - 100))}% ${scoreContext.relativeToAverage > 100 ? 'выше' : 'ниже'} среднего`;
  const overdue = open.filter((t) => isOverdue(t, now)).length;
  if (!e && !managed) return null;

  return (
    <div className="employee-card">
      <div className="page-header">
        <div className="page-title page-title--employee">
          <p className="caps" style={{ margin: '0 0 6px' }}>{group?.name ?? 'Active Directory'}</p>
          <h1>{managed?.fullName ?? fullName(id)}</h1>
          <p className="subtitle">{managed?.position || e?.position || 'Сотрудник'}{managed?.rank && ` · ${managed.rank}`}{state.user?.employeeId === id && ' · это Вы'}</p>
          {(() => {
            // Сотрудник сегодня отсутствует — метка после ФИО и должности.
            const a = absenceInPeriod(state.absences, id, new Date(), new Date());
            return a ? <AbsentTag absence={a} from={new Date()} /> : onlineEmployeeIds?.includes(id) ? <span className="absent-tag employee-online">В сети</span> : null;
          })()}
        </div>
      </div>
      <div className="seg employee-tabs" role="tablist" aria-label="Раздел карточки сотрудника" onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'tasks' : event.key === 'End' ? 'events' : tab === 'tasks' ? 'events' : 'tasks';
        setTab(next);
        document.getElementById(`employee-${id}-tab-${next}`)?.focus();
      }}>
        {([['tasks', 'Задачи'], ['events', 'События']] as const).map(([key, label]) => <button key={key} type="button" role="tab" id={`employee-${id}-tab-${key}`} data-label={label} aria-controls={`employee-${id}-panel-${key}`} aria-selected={tab === key} tabIndex={tab === key ? 0 : -1} onClick={() => setTab(key)}><span className="seg-label">{label}</span></button>)}
      </div>
      {tab === 'events' && <div role="tabpanel" id={`employee-${id}-panel-events`} aria-labelledby={`employee-${id}-tab-events`}><AbsencePanel id={id} /></div>}
      {tab === 'tasks' && <div role="tabpanel" id={`employee-${id}-panel-tasks`} aria-labelledby={`employee-${id}-tab-tasks`}>
      <div className="filters">
        <FilterCard label="Период для баллов" wide>
          <PeriodPicker value={period} onChange={(value) => { setPeriod(value); donePages.setPage(1); }} />
        </FilterCard>
      </div>
      <section className="card">
        <div className="stats">
          <div className="stat">
            <span className="caps">В работе</span>
            <div className="value">{open.length}</div>
            <div className="expl">неисполненных задач</div>
          </div>
          <div className="stat">
            <span className="caps">Просрочено</span>
            <div className={`value${overdue ? ' danger' : ''}`}>{overdue}</div>
            <div className="expl">{overdue ? 'требуют внимания' : 'сроки соблюдаются'}</div>
          </div>
          <div className="stat">
            <span className="caps">Исполнено</span>
            <div className="value">{done.length}</div>
            <div className="expl">{PERIOD_LABELS[period].toLowerCase()}</div>
          </div>
          <div className="stat">
            <span className="caps">Баллы</span>
            <div className="value ok">{fmtNum(total)}</div>
            <div className="expl">{plural(total, 'балл', 'балла', 'баллов')} за период</div>
          </div>
          <div className="stat" data-tip={scoreContext.excluded ? 'Сотрудник вне общей оценки: его баллы не входят в итог и среднее по отделу' : `Среднее по отделу: ${fmtNum(scoreContext.departmentAverage)} балла`}>
            <span className="caps">К среднему по отделу</span>
            <div className="value ratio">{scoreContext.relativeToAverage === null ? '—' : `${fmtNum(scoreContext.relativeToAverage)}%`}</div>
            {/* Исключённый сотрудник сравнивается со средним по отделу, но сам в него не входит. */}
            <div className="expl">{scoreContext.excluded ? 'вне общей оценки' : relativeExplanation}</div>
          </div>
          <div className="stat" data-tip={`Общая сумма баллов отдела: ${fmtNum(scoreContext.departmentTotal)}`}>
            <span className="caps">Вклад в баллы отдела</span>
            <div className="value ratio">{scoreContext.contribution === null ? '—' : `${fmtNum(scoreContext.contribution)}%`}</div>
            <div className="expl">от суммы за период</div>
          </div>
        </div>
      </section>

      <div className="split split--half">
        <section className="card">
          <div className="card-head">
            <h2>Запланированные задачи</h2>
            <span className="caps">по сроку</span>
          </div>
          {open.length === 0 && <p className="empty">Неисполненных задач нет.</p>}
          <ul className="list">
            {plannedPages.items.map((t) => {
              const late = isOverdue(t, now);
              const row = t.rowId ? state.planRows.find((item) => item.id === t.rowId) : null;
              return (
                <li key={t.id} className={late ? 'overdue' : ''}>
                  <button type="button" className="t" onClick={() => openTask({ task: t })}>{t.title}</button>
                  <div className="m">
                    <span className={`num${late ? ' danger' : ''}`}>{late ? 'просрочено · ' : 'до '}{fmtDate(new Date(t.end))}</span>
                    <span>{row ? `${row.id} ${row.title}` : 'вне плана'}</span>
                  </div>
                </li>
              );
            })}
          </ul>
          <Pagination label="Страницы запланированных задач" page={plannedPages.page} pages={plannedPages.pages} onChange={plannedPages.setPage} />
        </section>
        <section className="card">
          <div className="card-head">
            <h2>Исполненные задачи</h2>
            <span className="caps">из отчётов · баллы</span>
          </div>
          {done.length === 0 && <p className="empty">За выбранный период нет исполненных задач в отчётах.</p>}
          <ul className="list">
            {donePages.items.map((x) => (
              <li key={`${x.taskId}-${x.doneAt}`} className="done">
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span className="t">{x.title}</span>
                  <span className="pts">+{fmtNum(x.score)}</span>
                </div>
                {x.result && <div className="res">{x.result}</div>}
                <div className="m">
                  <span className="num">{fmtDate(new Date(x.doneAt))}</span>
                  <span>{x.rowId} {x.rowTitle}</span>
                </div>
              </li>
            ))}
          </ul>
          <Pagination label="Страницы исполненных задач" page={donePages.page} pages={donePages.pages} onChange={donePages.setPage} />
        </section>
      </div>
      {id === state.user?.employeeId && <section className="card" aria-label="Личные заметки">
        <div className="card-head"><h2>Личные заметки</h2><span className="caps">видны только вам</span></div>
        {notes.length === 0 && <p className="empty">Личных заметок пока нет.</p>}
        <ul className="list">{notePages.items.map((note) => <li key={note.id} className={note.done ? 'done' : ''}>
          <button type="button" className="t" onClick={() => openTask({ task: note })}>{note.title}</button>
          <div className="m"><span className="num">{fmtDate(new Date(note.end))}</span><span>{note.done ? 'исполнена' : 'в работе'}</span></div>
        </li>)}</ul>
        <Pagination label="Страницы личных заметок" page={notePages.page} pages={notePages.pages} onChange={notePages.setPage} />
      </section>}
      </div>}
    </div>
  );
};
