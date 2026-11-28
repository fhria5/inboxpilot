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
  // Vague: never guess.
  if (/\bnext week\b/.test(lower) || /\bminggu depan\b/.test(lower)) flags.push('vague_next_week');
  if (/\bsoon\b/.test(lower) || /\bsegera\b/.test(lower)) flags.push('vague_soon');
  if (/\basap\b/.test(lower)) flags.push('vague_asap');
  if (/\bsometime\b/.test(lower) || /\bkapan-kapan\b/.test(lower)) flags.push('vague_sometime');
  if (flags.length > 0) return { date: null, ambiguous: true, flags };
  return { date: null, ambiguous: false, flags };
}

export function resolveTimeAndDuration(text: string): TimeResolution {
  const flags: string[] = [];
  const range = text.match(/(\d{1,2})[:.](\d{2})\s*(?:-|\u2013|to|s\/d|until|sampai|ends?|selesai|berakhir)\s*(\d{1,2})[:.](\d{2})/);
  if (range) {
    const h1 = Number(range[1]);
    const m1 = Number(range[2]);
    const h2 = Number(range[3]);
    const m2 = Number(range[4]);
    if (h1 <= 23 && h2 <= 23) {
      const dur = h2 * 60 + m2 - (h1 * 60 + m1);
      return {
        time: `${String(h1).padStart(2, '0')}:${String(m1).padStart(2, '0')}`,
        duration_minutes: dur > 0 && dur <= 1440 ? dur : null,
        ambiguous: false,
        flags,
      };
    }
  }
  const single = text.match(/\b(\d{1,2})[:.](\d{2})\b/);
  if (single && Number(single[1]) <= 23) {
    // Two or more DISTINCT times in one email ("meet at 10:00, actually
    // change it to 14:00") is a conflict, not a first-match-wins pick.
    // The old code silently took the first time, which could schedule the
    // wrong hour. Found live during the Agentware readiness audit.
    const all = [...text.matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)]
      .map((m) => `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`)
      .filter((t) => Number(t.slice(0, 2)) <= 23);
    const distinct = [...new Set(all)];
    if (distinct.length >= 2) {
      return { time: null, duration_minutes: null, ambiguous: true, flags: ['conflicting_times'] };
    }
    return {
      time: `${String(Number(single[1])).padStart(2, '0')}:${single[2]}`,
      duration_minutes: null,
      ambiguous: false,
      flags,
    };
  }
  const durMatch =
    text.match(/(\d+)\s*(?:minutes?|menit)\b/i) || text.match(/(\d+)\s*(?:hours?|jam)\b/i);
  if (durMatch) {
    const n = Number(durMatch[1]);
    const isHours = /hour|jam/i.test(durMatch[0]);
    return {
      time: null,
      duration_minutes: isHours ? n * 60 : n,
      ambiguous: false,
      flags,
    };
  }
  return { time: null, duration_minutes: null, ambiguous: false, flags };
}
