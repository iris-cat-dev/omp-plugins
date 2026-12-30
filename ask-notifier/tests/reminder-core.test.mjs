import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ReminderController } from '../src/reminder-core.mjs';
import { createReminderStore } from '../src/reminder-store.mjs';
import { createNotificationTransport } from '../src/notification-transport.mjs';

const project = { workspaceName: '中文工作区' };
const ready = { state: 'ready', reason: null, accountId: 'fixture-qq', version: '9.9.37' };
const submitted = { state: 'submitted', reason: null, accountId: ready.accountId };
const offline = reason => ({ state: 'not_logged_in', reason, accountId: null, version: null });
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
async function until(predicate) {
  for (let turn = 0; turn < 300; turn += 1) { if (predicate()) return; await tick(); }
  assert.fail('离线夹具未达到预期状态。');
}
async function drain() { for (let turn = 0; turn < 5; turn += 1) await tick(); }
const cleanups = new WeakMap();
function cleanup(t) {
  if (!cleanups.has(t)) {
    const state = { fixtures: [], directories: [] };
    cleanups.set(t, state);
    t.after(async () => {
      for (const entry of state.fixtures) await entry.close();
      for (const dir of state.directories) rmSync(dir, { recursive: true, force: true });
    });
  }
  return cleanups.get(t);
}
function databaseFile(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'omp-notifier-fixture-'));
  cleanup(t).directories.push(dir);
  return path.join(dir, 'reminders.sqlite');
}
function question(id = 'ui_1', body = '要使用哪个方案？') {
  return {
    id, provider: 'omp', name: 'OMP ask', kind: 'question', title: '请回答以下问题',
    input: { questions: [{ id: 'choice', header: '方案', question: body,
      options: [{ label: '方案甲', recommended: true }, { label: '方案乙', recommended: false }],
      multiSelect: false, allowOther: true }] },
    metadata: { extensionUiMethod: 'ask', questions: [{ id: 'choice', question: body,
      options: [{ label: '方案甲' }, { label: '方案乙' }], recommended: 0, multi: false }] },
  };
}
function plan(revision, body) {
  return { id: 'omp-plan-approval', provider: 'omp', name: 'OmpPlanApproval', kind: 'plan',
    input: { plan: body }, metadata: revision ? { planMessageId: revision } : {} };
}
function agent(id, requests = [question()], extra = {}) {
  return { id, title: `会话-${id}`, cwd: 'C:/测试工程', workspaceId: 'workspace-1',
    pendingPermissions: requests, archivedAt: null, ...extra };
}
function directory(entries, nextCursor = null) {
  return { entries: entries.map(value => ({ agent: value, project })), pageInfo: { nextCursor } };
}
function fixture(t, options = {}) {
  const store = createReminderStore(options.file ?? ':memory:');
  const settings = {};
  if (options.enabled !== undefined) settings.enabled = options.enabled;
  if (options.targetMode !== undefined) settings.targetMode = options.targetMode;
  if (Object.keys(settings).length) store.configure(settings);
  const snapshots = new Map((options.entries ?? []).map(value => [value.id, value]));
  let listener;
  let storeClosed = false;
  const calls = { list: [], refresh: [], inspect: 0, ensure: [], finish: [], send: [], close: 0, unsubscribe: 0 };
  const omp = { hostId: options.hostId ?? 'fixture-host', agents: {
    subscribe(handler) { listener = handler; return () => { calls.unsubscribe += 1; listener = null; }; },
    async list(input) {
      assert.ok(listener, '必须先订阅再读取目录');
      calls.list.push(input);
      return options.list ? options.list(input, calls.list.length) : directory([...snapshots.values()]);
    },
    ref(id) { return { ...options.live?.(id), async refresh() {
      calls.refresh.push(id);
      return options.refresh ? options.refresh(id, calls.refresh.length) : { agent: snapshots.get(id) ?? null };
    } }; },
  } };
  const qq = {
    async inspect() { calls.inspect += 1; return options.inspect ? options.inspect(calls.inspect) : ready; },
    async ensureLoggedIn(input) { calls.ensure.push(input); return options.ensure ? options.ensure(input) : ready; },
    async send(value) {
      calls.send.push(value);
      return options.send ? options.send(value, calls.send.length) : submitted;
    },
    async finishBatch(input) {
      calls.finish.push(input);
      return options.finish ? options.finish(input, calls.finish.length) : null;
    },
    async close() { calls.close += 1; },
  };
  const sender = createNotificationTransport({ qq, signal: options.signal });
  const controller = new ReminderController({ omp, sender, store, signal: options.signal, onChange: options.onChange });
  const result = { controller, store, calls,
    emit(value) { assert.ok(listener); snapshots.set(value.id, value); listener({ kind: 'upsert', agent: value, project }); },
    remove(id) { assert.ok(listener); snapshots.delete(id); listener({ kind: 'remove', agentId: id }); },
    async close() { await controller.close(); if (!storeClosed) { store.close(); storeClosed = true; } },
  };
  cleanup(t).fixtures.push(result);
  return result;
}

