// Formatting shared by the widgets. The locale comes from the host when it
// sends one, so numbers read the way the user expects.

/** A money amount with two decimals, no currency symbol (the tools return plain numbers). */
export function formatMoney(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

export function formatCount(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** The note under a chart that was cut to its first groups: "1 group", "12 groups". */
export function firstGroupsNote(count: number, locale?: string): string {
  return `Showing the first ${formatCount(count, locale)} ${count === 1 ? "group" : "groups"}. Ask for a higher limit or fewer dates to see more.`;
}

/** YYYY-MM-DD from the server, shown as a short local date. Read as UTC so the day never shifts. */
export function formatDate(isoDate: string, locale?: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(date);
}
