import { Fragment, useEffect, useRef, useState } from 'react';
import { Button, DateField, Dialog, IconButton, PageHeader, SearchField, TextArea, TextButton } from '../kit';
import { Icon } from '../components/Icons';
import { hasPermission } from '../lib/access';
import { initials, shortName } from '../lib/data';
import { fmtDayMonth, fmtTime, isSameDay, addDays, startOfDay, toDateKey } from '../lib/dates';
import { useStore } from '../lib/store';
import { chatReadAt, messageViewers, unreadMessages } from '../lib/chat';
import type { Message } from '../lib/types';

const MAX = 1000;
/** На странице переписки сообщения перечитываются чаще, чем в остальном приложении. */
const CHAT_REFRESH_MS = 15_000;
/** Период по умолчанию — последние две недели, включая сегодня. */
const PERIOD_DAYS = 14;
const defaultFrom = () => toDateKey(addDays(startOfDay(new Date()), -(PERIOD_DAYS - 1)));

const dayLabel = (d: Date, now: Date) => {
  if (isSameDay(d, now)) return 'Сегодня';
  if (isSameDay(d, addDays(now, -1))) return 'Вчера';
  return fmtDayMonth(d);
};

export const Chat = () => {
  const { state, dispatch, sync, reload } = useStore();
  const [text, setText] = useState('');
  // Период: «с» по умолчанию — две недели назад; пустое «по» — по сегодня, и новые сообщения сразу видны.
  const [from, setFrom] = useState(defaultFrom);
  const [to, setTo] = useState('');
  const [deleting, setDeleting] = useState<Message | null>(null);
  // Поиск по содержанию переписки — по тексту сообщения и имени автора, без учёта регистра.
  const [query, setQuery] = useState('');
  const needle = query.trim().toLocaleLowerCase('ru');
  const matches = (m: Message) => !needle || m.text.toLocaleLowerCase('ru').includes(needle) || shortName(m.authorId).toLocaleLowerCase('ru').includes(needle);
  const canModerate = hasPermission(state.user, 'chat.moderate');
  const inPeriod = (m: Message) => {
    const day = toDateKey(new Date(m.sentAt));
    return (!from || day >= from) && (!to || day <= to);
  };
  const shown = state.messages.filter((m) => inPeriod(m) && matches(m));
  const earlier = from ? state.messages.filter((m) => toDateKey(new Date(m.sentAt)) < from).length : 0;
  const isDefaultPeriod = from === defaultFrom() && !to;
  const feed = useRef<HTMLDivElement>(null);
  const newSep = useRef<HTMLDivElement>(null);
  const me = state.user?.employeeId;
  const now = new Date();
  // Отметка «прочитано» на момент открытия: по ней ставится разделитель «Новые сообщения».
  // undefined — данные ещё загружаются, отметку снимать рано.
  const [since, setSince] = useState<string | null | undefined>(undefined);
  const ready = since !== undefined;
  if (!ready && !sync.loading) setSince(chatReadAt(state.chatReads, me));
  const isNew = (m: (typeof state.messages)[number]) => ready && m.authorId !== me && (since === null || m.sentAt > since);
  const firstNew = ready ? shown.find(isNew)?.id : undefined;
  const newCount = ready ? shown.filter(isNew).length : 0;

  // Всё, что пришло, пока страница открыта и видна, сразу считается прочитанным.
  const unread = unreadMessages(state.messages, state.chatReads, me).length;
  useEffect(() => {
    if (!ready || unread === 0) return;
    const mark = () => {
      if (document.visibilityState !== 'hidden') dispatch({ type: 'markChatRead' });
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [ready, unread, dispatch]);

  useEffect(() => {
    const tick = window.setInterval(reload, CHAT_REFRESH_MS);
    return () => window.clearInterval(tick);
  }, [reload]);

  // Учитываем только чужие сообщения, действительно попавшие в видимую часть ленты.
  useEffect(() => {
    const root = feed.current;
    if (!ready || !root || me === undefined || typeof IntersectionObserver === 'undefined') return;
    const seen = new Set((state.messageViews ?? []).filter((v) => v.employeeId === me).map((v) => v.messageId));
    const elements = [...root.querySelectorAll<HTMLElement>('[data-view-message]')].filter((el) => !seen.has(el.dataset.viewMessage!));
    if (!elements.length) return;
    const pending = new Set<string>();
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      if (document.visibilityState === 'hidden') { pending.clear(); return; }
      const ids = [...pending].slice(0, 100);
      pending.clear();
      if (ids.length) dispatch({ type: 'markMessagesViewed', ids });
    };
    const observer = new IntersectionObserver((entries) => {
      if (document.visibilityState === 'hidden') return;
      for (const entry of entries) {
        const height = Math.min(entry.boundingClientRect.height, entry.rootBounds?.height ?? 0);
        if (entry.isIntersecting && height > 0 && entry.intersectionRect.height >= height * 0.5) pending.add((entry.target as HTMLElement).dataset.viewMessage!);
      }
      if (pending.size && timer === undefined) timer = window.setTimeout(flush, 400);
    }, { root, threshold: [0, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1] });
    const observe = () => { observer.disconnect(); if (document.visibilityState !== 'hidden') elements.forEach((el) => observer.observe(el)); };
    observe();
    document.addEventListener('visibilitychange', observe);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', observe); if (timer !== undefined) window.clearTimeout(timer); };
  }, [ready, me, state.messages, state.messageViews, from, to, needle, dispatch]);

  // При открытии — к первому новому сообщению, дальше — к последнему.
  const opened = useRef(false);
  useEffect(() => {
    const el = feed.current;
    if (!el || !ready) return;
    // Прокручивается только лента, а не вся страница (лента — ближайший позиционированный предок).
    if (!opened.current && newSep.current) el.scrollTop = Math.max(0, newSep.current.offsetTop - 12);
    else el.scrollTop = el.scrollHeight;
    opened.current = true;
  }, [ready, shown.length]);

  const send = () => {
    if (!text.trim()) return;
    dispatch({ type: 'sendMessage', text });
    setText('');
  };

  return (
    <div className="chat-page">
      <PageHeader
        title="Переписка"
        toolbar={
          <>
          <div className="tool chat-period">
            <span className="caps">Период</span>
            <span className="chat-period-fields">
              <span className="faint">с</span>
              <DateField value={from} onChange={setFrom} placeholder="начала" invalid={!!from && !!to && from > to} />
              <span className="faint">по</span>
              <DateField value={to} onChange={setTo} placeholder="сегодня" invalid={!!from && !!to && from > to} />
            </span>
            {!isDefaultPeriod && (
              <TextButton
                onClick={() => {
                  setFrom(defaultFrom());
                  setTo('');
                }}
              >
                2 недели
              </TextButton>
            )}
          </div>
          <div className="tool chat-search">
            <span className="caps">Поиск</span>
            <SearchField value={query} onChange={setQuery} placeholder="Текст сообщения, автор…" label="Поиск по содержанию переписки" />
          </div>
          </>
        }
      />
      <div className="chat">
        <div className="chat-feed" ref={feed} role="log" aria-live="polite" aria-label="Сообщения">
          {earlier > 0 && (
            <p className="chat-earlier muted">
              Более ранних сообщений: {earlier}.{' '}
              <TextButton onClick={() => setFrom('')}>Показать все</TextButton>
            </p>
          )}
          {state.messages.length === 0 && <p className="empty">Сообщений пока нет. Напишите первое.</p>}
          {state.messages.length > 0 && shown.length === 0 && <p className="empty">{needle ? 'Ничего не найдено за выбранный период.' : 'За выбранный период сообщений нет.'}</p>}
          {shown.map((m, i) => {
            const d = new Date(m.sentAt);
            const prev = shown[i - 1];
            const newDay = !prev || !isSameDay(new Date(prev.sentAt), d);
            const mine = m.authorId === me;
            const viewerIds = mine ? (state.chatViewers?.[m.id] ?? (sync.mode === 'local' ? messageViewers(m, state.messageViews ?? []) : [])) : [];
            const viewers = viewerIds.map((id) => state.users.find((u) => u.employeeId === id)?.fullName || shortName(id));
            return (
              <Fragment key={m.id}>
                {newDay && (
                  <div className="day-sep">
                    <span>{dayLabel(d, now)}</span>
                  </div>
                )}
                {m.id === firstNew && (
                  <div className="day-sep new-sep" ref={newSep} role="separator" aria-label="Новые сообщения">
                    <span>Новые сообщения · {newCount}</span>
                  </div>
                )}
                <div className={`msg${mine ? ' mine' : ''}${isNew(m) ? ' unread' : ''}`} data-view-message={mine ? undefined : m.id}>
                  <span className="avatar">{initials(m.authorId)}</span>
                  <div style={{ minWidth: 0 }}>
                    <div className="who">
                      {shortName(m.authorId)}
                      {mine && <span className="faint" style={{ fontWeight: 400 }}> (Вы)</span>}
                      <span className="when">{fmtTime(d)}</span>
                      {mine && <div className="msg-readers">
                        <button type="button" aria-label={`Просмотрели сообщение: ${viewers.length}`} aria-describedby={`viewers-${m.id}`}><Icon.Check size={13} /> {viewers.length}</button>
                        <div className="msg-readers-popover" role="tooltip" id={`viewers-${m.id}`}>
                          <strong>Просмотрели</strong>
                          {viewers.length ? <ul>{viewers.map((name, index) => <li key={viewerIds[index]}>{name}</li>)}</ul> : <span>Просмотров пока не зафиксировано</span>}
                        </div>
                      </div>}
                      {canModerate && (
                        <IconButton label="Удалить сообщение" className="msg-delete" onClick={() => setDeleting(m)}>
                          <Icon.Trash size={13} />
                        </IconButton>
                      )}
                    </div>
                    <div className="text">{m.text}</div>
                  </div>
                </div>
              </Fragment>
            );
          })}
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <label className="sr-only" htmlFor="chat-input">Сообщение</label>
          <TextArea
            id="chat-input"
            rows={1}
            maxLength={MAX}
            value={text}
            placeholder="Сообщение. Enter — отправить, Shift+Enter — новая строка"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button type="submit" className="btn btn--primary" disabled={!text.trim()}>
            <Icon.Send size={15} /> Отправить
          </button>
        </form>
        {text.length > MAX * 0.9 && <p className="status muted">{text.length} / {MAX}</p>}
      </div>
      {deleting && (
        <Dialog title="Удалить сообщение?" context="Сообщение исчезнет у всех сотрудников" onClose={() => setDeleting(null)}>
          <div className="delete-user-dialog">
            <div className="delete-user-warning">
              <Icon.Trash size={18} />
              <div>
                <strong>
                  {shortName(deleting.authorId)}, {fmtDayMonth(new Date(deleting.sentAt))} {fmtTime(new Date(deleting.sentAt))}
                </strong>
                <p className="chat-delete-text">{deleting.text}</p>
              </div>
            </div>
            <div className="form-actions">
              <Button
                variant="danger"
                icon={<Icon.Trash size={15} />}
                onClick={() => {
                  dispatch({ type: 'deleteMessage', id: deleting.id });
                  setDeleting(null);
                }}
              >
                Удалить
              </Button>
              <Button onClick={() => setDeleting(null)}>Отмена</Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
};
