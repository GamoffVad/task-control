// Непрочитанные сообщения «Переписки»: чужие сообщения позже отметки «прочитано» сотрудника.

import type { ChatRead, Message, MessageView } from './types';

/** Момент, до которого сотрудник прочитал переписку; null — ещё не открывал. */
export const chatReadAt = (reads: ChatRead[], employeeId: number | undefined): string | null =>
  reads.find((r) => r.employeeId === employeeId)?.readAt ?? null;

export const unreadMessages = (messages: Message[], reads: ChatRead[], employeeId: number | undefined): Message[] => {
  if (employeeId === undefined) return [];
  const since = chatReadAt(reads, employeeId);
  return messages.filter((m) => m.authorId !== employeeId && (since === null || m.sentAt > since));
};

/** Локальный режим использует те же отметки, что и сервер. */
export const messageViewers = (message: Message, views: MessageView[]): number[] =>
  views.filter((v) => v.messageId === message.id && v.employeeId !== message.authorId).map((v) => v.employeeId);

/** Для счётчика: больше 99 — «99+». */
export const countLabel = (n: number) => (n > 99 ? '99+' : String(n));
