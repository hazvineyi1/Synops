/** MRB displays dates in an unambiguous international English format.
 * Programme calendar dates are UTC, whereas activity timestamps show the viewer's local date.
 * Do not interpret a YYYY-MM-DD value as a local date (it is a calendar date).
 */
export function formatMrbDate(value: string | Date, utc = false): string {
  const calendarDate = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.valueOf())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric',
    ...(utc || calendarDate ? { timeZone: 'UTC' } : {}),
  }).format(date);
}

/** Keep the original browser-local formatting on non-MRB deployments. */
export function formatPracticeDate(value: string | Date, mrb: boolean): string {
  return mrb ? formatMrbDate(value) : new Date(value).toLocaleDateString();
}
