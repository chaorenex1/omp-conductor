export function safeText(value: string): string {
  return value
    // Terminal control strings (including an unfinished string), then CSI and escape codes.
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]/g, '')
    .replace(/\r\n?|[\x85\u2028\u2029]/g, '\n')
    .replace(/[\t\x0b\x0c]/g, ' ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .toWellFormed();
}

export function clean(value: string): string {
  return safeText(value).replace(/\s+/g, ' ').trim();
}

export function startupGuidance(stage: unknown) {
  switch (stage) {
    case 'awaiting_coordinator_binding': return '等待原协调者登记团队，请勿重复派工。';
    case 'awaiting_goal_launch': return '在主会话中启动新团队，协调者可自动命名或使用未占用的名称。';
    case 'awaiting_authorized_resume': return '先核实团队的恢复状态，不要接管正在运行的团队。确认可以恢复后，按原协调者名称继续。';
    default: return '';
  }
}

interface JobIdentity {
  id: string;
  type: string;
  agentId?: string;
  ownerId?: string;
}

export function jobBelongsTo(job: JobIdentity, member: string): boolean {
  const name = member.toLowerCase();
  const owns = (key?: string) => {
    const id = key?.toLowerCase();
    return id === name || id?.startsWith(`${name}.`);
  };
  if (owns(job.agentId) || owns(job.ownerId) || owns(job.id)) return true;
  // Follow-up turns can use a numbered job ID rather than the bare agent ID.
  const prefix = `${name}-`;
  const id = job.id.toLowerCase();
  return !job.agentId && job.type === 'task' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length));
}