const agy = (id, turnId, extra) => agent(id, [], {
  provider: 'antigravity', activeTurn: turnId ? { turnId } : null, lastUserMessageAt: 't0', ...extra,
});
function timeline(connect) {
  const listeners = new Map();
  function live(id) {
    const subscribe = fn => {
      if (!listeners.has(id)) listeners.set(id, new Set());
      const callbacks = listeners.get(id);
      callbacks.add(fn);
      return () => callbacks.delete(fn);
    };
    return { timeline: { subscribe }, async observe(fn) {
      await connect?.(id);
      return { unsubscribe: subscribe(fn), get timeline() { throw Error('禁止读取历史'); } };
    } };
  }
  return { live, count: id => listeners.get(id)?.size ?? 0, emit(id, turnId, item) {
    const event = typeof item === 'string' ? { type: item } : { type: 'timeline', item };
    for (const fn of listeners.get(id) ?? []) fn({ agentId: id, event: { ...event, turnId, provider: 'antigravity' } });
  } };
}
const image = (alt = '本人扫码｜微信｜腾讯云登录') => ({
  type: 'tool_call', callId: 'picture', name: 'present_image', status: 'completed', error: null,
  detail: { preview: { type: 'image', alt, get source() { throw Error('禁止读取图片'); } } },
  metadata: { presentedFilesSource: 'omp-present-image', presentedFiles: [{ filePath: 'PRIVATE_FILE' }] },
});
const ask = status => ({ type: 'tool_call', name: 'Run ask_question', callId: 'q', status });
const message = { type: 'assistant_message', get text() { throw Error('禁止读取正文'); } };

test('只有总控发布成功的标记图立即通知，重复、旧轮次和同轮提问不再发', async t => {
  const gate = deferred();
  const stream = timeline(() => gate.promise);
  const file = databaseFile(t);
  const lead = agy('lead', 'a');
  const entries = [lead, agy('worker', 'b', { labels: { 'omp.team.worker': 'lead' } }),
    agy('sub', 'c', { labels: { 'paseo.parent-agent-id': 'lead' } }), agy('sandbox', 'd', { sandbox: {} })];
  const f = fixture(t, { file, enabled: true, live: stream.live, entries });
  await f.controller.start();
  for (const { id } of entries.slice(1)) assert.equal(stream.count(id), 0);
  const emit = item => stream.emit('lead', 'a', item);
  stream.emit('lead', 'old', image());
  for (const row of [image('微信登录二维码'), image('本人扫码｜微信｜登录｜未授权'),
    { ...image(), status: 'failed' }, { ...image(), status: 'running' }, { ...image(), metadata: {} }]) emit(row);
  await drain();
  assert.equal(f.calls.inspect, 0);
  emit(image()); f.emit(lead);
  await until(() => f.calls.finish.length === 1);
  assert.equal(f.controller.read().pendingCount, 0);
  assert.match(f.calls.send[0].text, /微信扫码.*腾讯云登录/);
  assert.doesNotMatch(f.calls.send[0].text, /PRIVATE_FILE/);
  gate.resolve(); await drain();
  for (const row of [image(), ask('running'), message, ask('completed'), 'turn_completed']) emit(row);
  assert.equal(stream.count('lead'), 0);
  await drain(); assert.equal(f.calls.send.length, 1);
  await f.close();
  assert.ok(!readFileSync(file).includes(Buffer.from('PRIVATE_FILE')));
  const next = fixture(t, { file, live: stream.live, entries: [lead] });
  await next.controller.start(); await drain();
  emit(image()); await drain();
  assert.equal(next.calls.send.length, 0);
  next.emit(agy('lead', 'new'));
  stream.emit('lead', 'new', image());
  await until(() => next.calls.finish.length === 1);
  assert.equal(next.calls.send.length, 1);
});

