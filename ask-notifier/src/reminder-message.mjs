const scanApps = new Set(['微信', 'QQ', '支付宝', '其他']);
const scanActions = new Set(['腾讯云登录', '微信登录', '开发者工具登录', '身份验证', '登录', '授权', '预览确认']);
const scanQuestion = '请回到 OMP 查看扫码请求';
const segments = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const encoder = new TextEncoder();
const sensitive = /密码|口令|验证码|密钥|私钥|令牌|授权码|提取码|@|password|passwd|secret|bearer|token|otp\b|api[ _-]?key|access[ _-]?key|authorization|(?:sk-|ghp_|github_pat_)[\w-]+|[a-z0-9_-]{32,}|\d{6,}/iu;
const linkOrPath = /:\/\/|www\.|\b[\w-]+\.[a-z]{2,}(?:\b|\/)|[a-z]:[\\/]|\\|(?:^|[\s(（=:：])(?:~|\.{1,2})?\/\S|\/[^\s/]+\//iu;
const command = /`|(?:^|[\s:：])(?:sudo|curl|wget|powershell|cmd|bash|sh|npm|npx|git|node|python|rm)(?:\.exe)?\s+[-\w./]/iu;

function clean(value) {
  return typeof value === 'string' ? value.toWellFormed().replace(/[\p{Cc}\p{Z}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() : '';
}
function unsafe(value) {
  return sensitive.test(value) || linkOrPath.test(value) || command.test(value);
}
function shorten(value, limit) {
  let count = 0;
  let cut = 0;
  for (const { index } of segments.segment(value)) {
    if (++count === limit) cut = index;
    if (count > limit) return value.slice(0, cut) + '…';
  }
  return value;
}
function safeName(value, fallback) {
  const name = clean(value);
  if (!name || unsafe(name)) return fallback;
  const short = shorten(name, 16);
  return encoder.encode(short).length <= 256 ? short : fallback;
}
export function reminderLocation({ projectName, workspaceName, title }) {
  return {
    projectName: safeName(clean(projectName) || workspaceName, '未命名项目'),
    title: safeName(title, '未命名会话'),
  };
}

// 仅接受整条固定标记，不转发原始图片说明。
export function scanFromAlt(alt) {
  if (typeof alt !== 'string') return null;
  const parts = alt.split('｜', 4);
  const [prefix, app, action] = parts;
  if (parts.length !== 3 || prefix !== '本人扫码' || !scanApps.has(app) || !scanActions.has(action)) return null;
  return { kind: 'scan', app, action };
}
function scanText(where, app, action) {
  const label = scanApps.has(app) && app !== '其他' ? `${app}扫码` : '待扫码';
  return `【${label}】${scanActions.has(action) ? action : '请本人确认'}\n${where}\n回 omp-desktop 查看最新二维码`;
}
function secret(value) {
  return value?.secret === true || value?.isSecret === true || value?.sensitive === true
    || value?.type === 'password' || value?.inputType === 'password';
}
const labelOf = option => typeof option === 'string' ? option : option?.label;
function privateQuestion(q) {
  return !q || secret(q) || unsafe(clean(q.question))
    || (Array.isArray(q.options) && q.options.some(o => secret(o) || unsafe(clean(labelOf(o)))));
}
function questionText(where, request) {
  const generic = `【待输入】\n${where}\n回 omp-desktop 查看并回答`;
  const meta = request.metadata;
  const method = meta?.extensionUiMethod;
  // 输入和编辑器可能丢失敏感标记，读取输入前就要停止。
  if ((method && !['ask', 'select', 'confirm'].includes(method)) || secret(request) || secret(meta)) return generic;
  const input = request.input;
  if (secret(input)) return generic;
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const native = Array.isArray(meta?.questions) ? meta.questions : [];
  if (questions.some(privateQuestion) || native.some(privateQuestion)) return generic;
  const q = questions[0] ?? native[0];
  if (!q) return generic;
  const original = q.id == null ? native[0] : native.find(other => other.id === q.id);
  const prompt = clean(q.question ?? original?.question);
  if (prompt === scanQuestion) {
    const header = q.header ?? original?.header;
    const info = q.id === 'qr_scan' && typeof header === 'string' && header.includes('扫码｜')
      ? scanFromAlt('本人扫码｜' + header.replace('扫码｜', '｜')) : null;
    return scanText(where, info?.app, info?.action);
  }
  const options = q.options ?? original?.options;
  if (!prompt || !Array.isArray(options) || !options.length) return generic;
  const multi = q.multiSelect ?? original?.multi ?? false;
  const label = multi ? '可多选' : method === 'confirm' ? '待确认' : '待选择';
  const lines = [`【${label}】${shorten(prompt, 42)}`, where];
  const recommended = options.findIndex((o, i) => o?.recommended === true || original?.recommended === i);
  const shown = Math.min(3, options.length);
  for (let i = 0; i < shown; i++) {
    const index = i === 2 && recommended > 2 ? recommended : i;
    const text = clean(labelOf(options[index]) ?? labelOf(original?.options?.[index]));
    if (!text) return generic;
    lines.push(`${index + 1}. ${shorten(text, 14)}${recommended === index ? '（推荐）' : ''}`);
  }
  const remaining = [];
  if (options.length > shown) remaining.push(`${options.length - shown} 项`);
  const count = Math.max(questions.length, native.length);
  if (count > 1) remaining.push(`${count - 1} 题`);
  if (remaining.length) lines.push(`另有 ${remaining.join('、')}`);
  lines.push('回 omp-desktop 选择');
  const body = lines.join('\n');
  return encoder.encode(body).length <= 4094 ? body : generic;
}

export function formatReminder(location, item) {
  const { projectName, title } = reminderLocation(location);
  const where = projectName === title ? title : `${projectName} · ${title}`;
  switch (item.kind) {
    case 'scan': return scanText(where, item.app, item.action);
    case 'agy-question': return `【有问题等你回】\n${where}\n回 omp-desktop 回答`;
    case 'question': return questionText(where, item);
    case 'plan': return `【计划待审批】\n${where}\n回 omp-desktop 审阅计划`;
    case 'tool': return `【权限待审批】\n${where}\n回 omp-desktop 核对操作`;
    case 'mode': return `【模式切换待确认】\n${where}\n回 omp-desktop 确认模式`;
    default: return `【待确认】\n${where}\n回 omp-desktop 查看`;
  }
}

export const testReminderText = '【提醒测试】能看到这条消息吗？\n示例项目 · 消息预览\n1. 能看到\n2. 稍后查看\n仅测试，无需回复';
