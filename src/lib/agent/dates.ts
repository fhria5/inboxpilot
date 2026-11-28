// Relative-date resolver: turns words like "tomorrow", "besok", "lusa" or
// "next Monday" into a real calendar date, anchored on the email's timestamp
// in the configured timezone (Asia/Makassar). Vague phrases never produce a
// date — they produce an ambiguity flag instead.
export interface DateResolution {
  date: string | null;
  ambiguous: boolean;
  flags: string[];
}

export interface TimeResolution {
  time: string | null;
  duration_minutes: number | null;
  ambiguous: boolean;
  flags: string[];
}

const WEEKDAYS_EN = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAYS_ID: Record<string, number> = {
  minggu: 0,
  senin: 1,
  selasa: 2,
  rabu: 3,
  kamis: 4,
  jumat: 5,
  "jum'at": 5,
  sabtu: 6,
};

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(base: Date, n: number): Date {
  const d = new Date(base);
  d.setUTCDate(d.getUTCDate() + n);
  return d;
}

/** Email timestamp -> local date in the configured timezone. */
export function localDateOf(ts: Date, timezone: string): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(ts);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
}

export function resolveRelativeDate(text: string, reference: Date): DateResolution {
  const lower = text.toLowerCase();
  const flags: string[] = [];
  // Explicit ISO date wins.
  const iso = lower.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const [, y, m, d] = iso;
    const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    if (
      dt.getUTCFullYear() === Number(y) &&
      dt.getUTCMonth() === Number(m) - 1 &&
      dt.getUTCDate() === Number(d)
    ) {
      return { date: fmt(dt), ambiguous: false, flags };
    }
    return { date: null, ambiguous: true, flags: ['invalid_date'] };
  }
  if (/\btomorrow\b/.test(lower) || /\bbesok\b/.test(lower)) {
    return { date: fmt(addDays(reference, 1)), ambiguous: false, flags };
  }
  if (/\blusa\b/.test(lower)) {
    return { date: fmt(addDays(reference, 2)), ambiguous: false, flags };
  }
  if (/\btoday\b/.test(lower) || /\bhari ini\b/.test(lower)) {
    return { date: fmt(reference), ambiguous: false, flags };
  }
  const inDays = lower.match(/\bin (\d+) days?\b/) || lower.match(/\bdalam (\d+) hari\b/);
  if (inDays) {
    return { date: fmt(addDays(reference, Number(inDays[1]))), ambiguous: false, flags };
  }
  // Vague phrases are checked BEFORE the weekday loops: "minggu depan"
  // ("next week") is vague, not "next Sunday" — the old order let the
  // WEEKDAYS_ID loop match "minggu depan" first and silently return a
  // Sunday. A vague phrase never produces a date (G-03).
  if (/\bnext week\b/.test(lower) || /\bminggu depan\b/.test(lower)) flags.push('vague_next_week');
  if (/\bsoon\b/.test(lower) || /\bsegera\b/.test(lower)) flags.push('vague_soon');
  if (/\basap\b/.test(lower)) flags.push('vague_asap');
  if (/\bsometime\b/.test(lower) || /\bkapan-kapan\b/.test(lower)) flags.push('vague_sometime');
  if (flags.length > 0) return { date: null, ambiguous: true, flags };
  // Next weekday: "next Monday" / "Senin depan".
  for (let i = 0; i < 7; i++) {
    const en = WEEKDAYS_EN[i];
    if (new RegExp(`\\bnext ${en}\\b`).test(lower)) {
      const diff = ((i - reference.getUTCDay() + 7) % 7) || 7;
      return { date: fmt(addDays(reference, diff)), ambiguous: false, flags };
    }
  }
  for (const [name, idx] of Object.entries(WEEKDAYS_ID)) {
    if (lower.includes(`${name} depan`)) {
      const diff = ((idx - reference.getUTCDay() + 7) % 7) || 7;
      return { date: fmt(addDays(reference, diff)), ambiguous: false, flags };
    }
  }
  return { date: null, ambiguous: false, flags };
}

/** All `HH:MM`-like tokens in the text (hours and minutes as numbers). */
function allTimes(text: string): Array<{ h: number; m: number; label: string }> {
  return [...text.matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)].map((m) => ({
    h: Number(m[1]),
    m: Number(m[2]),
    label: `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`,
  }));
}

const RANGE_RE =
  /(\d{1,2})[:.](\d{2})\s*(?:-|\u2013|to|s\/d|until|sampai|ends?|selesai|berakhir)\s*(\d{1,2})[:.](\d{2})/g;