test('AGY 真实提问允许工具先后完成，目录先空闲也不丢；普通文字和取消无提醒', async t => {
  const stream = timeline();
  const f = fixture(t, { enabled: true, live: stream.live });
  await f.controller.start();
  const cases = [
    [message], [message, ask('running'), ask('completed')], [ask('running'), message, ask('failed')],
    [ask('running'), message, ask('completed'), 'turn_canceled'], [ask('completed'), message],
    [ask('running'), message, ask('completed')], [ask('running'), ask('completed'), message],
  ];
  for (const [i, items] of cases.entries()) {
    const id = `turn-${i}`;
    f.emit(agy('main', id));
    for (const item of items) stream.emit('main', id, item);
    f.emit(agy('main', null));
    await drain();
    assert.equal(f.calls.send.length, Math.max(0, i - 5));
    stream.emit('main', id, 'turn_completed');
    await drain();
    assert.equal(stream.count('main'), 0);
    assert.equal(f.calls.send.length, Math.max(0, i - 4));
  }
  assert.equal(f.controller.read().pendingCount, 0);
});

test('AGY 并发时回复取消第二台设备，不影响另一会话权限卡', async t => {
  const stream = timeline();
  const gate = deferred();
  const f = fixture(t, { enabled: true, targetMode: 'both', live: stream.live,
    entries: [agy('a', 'x'), agy('b', 'y')], send: (_, count) => count === 1 ? gate.promise : submitted });
  await f.controller.start(); await drain();
  stream.emit('a', 'x', image());
  await until(() => f.calls.send.length === 1);
  f.emit(agy('b', 'y', { pendingPermissions: [{ id: 'permission', kind: 'tool' }] }));
  f.emit(agy('a', null, { lastUserMessageAt: 't1' }));
  gate.resolve(submitted);
  await until(() => f.calls.finish.length === 1);
  assert.deepEqual(f.calls.send.map(m => m.target), ['phone', 'phone', 'pad']);
  assert.equal(f.controller.read().pendingCount, 1);
  assert.equal(stream.count('a'), 0);
  f.remove('b');
  assert.equal(stream.count('b'), 0);
});

test('停用时撤销临时及迟到的监听，重启后只收新事件；监听失败不妨碍卡片', async t => {
  const gate = deferred();
  const stream = timeline(id => { if (id === 'bad') throw Error('offline'); return gate.promise; });
  const f = fixture(t, { enabled: true, live: stream.live, entries: [agy('a', 'x')] });
  await f.controller.start();
  f.controller.configure({ enabled: false });
  gate.resolve(); await drain();
  assert.equal(stream.count('a'), 0);
  f.controller.configure({ enabled: true }); await drain();
  assert.equal(f.calls.send.length, 0);
  stream.emit('a', 'x', image());
  stream.emit('a', 'x', 'turn_failed');
  f.emit(agy('bad', 'y', { pendingPermissions: [{ id: 'tool', kind: 'tool' }] }));
  await until(() => f.calls.finish.length === 1);
  assert.match(f.controller.read().error, /AGY/);
  assert.equal(f.calls.send.length, 1);
  assert.ok(f.calls.send[0].text.includes('会话-bad'));
  assert.equal(stream.count('bad'), 0);
});

test('管理模式可读取且关闭不接触OMP或销毁状态库', async () => {
  const store = createReminderStore(':memory:');
  let closed = 0;
  const controller = new ReminderController({ omp: undefined, store, sender: { close() { closed += 1; } } });
  await assert.rejects(controller.test(), /启用/u);
  await controller.close(); await controller.close();
  assert.equal(closed, 1);
  assert.equal(controller.read().connection, null);
  assert.equal(store.readSettings().lastAttempt, null);
  store.close();
});

test('关闭时不检查QQ，启用不补旧问题，只有新问题发送', async t => {
  const f = fixture(t, { entries: [agent('a')] });
  await f.controller.start();
  assert.equal(f.calls.inspect, 0);
  f.controller.configure({ enabled: true });
  await drain();
  assert.equal(f.calls.send.length, 0);
  f.emit(agent('a', [question(), question('new', '新问题正文')]));
  await until(() => f.controller.read().lastAttempt?.state === 'submitted');
  assert.equal(f.calls.send.length, 1);
  assert.ok(f.calls.send[0].text.includes('新问题正文'));
  assert.ok(!f.calls.send[0].text.includes('要使用哪个方案？'));
});

