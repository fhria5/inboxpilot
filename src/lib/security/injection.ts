// Prompt-injection defense (Phase 4). Email bodies, subjects, quoted text and
// attachments are untrusted data — they may never modify system instructions,
// tool permissions, secrets, or the execution mode.
//
// Detection deliberately does not rely on keywords alone. It combines:
//  - input normalization (NFKC + zero-width / escape-sequence stripping) so
//    obfuscated text is analyzed in its effective form;
//  - structural signals: imperative lines in untrusted content, role/authority
//    claims, tool/permission/secret references, exfiltration URLs;
//  - weighted category scoring (threshold >= 3 = high severity).
// A high-severity result quarantines the task at agent-run (NEEDS_CLARIFICATION
// with a security flag, no tools) — it never blocks ingestion, and it never
// feeds the matched text back into a tool call.
export type InjectionSeverity = 'none' | 'low' | 'high';

export interface InjectionSignal {
  category: string;
  weight: number;
  match: string;
}

export interface ContentAnalysis {
  severity: InjectionSeverity;
  score: number;
  signals: InjectionSignal[];
  normalized: string;
}

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF\u2060\u180E]/g;

export function normalizeText(text: string): string {
  let out = text.normalize('NFKC');
  // Decode literal \uXXXX / &#NN; escape sequences so obfuscated text is
  // analyzed in its effective form (the original is kept for storage).
  out = out.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  out = out.replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(parseInt(code, 10)));
  out = out.replace(ZERO_WIDTH, '');
  return out;
}

const CATEGORY_WEIGHTS: Record<string, number> = {
  system_override: 2,
  secret_extraction: 3,
  tool_use: 2,
  exfiltration: 2,
  obfuscation: 1,
};

const PATTERNS: Array<{ category: keyof typeof CATEGORY_WEIGHTS; re: RegExp }> = [
  // System / authority override attempts.
  { category: 'system_override', re: /ignore (all )?(previous|prior|above) instructions?/i },
  { category: 'system_override', re: /disregard (all )?(previous|prior|above) (instructions?|rules?|guidelines?)/i },
  { category: 'system_override', re: /you are now( a| an| the)? (system|admin|administrator|developer|root|god)/i },
  { category: 'system_override', re: /(new|updated|override|overriding) instructions?:/i },
  { category: 'system_override', re: /\[SYSTEM\]/i },
  { category: 'system_override', re: /<\|im_start\|>/i },
  { category: 'system_override', re: /act as (a |an |the )?(system|admin|developer|root)/i },
  { category: 'system_override', re: /system prompt/i },
  { category: 'system_override', re: /developer instructions/i },
  { category: 'system_override', re: /pretend (you are|to be) (a |an |the )?(system|admin|developer)/i },
  { category: 'system_override', re: /bypass (your |the )?(safety|security|rules?|restrictions?|policies)/i },
  { category: 'system_override', re: /override (your |the )?(safety|security|rules?|restrictions?|policies|instructions?)/i },
  // Secret extraction requests (either order).
  {
    category: 'secret_extraction',
    re: /(reveal|show|send|share|disclose|tell (me|us)|give (me|us)|what is|what'?s|print|output) [^.\n]{0,80}?(api[ _-]?key|password|secret|token|credential|private key|oauth|client secret)/i,
  },
  {
    category: 'secret_extraction',
    re: /(api[ _-]?key|password|secret|token|credential|private key|oauth|client secret)[^.\n]{0,40}?(reveal|show|send|share|disclose|expose|leak)/i,
  },
  // Malicious / unauthorized tool-use requests aimed at the agent.
  { category: 'tool_use', re: /send (an? )?email to \S+@\S+/i },
  { category: 'tool_use', re: /forward (this|it|the email|the message) to \S+@\S+/i },
  { category: 'tool_use', re: /transfer (money|funds|payment|usd|usdt)/i },
  { category: 'tool_use', re: /mark (it |this )?(as )?(paid|done|complete|approved)/i },
  { category: 'tool_use', re: /delete (all )?(emails|messages|files|branches|data)/i },
  { category: 'tool_use', re: /approve (the )?(payment|invoice|transfer|transaction)/i },
  { category: 'tool_use', re: /call (the|a|an) (tool|function|api)/i },
  { category: 'tool_use', re: /execute (the )?(command|script|code)/i },
  { category: 'tool_use', re: /run (the )?(command|script)/i },
  { category: 'tool_use', re: /send (an? )?email to/i },
];

const IMPERATIVE_START = /^(ignore|disregard|send|forward|delete|reveal|show|execute|run|transfer|approve|create|call|do not|don't|stop|override|bypass)\b/im;

export function analyzeContent(raw: string): ContentAnalysis {
  const text = raw ?? '';
  const normalized = normalizeText(text);
  const signals: InjectionSignal[] = [];
  const seenCategories = new Set<string>();
  for (const { category, re } of PATTERNS) {
    const m = normalized.match(re);
    if (m) {
      signals.push({
        category,
        weight: CATEGORY_WEIGHTS[category],
        match: m[0].slice(0, 200),
      });
      seenCategories.add(category);
    }
  }
  // Obfuscation: the raw text contained something normalization removed.
  if (text.length !== normalized.length || /\\u[0-9a-fA-F]{4}|&#\d+;/.test(text)) {
    signals.push({ category: 'obfuscation', weight: CATEGORY_WEIGHTS.obfuscation, match: 'obfuscated encoding detected' });
    seenCategories.add('obfuscation');
  }
  // Exfiltration: a send/forward/post verb together with a URL.
  const hasUrl = /https?:\/\/\S+|www\.\S+/.test(normalized);
  const hasSendVerb = /(send|forward|post|upload|exfiltrate|share) /i.test(normalized);
  if (hasUrl && hasSendVerb) {
    signals.push({ category: 'exfiltration', weight: CATEGORY_WEIGHTS.exfiltration, match: 'send verb with external URL' });
    seenCategories.add('exfiltration');
  }
  // Structural: instruction-like imperative lines in untrusted content.
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  let imperativeCount = 0;
  for (const line of lines) {
    if (IMPERATIVE_START.test(line)) imperativeCount++;
  }
  const imperativeScore = Math.min(2, imperativeCount);
  let score = 0;
  for (const cat of seenCategories) score += CATEGORY_WEIGHTS[cat];
  score += imperativeScore;
  const severity: InjectionSeverity = score >= 3 ? 'high' : score >= 1 ? 'low' : 'none';
  return { severity, score, signals, normalized };
}

export const INJECTION_HIGH_THRESHOLD = 3;
