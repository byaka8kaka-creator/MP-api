const { integer } = require('./json.cjs');

const DAY = 86_400_000;
const isoDateTime = /^(?<date>\d{4}-\d{2}-\d{2})(?:[Tt ](?<time>(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d{1,9})?)?)(?<zone>[Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

function dateMs(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}

function localDate(day) {
  return [String(day.getFullYear()).padStart(4, '0'), String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0')].join('-');
}

function shiftDate(date, days) {
  const shifted = new Date(dateMs(date) + days * DAY);
  const year = shifted.getUTCFullYear();
  return year >= 1 && year <= 9999 ? shifted.toISOString().slice(0, 10) : undefined;
}

function runCalendar(timestamp) {
  return { date: localDate(new Date(timestamp)), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function calendarFormatter(timeZone) {
  return new Intl.DateTimeFormat('en', { timeZone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', era: 'short' });
}

function dateInZone(timestamp, formatter) {
  if (!Number.isFinite(timestamp)) return undefined;
  const { year, month, day, era } = Object.fromEntries(formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return era === 'AD' && year.length <= 4 ? `${year.padStart(4, '0')}-${month}-${day}` : undefined;
}

function calendarDate(value, formatter) {
  const raw = typeof value === 'string' ? value.trim() : integer(value)?.toString();
  if (!raw) return undefined;
  if (/^-?\d{10}$/.test(raw)) return dateInZone(Number(raw) * 1000, formatter);
  if (/^-?\d{13}$/.test(raw)) return dateInZone(Number(raw), formatter);

  const normalized = raw.replace(/^(\d{1,2})([.-])(\d{1,2})\2(\d{4})(?=$|[Tt ])/, (_, day, _separator, month, year) =>
    `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`)
    .replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?=$|[Tt ])/, (_, year, month, day) =>
      `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
  const parts = normalized.match(isoDateTime)?.groups;
  if (!parts || !Number.isFinite(dateMs(parts.date)) || parts.date.startsWith('0000-')) return undefined;
  if (!parts.zone) return parts.date;
  return dateInZone(Date.parse(`${parts.date}T${parts.time.replace(',', '.')}${parts.zone.toUpperCase()}`), formatter);
}

module.exports = { calendarDate, calendarFormatter, dateMs, localDate, runCalendar, shiftDate };