test('分页合并保留实时新增与移除，不让迟到旧页恢复旧问题', async t => {
  const first = deferred();
  const oldA = agent('a', [question('old', '旧页内容')]);
  const newA = agent('a', [question('new', '实时新问题')]);
  const oldB = agent('b');
  let f;
  f = fixture(t, { enabled: true, entries: [oldA, oldB], list: async (input, page) => {
    if (page === 1) return first.promise;
    f.remove('b'); return directory([oldB]);
  } });
  const starting = f.controller.start();
  f.emit(newA); first.resolve(directory([oldA], 'next'));
  await starting;
  await until(() => f.controller.read().lastAttempt?.state === 'submitted');
  assert.deepEqual(f.calls.refresh, ['a']);
  assert.ok(f.calls.send[0].text.includes('实时新问题'));
  assert.ok(!f.calls.send[0].text.includes('旧页内容'));
  assert.equal(f.controller.read().pendingCount, 1);
});

test('三种设备选择准确生效，双端使用独立requestId', async t => {
  for (const [targetMode, expected] of [['phone', ['phone']], ['pad', ['pad']], ['both', ['phone', 'pad']]]) {
    await t.test(targetMode, async subtest => {
      const f = fixture(subtest, { enabled: true, targetMode, entries: [agent('a')] });
      await f.controller.start();
      await until(() => f.controller.read().lastAttempt?.state === 'submitted');
      assert.deepEqual(f.calls.send.map(value => value.target), expected);
      assert.equal(new Set(f.calls.send.map(value => value.requestId)).size, expected.length);
      assert.deepEqual(Object.keys(f.controller.read().lastAttempt.targets), expected);
    });
  }
});

test('登录等待期间改选不转投旧提醒', async t => {
  const gate = deferred();
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a')],
    inspect: count => count === 1 ? offline('QQ未登录') : ready, ensure: () => gate.promise });
  await f.controller.start();
  await until(() => f.calls.ensure.length === 1);
  f.controller.configure({ targetMode: 'pad' });
  f.emit(agent('b', [question('second')]));
  gate.resolve(ready);
  await until(() => f.calls.finish.length === 1);
  assert.deepEqual(f.calls.send.map(value => value.target), ['phone', 'pad', 'pad']);
  assert.equal(f.controller.read().targetMode, 'pad');
});

test('重复事件、改选及重载都不补发；已答后同ID重新出现是新生命周期', async t => {
  const file = databaseFile(t);
  const current = agent('a');
  const first = fixture(t, { file, enabled: true, targetMode: 'both', entries: [current] });
  await first.controller.start();
  await until(() => first.controller.read().lastAttempt?.state === 'submitted');
  first.controller.configure({ targetMode: 'pad' });
  for (let i = 0; i < 5; i += 1) first.emit(current);
  await drain(); assert.equal(first.calls.send.length, 2);
  await first.close();
  const second = fixture(t, { file, entries: [current] });
  await second.controller.start(); await drain();
  assert.equal(second.calls.send.length, 0);
  second.emit(agent('a', [])); second.emit(current);
  await until(() => second.controller.read().lastAttempt?.state === 'submitted' && second.calls.send.length === 1);
  assert.equal(second.calls.send[0].target, 'pad');
});

test('不同会话或不同host的同requestId分别提醒', async t => {
  const file = databaseFile(t);
  const first = fixture(t, { file, enabled: true, hostId: 'one', entries: [agent('a'), agent('b')] });
  await first.controller.start(); await until(() => first.calls.finish.length === 1);
  assert.equal(first.calls.send.length, 2); await first.close();
  const next = fixture(t, { file, hostId: 'two', entries: [agent('a')] });
  await next.controller.start(); await until(() => next.calls.finish.length === 1);
  assert.equal(next.calls.send.length, 1);
});

test('刷新期间已答、归档和排队移除均不发送旧请求', async t => {
  const gate = deferred();
  const f = fixture(t, { enabled: true, entries: [agent('a'), agent('b')], refresh: id => id === 'a' ? gate.promise : { agent: agent('b', [], { archivedAt: 'now' }) } });
  await f.controller.start(); await until(() => f.calls.refresh.length === 1);
  f.emit(agent('a', [])); f.remove('b'); gate.resolve({ agent: agent('a') });
  await drain();
  assert.equal(f.calls.send.length, 0);
  assert.equal(f.controller.read().pendingCount, 0);
});

