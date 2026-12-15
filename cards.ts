export type TodoStatus = "pending" | "in_progress" | "completed" | "deleted";

export type TodoTask = {
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: TodoStatus;
  owner?: string;
};

export function redactSecrets(value: string): string {
  return value
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, "[已隐藏]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [已隐藏]")
    .replace(/(?:https?|ssh|ftp):\/\/\S+/gi, "[链接]")
    .replace(
      /(?:[a-z0-9_-]{0,32}(?:api[_-]?key|token|password|passwd|secret|auth|cookie)|密码|密钥|口令|验证码)[\s"']{0,6}[:=：]?[ \t]*[^\n]*/gi,
      "[敏感内容已隐藏]",
    )
    .replace(/\b[\w.+-]+@[\w.-]+\.\w+\b/g, "[邮箱]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[地址]")
    .replace(/\B\/(?:[^/\s]+\/)+\S*/g, "[路径]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, "[已隐藏]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, "[已隐藏]")
    .replace(/[a-zA-Z0-9_+/=-]{26,}|\d{8,}/g, "[已隐藏]");
}

/** Escape Telegram-HTML special characters (& first, then < >). */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Invert formatting for the plain-text degradation path. */
export function stripHtml(value: string): string {
  return value
    .replace(/<blockquote[^>]*>/gi, "\n> ")
    .replace(/<\/blockquote>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 10-segment visual progress bar: ▰▰▰▰▰▰▰▱▱▱ */
export function progressBar(completed: number, total: number, width = 10): string {
  if (total <= 0) return "▱".repeat(width);
  const filled = Math.min(
    completed < total ? width - 1 : width,
    Math.max(0, Math.round((completed / total) * width)),
  );
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

export function safePiCommand(value: string) {
  return /^\/(?:reload|model|advisor|help)$/.test(value);
}

// Only short, bounded display fields enter a card. Never pass prompt history,
// tool output, reasoning, raw errors or user answers to this renderer.
export function brief(value: unknown, limit = 64): string {
  if (typeof value !== "string" || /PRIVATE KEY|```|[\u0000-\u0008]/i.test(value)) return "";
  const clean = redactSecrets(
    value.slice(0, 2048).replace(/[\u001b\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ""),
  )
    .replace(/``[^\n]*?(?:``|$)/g, "[详情]")
    .replace(/`([^`\n]*)`|`[^`\n]*$/g, (_match, code?: string) =>
      code && safePiCommand(code) ? code : "[详情]",
    )
    .replace(/\s+/g, " ")
    .replace(/\*\*/g, "")
    .trim();
  const chars = [...clean];
  return chars.length <= limit ? clean : chars.slice(0, limit - 1).join("") + "…";
}

export function followUp(text: string): string {
  if ((text.match(/```/g)?.length ?? 0) % 2) return "";
  const tail = text
    .replace(/```[\s\S]*?```/g, " ")
    .trim()
    .split(/\n|(?<=[。！？!?])\s*(?=\S)/)
    .slice(-3);
  for (const line of tail.reverse()) {
    const q = line.trim().replace(/\*\*/g, "");
    if (!q || /^>|无需|不需要你|不必|可以忽略|如有需要|如果你愿意|可选项|no need to/i.test(q)) continue;
    if (
      /(?:请(?:你|您)?(?:确认|回复|选择|提供|告诉我|决定|补充|批准)|需要(?:你|您)(?:确认|选择|提供|回复|决定)|等(?:待)?(?:你|您)(?:确认|回复)|please (?:confirm|choose|reply|provide)|let me know (?:which|whether))/i.test(
        q,
      ) ||
      (/[?？]$/.test(q) &&
        /(?:是否(?:需要|允许|可以|继续|要|同意)|要不要|要我|可以.{0,18}吗|继续.{0,10}吗|[你您].{0,10}(?:希望|想|选|确认|同意|偏好)|选哪个|哪种方案|should i|shall i|would you|do you want|could you|which .{0,20}do you)/i.test(
          q,
        ))
    )
      return brief(q, 95);
  }
  return "";
}

export class Checklist {
  items: TodoTask[] = [];
  update(action: string, params: any, tasks: TodoTask[]) {
    if (!Array.isArray(tasks) || !["create", "update", "delete", "clear"].includes(action)) return false;
    const ids = new Set(this.items.map((t) => t.id));
    if (action === "clear") ids.clear();
    if (action === "create") {
      const n = Array.isArray(params?.tasks) ? params.tasks.length : 1;
      if (n > 0) for (const t of tasks.slice(-n)) if (t) ids.add(t.id);
    }
    if (action === "update" && ["in_progress", "completed"].includes(params?.status)) ids.add(params.id);
    const next = tasks
      .filter(
        (t) =>
          t &&
          Number.isInteger(t.id) &&
          ids.has(t.id) &&
          ["pending", "in_progress", "completed"].includes(t.status),
      )
      .map((t) => ({
        id: t.id,
        status: t.status,
        subject: brief(t.subject, 40) || `步骤 ${t.id}`,
        activeForm: brief(t.activeForm, 40),
      }));
    if (JSON.stringify(next) === JSON.stringify(this.items)) return false;
    this.items = next;
    return true;
  }
}

const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
export function duration(ms: number) {
  const n = Math.max(0, Math.floor(ms / 1000));
  return `${n >= 3600 ? Math.floor(n / 3600) + "时" : ""}${n >= 60 ? (Math.floor(n / 60) % 60) + "分" : ""}${n % 60}秒`;
}
export type CardData = {
  host: string;
  effort?: string;
  model: string;
  start: number;
  now: number;
  tasks: TodoTask[];
  heading: string;
  note?: string;
  compact?: boolean;
  hide?: boolean;
};
export function render(c: CardData) {
  const rows = [`<b>${escapeHtml(c.heading)} · ${escapeHtml(c.host)}</b>`];
  if (c.note) rows.push(escapeHtml(c.note));
  const done = c.tasks.filter((t) => t.status === "completed"),
    n = c.tasks.length;
  if (n) {
    const pct = Math.floor((done.length * 100) / n);
    rows.push(`清单 ${done.length}/${n}  <code>${progressBar(done.length, n)}</code> ${pct}%`);
    const active = c.tasks.filter((t) => t.status === "in_progress"),
      pending = c.tasks.filter((t) => t.status === "pending");
    const visible = c.compact
      ? [...active, ...done.slice(-1)].slice(0, 2)
      : n <= 6
        ? c.tasks
        : [...done.slice(-1), ...active, ...pending].slice(0, 5);
    if (!c.hide)
      for (const task of visible) {
        const running = task.status === "in_progress";
        const label = running && !c.compact ? task.activeForm || task.subject : task.subject;
        rows.push(`${task.status === "completed" ? "✓" : running ? "▶" : "○"} ${escapeHtml(label)}`);
      }
    if (!c.hide && !c.compact && n > visible.length) rows.push(`另有 ${n - visible.length} 项未展开`);
  }
  rows.push(
    `\n${escapeHtml(c.model)}${c.effort ? " · " + escapeHtml(c.effort) : ""}`,
    `${duration(c.now - c.start)} · ${clock.format(c.now)} 北京时间`,
  );
  return rows.join("\n");
}
