// Choosing service days. The newest UTC file can't hold a complete local service
// day, because evening service spills into the next UTC date.
import {dateNumber, isoDate, parseIso} from './format.ts';

export function addDays(iso: string, days: number) {
  const date = parseIso(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export const weekdayOf = (iso: string) => parseIso(iso).getUTCDay();

export type DayType = 'weekday' | 'saturday' | 'sunday';
export const dayTypeOf = (iso: string): DayType => {
  const day = weekdayOf(iso);
  return day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday';
};

/** Most recent `count` days of a type on or before the last complete service day. */
export function lastDays(dateMin: string, dateMax: string, type: DayType, count: number) {
  const dates: number[] = [];
  let cursor = addDays(dateMax, -1);
  while (cursor >= dateMin && dates.length < count) {
    if (dayTypeOf(cursor) === type) dates.push(dateNumber(cursor));
    cursor = addDays(cursor, -1);
  }
  return dates.reverse();
}

export function rangeDates(from: string, to: string, weekdays?: Set<number>, limit = Infinity) {
  const dates: number[] = [];
  for (let cursor = from; cursor <= to && dates.length < limit; cursor = addDays(cursor, 1)) {
    if (!weekdays || weekdays.has(weekdayOf(cursor))) dates.push(dateNumber(cursor));
  }
  return dates;
}

/** Serializes dates for the URL, as a range when they form one. */
export function encodeDates(dates: number[]) {
  if (!dates.length) return {};
  const sorted = [...dates].sort((a, b) => a - b);
  const from = isoDate(sorted[0]);
  const to = isoDate(sorted[sorted.length - 1]);
  const everyDay = rangeDates(from, to);
  if (everyDay.length === sorted.length) return {from, to};
  const weekdaysOnly = rangeDates(from, to, new Set([1, 2, 3, 4, 5]));
  if (weekdaysOnly.length === sorted.length && weekdaysOnly.every((d, i) => d === sorted[i])) return {from, to, days: 'wk'};
  return {dates: sorted.map(d => String(d)).join(',')};
}

const MAX_SHARED_DAYS = 62;
const validDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;

export function decodeDates(params: URLSearchParams, coverage?: {date_min: string; date_max: string}) {
  const list = params.get('dates');
  const covered = (date: string) => !coverage || (date >= coverage.date_min && date <= coverage.date_max);
  if (list) {
    const dates = new Set<number>();
    for (const item of list.split(',')) {
      if (!/^\d{8}$/.test(item)) continue;
      const date = `${item.slice(0, 4)}-${item.slice(4, 6)}-${item.slice(6)}`;
      if (!validDate(date) || !covered(date) || Number(item) <= 20000101 || Number(item) >= 21000101) continue;
      dates.add(Number(item));
      if (dates.size === MAX_SHARED_DAYS) break;
    }
    return [...dates];
  }
  const from = params.get('from');
  const to = params.get('to');
  if (!from || !to || !validDate(from) || !validDate(to) || from > to) return [];
  const start = coverage && from < coverage.date_min ? coverage.date_min : from;
  const end = coverage && to > coverage.date_max ? coverage.date_max : to;
  const weekdays = params.get('days') === 'wk' ? new Set([1, 2, 3, 4, 5]) : undefined;
  return rangeDates(start, end, weekdays, MAX_SHARED_DAYS);
}