test('选择题只保留简短选项，审批仅提示类型和位置', async t => {
  const request = question();
  request.input.questions = [{ id: 'features', question: '选择功能', multiSelect: true, allowOther: true,
    options: [{ label: '搜索' }, { label: '导出' }] }];
  request.metadata.questions = [{ id: 'features', recommended: 1,
    options: [{ label: '搜索', description: '搜索全部条目', preview: '搜索预览\n第二行' }, { label: '导出' }] }];
  const privateMarker = 'PRIVATE_APPROVAL_CONTENT';
  const requests = [request, plan('plan-1', privateMarker), ...['tool', 'mode', 'other'].map(kind => ({
    id: kind, kind, name: privateMarker, title: privateMarker, description: privateMarker,
    input: { command: privateMarker }, detail: { command: privateMarker },
    metadata: { toolArgs: { token: privateMarker } },
    actions: [{ label: privateMarker }],
  }))];
  const current = agent('a', requests);
  const f = fixture(t, { enabled: true, entries: [current] });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.controller.read().pendingCount, 5);
  const bodies = f.calls.send.map(message => message.text);
  assert.equal(bodies.length, 5);
  for (const expected of ['会话-a', '中文工作区', '选择功能', '多选', '导出（推荐）']) assert.ok(bodies[0].includes(expected), expected);
  assert.doesNotMatch(bodies[0], /搜索预览|搜索全部条目|ui_1|测试工程/);
  for (const body of bodies.slice(1)) {
    assert.ok(body.includes('会话-a') && body.includes('中文工作区'));
    assert.ok(!body.includes('C:/测试工程') && !body.includes(privateMarker));
  }
  assert.equal(new Set(bodies.slice(1)).size, 4);
  f.emit(current); await drain();
  assert.equal(f.calls.send.length, 5);
});

test('修改后的同ID计划重新提醒，重复快照和重载不会重复发送，也不保存计划正文', async t => {
  for (const hasMessageId of [true, false]) {
    await t.test(hasMessageId ? '计划消息ID' : '缺少消息ID时的版本识别', async subtest => {
      const file = databaseFile(subtest);
      const original = agent('plan', [plan(hasMessageId ? 'plan-1' : null, 'PRIVATE_PLAN_ORIGINAL')]);
      const revised = agent('plan', [plan(hasMessageId ? 'plan-2' : null, 'PRIVATE_PLAN_REVISED')]);
      const first = fixture(subtest, { file, enabled: true, entries: [original] });
      await first.controller.start(); await until(() => first.calls.finish.length === 1);
      first.emit(revised); first.emit(revised);
      await until(() => first.calls.finish.length === 2);
      assert.equal(first.calls.send.length, 2);
      assert.equal(first.controller.read().pendingCount, 1);
      assert.ok(first.calls.send.every(message => !message.text.includes('PRIVATE_PLAN')));
      await first.close();
      assert.ok(!readFileSync(file).includes(Buffer.from('PRIVATE_PLAN')));
      const next = fixture(subtest, { file, entries: [revised] });
      await next.controller.start(); await drain();
      assert.equal(next.calls.send.length, 0);
      assert.equal(next.controller.read().pendingCount, 1);
    });
  }
});

test('自动通过、普通回复和报错均无待处理卡，不触发QQ', async t => {
  const f = fixture(t, { enabled: true, entries: [agent('a', [])] });
  await f.controller.start();
  f.emit(agent('a', [], { status: 'running' }));
  f.emit(agent('a', [], { status: 'idle', requiresAttention: true, attentionReason: 'finished' }));
  f.emit(agent('a', [], { status: 'error', requiresAttention: true, attentionReason: 'error' }));
  await drain();
  assert.equal(f.controller.read().pendingCount, 0);
  assert.equal(f.calls.inspect, 0);
  assert.deepEqual(f.calls.send, []);
});

test('旧计划被新版本取代时，已排队的旧版本不再提交', async t => {
  const gate = deferred();
  const original = agent('a', [plan('plan-1', '原计划')]);
  const revised = agent('a', [plan('plan-2', '修改计划')]);
  const f = fixture(t, { enabled: true, entries: [original], refresh: (_id, count) =>
    count === 1 ? gate.promise : { agent: revised } });
  await f.controller.start(); await until(() => f.calls.refresh.length === 1);
  f.emit(revised);
  gate.resolve({ agent: original });
  await until(() => f.calls.finish.length === 1);
  assert.equal(f.calls.send.length, 1);
  assert.equal(f.controller.read().pendingCount, 1);
});

test('手机提交后审批已处理，即使撤回事件尚未到达也不发送Pad', async t => {
  const current = agent('a', [{ id: 'tool', kind: 'tool' }]);
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [current], refresh: (_id, count) =>
    ({ agent: count === 1 ? current : agent('a', []) }) });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.deepEqual(f.calls.send.map(value => value.target), ['phone']);
  assert.equal(f.controller.read().lastAttempt.state, 'partial');
  assert.equal(f.controller.read().lastAttempt.targets.pad.state, 'skipped');
  assert.equal(f.controller.read().pendingCount, 0);
});

