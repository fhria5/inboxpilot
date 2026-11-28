// Context manager: recent tasks from the same sender + timezone/reference
// time, capped at 2000 chars. Email body is bounded to 8000 chars.
export interface ContextBlock {
  text: string;
  recentTasks: Array<{ id: string; subject: string; status: string }>;
}

const MAX_CONTEXT_CHARS = 2000;
const MAX_BODY_CHARS = 8000;

export function boundBody(body: string): string {
  return body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) : body;
}

export async function buildContext(
  db: D1Database,
  sender: string,
  currentTaskId: string,
  timezone: string,
  referenceTime: Date,
): Promise<ContextBlock> {
  const res = await db
    .prepare('SELECT id, subject, status FROM tasks WHERE sender = ? AND id != ? ORDER BY created_at DESC LIMIT 5')
    .bind(sender, currentTaskId)
    .all<{ id: string; subject: string; status: string }>();
  const recentTasks = res.results ?? [];
  const lines: string[] = [
    `Timezone: ${timezone}`,
    `Reference time: ${referenceTime.toISOString()}`,
  ];
  if (recentTasks.length > 0) {
    lines.push('Recent emails from same sender:');
    for (const t of recentTasks) lines.push(`- ${t.subject} [${t.status}]`);
  } else {
    lines.push('No recent emails from this sender.');
  }
  let text = lines.join('\n');
  if (text.length > MAX_CONTEXT_CHARS) text = text.slice(0, MAX_CONTEXT_CHARS);
  return { text, recentTasks };
}
