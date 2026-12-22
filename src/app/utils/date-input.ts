/** The local day of a date, as an `<input type="date">` holds it. */
export function toDateInput(date: Date): string {
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** The last moment of the day in a date input, in local time, or null when it is empty. */
export function endOfDateInput(value: string): number | null {
  const [year, month, day] = (value ?? '').split('-').map(part => parseInt(part, 10));
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day, 23, 59, 59, 999).getTime();
}