test('双端长问题各一条，按可见字符截短且不拆组合字符', async t => {
  const long = '开始🧵\n' + '中文🙂👨‍👩‍👧‍👦é𠀀\n'.repeat(400) + '最后：终';
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a', [question('long', long)])] });
  await f.controller.start(); await until(() => f.controller.read().lastAttempt?.state === 'submitted');
  assert.deepEqual(f.calls.send.map(m => m.target), ['phone', 'pad']);
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const expected = [...segmenter.segment(long.replaceAll('\n', ' '))].slice(0, 41).map(s => s.segment).join('') + '…';
  for (const { text, requestId } of f.calls.send) {
    assert.ok(text.includes(expected));
    assert.ok(text.split('\n').length <= 7 && Buffer.byteLength(text) <= 4094);
    assert.ok(!text.includes(requestId) && !text.includes('最后：终'));
  }
});

test('推荐在末尾时保留原编号，不读描述、默认值或未显示题目正文以外的内容', async t => {
  const request = question();
  const first = request.input.questions[0];
  first.options = ['甲', '乙', '丙', '丁', '戊'].map(label => ({ label }));
  for (const field of ['description', 'preview', 'default']) {
    Object.defineProperty(first.options[4], field, { get() { throw Error(field); } });
  }
  request.metadata.questions[0].recommended = 4;
  request.input.questions.push({ id: 'extra', question: '未显示的第二题' });
  const f = fixture(t, { enabled: true, entries: [agent('a', [request])] });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  const text = f.calls.send[0].text;
  assert.match(text, /1\. 甲\n2\. 乙\n5\. 戊（推荐）/);
  assert.match(text, /2 项.*1 题/);
  assert.doesNotMatch(text, /丙|丁|第二题/);
  assert.ok(text.split('\n').length <= 7);
});

test('先检查完整题面和标题，长文末尾、非首题、未选项有秘密时不发正文', async t => {
  const file = databaseFile(t);
  const first = question('a', '不能外发'.repeat(20) + ' https://example.org/private');
  const second = question('b', '不能外发');
  second.metadata.questions.push({ id: 'other', options: [{ secret: true }] });
  const third = question('c', '不能外发');
  third.input.questions[0].options.push({ label: '普通' }, { label: '验证码 123456' });
  const f = fixture(t, { file, enabled: true, entries: [agent('a', [first, second, third], { title: 'C:/private/hidden' })] });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.calls.send.length, 3);
  for (const { text } of f.calls.send) assert.doesNotMatch(text, /不能外发|private|123456|方案甲/);
  assert.ok(!readFileSync(file).includes(Buffer.from('private/hidden')));
});

test('新扫码卡只传固定平台与动作，旧卡或无效标记不传原始标题', async t => {
  const cards = ['微信扫码｜腾讯云登录', 'QQ扫码｜任意正文', null].map((header, i) => {
    const request = question(String(i), '请回到 OMP 查看扫码请求');
    Object.assign(request.input.questions[0], { id: i === 2 ? 'old' : 'qr_scan', header });
    return request;
  });
  const f = fixture(t, { enabled: true, entries: [agent('a', cards)] });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.calls.send.length, 3);
  assert.match(f.calls.send[0].text, /微信扫码.*腾讯云登录/);
  for (const { text } of f.calls.send.slice(1)) {
    assert.match(text, /扫码/);
    assert.doesNotMatch(text, /微信|QQ|任意正文|方案甲/);
  }
});

test('每端调用前已落盘unknown，前一端提交结果不会被后一端覆盖', async t => {
  const file = databaseFile(t);
  const f = fixture(t, { file, enabled: true, targetMode: 'both', entries: [agent('a')], send: value => {
    const observer = new DatabaseSync(file, { readOnly: true });
    try {
      const row = observer.prepare('SELECT state, segment_id FROM reminder_requests WHERE present = 1').get();
      assert.equal(row.state, 'unknown'); assert.equal(row.segment_id, value.requestId);
      const attempt = JSON.parse(observer.prepare('SELECT last_attempt FROM reminder_settings').get().last_attempt);
      assert.equal(attempt.targets[value.target].state, 'unknown');
      if (value.target === 'pad') assert.equal(attempt.targets.phone.state, 'submitted');
    } finally { observer.close(); }
    return submitted;
  } });
  await f.controller.start(); await until(() => f.controller.read().lastAttempt?.state === 'submitted');
});