export function resolveTimeAndDuration(text: string): TimeResolution {
  const flags: string[] = [];
  // Range(s) first: "10:00-11:00". Two DISTINCT ranges — or a range plus a
  // different lone time — is a conflict, not a first-match-wins pick (G-04).
  const ranges = [...text.matchAll(RANGE_RE)].map((m) => ({
    h1: Number(m[1]),
    m1: Number(m[2]),
    h2: Number(m[3]),
    m2: Number(m[4]),
    start: `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`,
    end: `${String(Number(m[3])).padStart(2, '0')}:${m[4]}`,
  }));
  if (ranges.length > 0) {
    const first = ranges[0];
    // Invalid minutes (e.g. "10:60") are rejected, not silently kept (G-05).
    if (first.m1 > 59 || first.m2 > 59) {
      return { time: null, duration_minutes: null, ambiguous: true, flags: ['invalid_time'] };
    }
    if (first.h1 <= 23 && first.h2 <= 23) {
      const distinctRanges = new Set(ranges.map((r) => `${r.start}-${r.end}`));
      const extra = allTimes(text)
        .filter((t) => t.h <= 23 && t.m <= 59)
        .map((t) => t.label)
        .filter((t) => t !== first.start && t !== first.end);
      if (distinctRanges.size >= 2 || extra.length > 0) {
        return { time: null, duration_minutes: null, ambiguous: true, flags: ['conflicting_times'] };
      }
      const dur = first.h2 * 60 + first.m2 - (first.h1 * 60 + first.m1);
      return {
        time: first.start,
        duration_minutes: dur > 0 && dur <= 1440 ? dur : null,
        ambiguous: false,
        flags,
      };
    }
    // Hours out of range (e.g. "25:00-26:00"): fall through to the
    // single-time path, which drops them — same as before.
  }
  const single = text.match(/\b(\d{1,2})[:.](\d{2})\b/);
  if (single) {
    // Any plausible time with invalid minutes (e.g. "10:60") is rejected
    // outright (G-05) — it must never reach a plan as a real time.
    if (allTimes(text).some((t) => t.h <= 23 && t.m > 59)) {
      return { time: null, duration_minutes: null, ambiguous: true, flags: ['invalid_time'] };
    }
    if (Number(single[1]) <= 23) {
      // Two or more DISTINCT times in one email ("meet at 10:00, actually
      // change it to 14:00") is a conflict, not a first-match-wins pick.
      // The old code silently took the first time, which could schedule the
      // wrong hour. Found live during the Agentware readiness audit.
      const distinct = [
        ...new Set(
          allTimes(text)
            .filter((t) => t.h <= 23)
            .map((t) => t.label),
        ),
      ];
      if (distinct.length >= 2) {
        return { time: null, duration_minutes: null, ambiguous: true, flags: ['conflicting_times'] };
      }
      return {
        time: `${String(Number(single[1])).padStart(2, '0')}:${single[2]}`,
        // Duration is parsed here too: the old code returned early with
        // duration_minutes: null, so "jam 14:00 selama 1.5 jam" lost the
        // 90 minutes even though the duration regex below could read it.
        duration_minutes: parseDurationMinutes(text),
        ambiguous: false,
        flags,
      };
    }
  }
  // Duration without an explicit time: "selama 1.5 jam" -> 90.
  const dur = parseDurationMinutes(text);
  if (dur !== null) {
    return { time: null, duration_minutes: dur, ambiguous: false, flags };
  }
  return { time: null, duration_minutes: null, ambiguous: false, flags };
}

/**
 * Duration: decimal-aware, so "1.5 jam" is 90 minutes — not 300 (the old
 * `(\d+) jam` regex matched the "5 jam" inside "1.5 jam"). Both the dot
 * and the Indonesian decimal comma ("1,5 jam") are accepted (G-06).
 * Returns null when the text states no duration.
 *
 * Clock/date tokens are scrubbed first: in "2026-11-29 jam 14:00" the day
 * number "29" sits right before the word "jam" that introduces the time,
 * and the naive regex would read it as "29 jam" (1740 minutes). A duration
 * must be its own phrase ("selama 2 jam"), never digits borrowed from a
 * date or a clock time.
 */
function parseDurationMinutes(text: string): number | null {
  const scrubbed = text
    .replace(/\bjam\s+\d{1,2}[:.]\d{2}\b/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}[:.]\d{2}\b/g, ' ');
  const durMatch =
    scrubbed.match(/(\d+(?:[.,]\d+)?)\s*(?:minutes?|menit)\b/i) ||
    scrubbed.match(/(\d+(?:[.,]\d+)?)\s*(?:hours?|jam)\b/i);
  if (!durMatch) return null;
  const n = Number(durMatch[1].replace(',', '.'));
  const isHours = /hour|jam/i.test(durMatch[0]);
  return isHours ? Math.round(n * 60) : Math.round(n);
}
