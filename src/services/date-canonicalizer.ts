import { daysInMonth, getBogotaCalendarDate } from './colombia-calendar.js';

/**
 * Best-effort parse of the free-text `collected_date` field into a canonical
 * {year, month, day} structure. `day` is null when only a month was mentioned
 * ("agosto", "septiembre"). Returns null when no month token is found — the
 * date stays free-text-only and is not eligible for the deterministic
  * date qualification storage (source of truth stays `collected_date`).
 */

export const MONTHS_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];
export const MONTHS_EN = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTH_TOKENS = [...MONTHS_ES, ...MONTHS_EN];
const MONTH_PATTERN = MONTH_TOKENS.join('|');

export interface CanonicalDate {
  year: number;
  month: number; // 1-12
  day: number | null;
}

function monthNumber(token: string): number {
  const norm = token.toLowerCase();
  const esIndex = MONTHS_ES.indexOf(norm);
  if (esIndex !== -1) return esIndex + 1;
  return MONTHS_EN.indexOf(norm) + 1;
}

export function canonicalizeDateText(text: string, now: Date = new Date()): CanonicalDate | null {
  if (!text || typeof text !== 'string') return null;
  const norm = text.toLowerCase().trim();
  if (!norm || norm.startsWith('_') || norm === 'tentative_unknown') return null;

  const monthMatch = new RegExp(`\\b(${MONTH_PATTERN})\\b`, 'i').exec(norm);
  if (!monthMatch) return null;
  const monthToken = monthMatch[1];
  const month = monthNumber(monthToken);
  if (month < 1 || month > 12) return null;

  const dayBefore = new RegExp(`\\b(\\d{1,2})\\s+(?:de\\s+)?${monthToken}\\b`, 'i').exec(norm);
  const dayAfter = new RegExp(`\\b${monthToken}\\s+(\\d{1,2})\\b`, 'i').exec(norm);
  const dayRaw = dayBefore?.[1] ?? dayAfter?.[1] ?? null;
  let day: number | null = null;
  if (dayRaw) {
    const parsed = parseInt(dayRaw, 10);
    if (parsed < 1 || parsed > 31) return null;
    day = parsed;
  }

  const yearMatch = /\b(20\d{2})\b/.exec(norm);
  const bogotaNow = getBogotaCalendarDate(now);

  let year: number;
  if (yearMatch) {
    year = parseInt(yearMatch[1], 10);
  } else if (month < bogotaNow.month || (month === bogotaNow.month && day != null && day < bogotaNow.day)) {
    // Mentioned month/day already passed this year — assume next occurrence.
    year = bogotaNow.year + 1;
  } else {
    year = bogotaNow.year;
  }

  if (day != null && day > daysInMonth(year, month)) return null;

  return { year, month, day };
}

const DAY_TOKEN = String.raw`(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?`;
const DAY_LIST = String.raw`${DAY_TOKEN}(?:\s*(?:,|y|o|al|a|-|and|or|to)\s*(?:el\s+|the\s+)?${DAY_TOKEN})*`;
// "26 dic", "9 ene.", "Jan 16": only after (or, in English, before) a day number.
const MONTH_ABBREVIATIONS: Record<string, number> = {
  // No "mar": "vamos 2 a mar del plata" is not a date.
  ene: 1, feb: 2, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, sept: 9, set: 9, oct: 10, nov: 11, dic: 12,
  jan: 1, apr: 4, aug: 8, dec: 12,
};
const ABBREVIATION_PATTERN = Object.keys(MONTH_ABBREVIATIONS).sort((a, b) => b.length - a.length).join('|');
const ANY_MONTH = String.raw`(?:${MONTH_PATTERN})\b|(?:${ABBREVIATION_PATTERN})\b\.?`;
const DAY_THEN_MONTH = new RegExp(String.raw`\b(${DAY_LIST})\s+(?:de\s+|of\s+)?(${ANY_MONTH})(?:\s+(?:de\s+)?(20\d{2}))?`, 'gi');
const MONTH_THEN_DAY = new RegExp(String.raw`\b(${MONTHS_EN.join('|')}|jan|feb|apr|jun|jul|aug|sept?|oct|nov|dec)\.?\s+(?:the\s+)?(${DAY_LIST})\b(?:,?\s+(20\d{2}))?`, 'gi');

function monthFromToken(token: string): number {
  const norm = token.toLowerCase().replace(/\.$/, '');
  return MONTH_ABBREVIATIONS[norm] ?? monthNumber(norm);
}

/** Days in "26 y 27", and every day of a range: "22 al 25" is 22, 23, 24 and 25. */
function daysNamed(dayList: string): number[] {
  const days = new Set([...dayList.matchAll(/\d{1,2}/g)].map(match => Number(match[0])));
  for (const range of dayList.matchAll(/(\d{1,2})(?:st|nd|rd|th)?\s*(?:al|a|-|to)\s*(?:el\s+|the\s+)?(?=(\d{1,2}))/g)) {
    for (let day = Number(range[1]); day <= Number(range[2]); day += 1) days.add(day);
  }
  return [...days];
}

/**
 * Every concrete future day the text names with its month ("26 y 27 de diciembre",
 * "el 12 de diciembre", "January 9th and 16th"), as ISO dates. Month-only text and
 * days without a month return nothing; a passed day without a year rolls to next year,
 * like `canonicalizeDateText`.
 */
export function extractRequestedDayDates(text: string, now: Date = new Date()): string[] {
  if (!text) return [];
  const norm = text.toLowerCase();
  const bogotaNow = getBogotaCalendarDate(now);
  const dates = new Set<string>();
  const add = (dayList: string, monthToken: string, yearToken: string | undefined): void => {
    const month = monthFromToken(monthToken);
    if (month < 1) return;
    for (const day of daysNamed(dayList)) {
      const passed = month < bogotaNow.month || (month === bogotaNow.month && day < bogotaNow.day);
      const year = yearToken ? Number(yearToken) : bogotaNow.year + Number(passed);
      if (year < bogotaNow.year || (year === bogotaNow.year && passed)) continue;
      if (day < 1 || day > daysInMonth(year, month)) continue;
      dates.add(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    }
  };
  for (const match of norm.matchAll(DAY_THEN_MONTH)) add(match[1], match[2], match[3]);
  for (const match of norm.matchAll(MONTH_THEN_DAY)) add(match[2], match[1], match[3]);
  return [...dates].sort();
}