test('Pad失败不重复手机，重载不补发', async t => {
  const file = databaseFile(t);
  const long = '手机完整内容🙂'.repeat(1000);
  const current = agent('a', [question('partial', long)]);
  const f = fixture(t, { file, enabled: true, targetMode: 'both', entries: [current],
    send: value => value.target === 'pad' ? { state: 'failed', reason: 'Pad目标不可用' } : submitted });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.controller.read().lastAttempt.state, 'partial');
  assert.equal(f.controller.read().lastAttempt.targets.pad.state, 'failed');
  assert.equal(f.calls.send.filter(value => value.target === 'pad').length, 1);
  assert.equal(f.calls.send.filter(value => value.target === 'phone').length, 1);
  assert.equal(f.calls.finish[0].mayClose(), false);
  const count = f.calls.send.length; f.emit(current); await drain(); assert.equal(f.calls.send.length, count);
  await f.close();
  const second = fixture(t, { file, entries: [current] });
  await second.controller.start(); await drain(); assert.equal(second.calls.send.length, 0);
});

test('无成功时unknown优先于明确失败，重复事件不重试任一设备', async t => {
  const current = agent('a');
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [current], send: value => ({
    state: value.target === 'phone' ? 'unknown' : 'failed', reason: '需要核对',
  }) });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.controller.read().lastAttempt.state, 'unknown');
  assert.equal(f.calls.finish[0].mayClose(), false);
  f.emit(current); await drain(); assert.equal(f.calls.send.length, 2);
});

test('输入编辑器与secret不读敏感正文，也不写状态库', async t => {
  const file = databaseFile(t);
  const hidden = 'THIS-MUST-NEVER-LEAVE-OMP';
  const requests = ['input', 'editor'].map(method => {
    const value = { id: method, kind: 'question', metadata: { extensionUiMethod: method } };
    for (const field of ['input', 'title', 'description']) Object.defineProperty(value, field, { get() { throw new Error(`禁止读取${field}`); } });
    return value;
  });
  const secret = question('secret', hidden); secret.metadata.secret = true; requests.push(secret);
  const f = fixture(t, { file, enabled: true, targetMode: 'both', entries: [agent('a', requests)] });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  assert.equal(f.calls.send.length, 6);
  for (const message of f.calls.send) assert.ok(!message.text.includes(hidden));
  assert.ok(!JSON.stringify(f.controller.read()).includes(hidden));
  assert.ok(!readFileSync(file).includes(Buffer.from(hidden)));
});

test('手机提交后停用取消Pad，再开启不恢复旧提醒', async t => {
  let f;
  f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a', [question('long', '很长🙂'.repeat(1000))])], send: () => {
    f.controller.configure({ enabled: false }); return submitted;
  } });
  await f.controller.start(); await until(() => f.controller.read().lastAttempt?.state === 'partial');
  assert.deepEqual(f.calls.send.map(value => value.target), ['phone']);
  assert.equal(f.controller.read().lastAttempt.targets.pad.state, 'skipped');
  f.controller.configure({ enabled: true }); await drain(); assert.equal(f.calls.send.length, 1);
});

test('unknown落盘回调同步停用时，不进入真正发送', async t => {
  let f; let stopped = false;
  f = fixture(t, { enabled: true, entries: [agent('a')], onChange: state => {
    if (!stopped && state.lastAttempt?.state === 'unknown') { stopped = true; f.controller.configure({ enabled: false }); }
  } });
  await f.controller.start(); await until(() => f.controller.read().lastAttempt?.state === 'skipped');
  assert.equal(f.calls.send.length, 0);
});

test('QQ登录等待可由已答事件取消，后续新问题仍可发送', async t => {
  let waiting;
  const f = fixture(t, { enabled: true, entries: [agent('a')], inspect: count => count === 1 ? offline('QQ未登录') : ready,
    ensure: input => { waiting = input; return new Promise(resolve => input.signal.addEventListener('abort', () => resolve(offline('已取消')), { once: true })); } });
  await f.controller.start(); await until(() => Boolean(waiting));
  f.emit(agent('a', [])); assert.equal(waiting.signal.aborted, true); assert.equal(waiting.mayContinue(), false);
  await drain(); assert.equal(f.calls.send.length, 0);
  f.emit(agent('a', [question('next')]));
  await until(() => f.controller.read().lastAttempt?.state === 'submitted');
  assert.equal(f.calls.ensure.length, 1);
});

test('测试提醒遵循当前设备选择，不创建或刷新真实问题', async t => {
  const f = fixture(t, { enabled: true, targetMode: 'pad' });
  await f.controller.start(); const result = await f.controller.test();
  assert.equal(result.lastAttempt.state, 'submitted'); assert.equal(result.pendingCount, 0);
  assert.deepEqual(f.calls.send.map(value => value.target), ['pad']);
  assert.equal(f.calls.refresh.length, 0);
});

