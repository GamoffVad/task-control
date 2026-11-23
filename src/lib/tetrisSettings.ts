/** Личные настройки административного режима Тетриса хранятся отдельно для каждого пользователя браузера. */
const key = (employeeId: number) => `task-control:tetris-extra-columns:${employeeId}`;
export const tetrisExtraColumns = (employeeId: number | undefined): boolean => {
  if (employeeId === undefined) return false;
  try { return localStorage.getItem(key(employeeId)) === '1'; } catch { return false; }
};
export const setTetrisExtraColumns = (employeeId: number, enabled: boolean): void => {
  try { localStorage.setItem(key(employeeId), enabled ? '1' : '0'); } catch { /* Без доступа к хранилищу настройка действует до закрытия страницы. */ }
};