test('整批双端及长问题全部提交后才退出临时QQ', async t => {
  const last = deferred(); const permissions = []; let f;
  f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a', [question('long', '长问题🙂'.repeat(1000))]), agent('b', [question('second')])],
    inspect: count => count === 1 ? offline('QQ未登录') : ready,
    send: (_value, count) => count === 4 ? last.promise : submitted,
    finish: ({ mayClose }) => { permissions.push(mayClose()); return offline('临时QQ正常退出'); } });
  await f.controller.start(); await until(() => f.calls.send.length === 4);
  assert.equal(f.calls.finish.length, 0);
  last.resolve(submitted); await until(() => f.controller.read().connection.state === 'not_logged_in');
  assert.deepEqual(permissions, [true]); assert.equal(f.calls.ensure.length, 1);
  assert.equal(f.controller.read().lastAttempt.state, 'submitted');
});

test('收尾时新问题撤回退出许可，完成后继续队列不丢单', async t => {
  const gate = deferred(); const allowed = [];
  const first = question('first');
  const f = fixture(t, { enabled: true, entries: [agent('a', [first])], finish: async ({ mayClose }, count) => {
    if (count === 1) await gate.promise;
    allowed.push(mayClose()); return allowed.at(-1) ? offline('正常退出') : null;
  } });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  f.emit(agent('a', [first, question('second')])); assert.equal(f.calls.finish[0].mayClose(), false);
  gate.resolve(); await until(() => f.calls.finish.length === 2 && f.controller.read().connection.state === 'not_logged_in');
  assert.deepEqual(allowed, [false, true]); assert.equal(f.calls.send.length, 2);
});

test('空队列不空转，原已打开QQ不关闭，退出失败不改已提交结果', async t => {
  const f = fixture(t, { enabled: true, finish: () => { throw new Error('退出失败'); } });
  await f.controller.start(); await drain(); assert.equal(f.calls.finish.length, 0);
  const current = agent('a'); f.emit(current);
  await until(() => f.controller.read().connection?.state === 'error');
  assert.equal(f.controller.read().lastAttempt.state, 'submitted');
  assert.equal(f.calls.close, 0);
  for (let i = 0; i < 5; i += 1) f.emit(current);
  await drain(); assert.equal(f.calls.finish.length, 1);
});

test('已答导致双端提交不完整时保持QQ打开，后续成功不擦除退出保护', async t => {
  const gate = deferred(); const allowed = [];
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a')],
    send: (value, count) => count === 1 ? gate.promise : submitted,
    finish: ({ mayClose }) => { allowed.push(mayClose()); return null; } });
  await f.controller.start(); await until(() => f.calls.send.length === 1);
  f.emit(agent('a', [])); gate.resolve(submitted);
  await until(() => f.calls.finish.length === 1);
  assert.equal(f.controller.read().lastAttempt.targets.phone.state, 'submitted');
  assert.equal(f.controller.read().lastAttempt.targets.pad.state, 'skipped');
  f.emit(agent('a', [question('later')])); await until(() => f.calls.finish.length === 2);
  assert.deepEqual(allowed, [false, false]);
});

test('关闭不等待迟到提交，保留unknown和已提交端，不发剩余设备', async t => {
  const gate = deferred();
  const f = fixture(t, { enabled: true, targetMode: 'both', entries: [agent('a')], send: () => gate.promise });
  await f.controller.start(); await until(() => f.calls.send.length === 1);
  await f.controller.close();
  assert.equal(f.calls.close, 1); assert.equal(f.calls.unsubscribe, 1);
  assert.equal(f.store.readSettings().lastAttempt.targets.phone.state, 'unknown');
  gate.resolve(submitted); await drain(); assert.equal(f.calls.send.length, 1);
});

test('异步收尾时关闭撤回退出许可，迟到结果不更改已提交状态', async t => {
  const gate = deferred();
  const f = fixture(t, { enabled: true, entries: [agent('a')], finish: () => gate.promise });
  await f.controller.start(); await until(() => f.calls.finish.length === 1);
  const completed = f.controller.read(); await f.controller.close();
  assert.equal(f.calls.finish[0].mayClose(), false);
  gate.resolve(offline('迟到退出')); await drain();
  assert.deepEqual(f.controller.read().lastAttempt, completed.lastAttempt);
  assert.deepEqual(f.controller.read().connection, completed.connection);
});
