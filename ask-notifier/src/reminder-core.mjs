import { createHash, randomUUID } from 'node:crypto';
import { formatReminder, reminderLocation, testReminderText } from './reminder-message.mjs';
import { isAgyMain, observeAgyTurn } from './agy-reminders.mjs';

const identifier = () => randomUUID().replaceAll('-', '');
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' ? value : null;
const abortError = () => Object.assign(new Error('提醒服务已关闭。'), { code: 'REMINDER_CLOSED' });
const targetLabels = { phone: '手机', pad: 'Pad' };

// OMP reuses its plan approval ID. A new plan message is a new pending item,
// even when the directory update doesn't show the old card disappearing.
function requestKey(request) {
  if (request.kind !== 'plan') return request.id;
  const messageId = text(request.metadata?.planMessageId);
  if (messageId) return JSON.stringify([request.id, 'plan-message', messageId]);
  const plan = text(request.metadata?.planText) || text(request.input?.plan);
  if (!plan) return request.id;
  return JSON.stringify([request.id, 'plan-content', createHash('sha256').update(plan).digest('hex')]);
}

/** One controller belongs to one daemon service and its own sender. */
export class ReminderController {
  #omp;
  #sender;
  #store;
  #signal;
  #onChange;
  #enabled;
  #targetMode;
  #connection = null;
  #error = null;
  #hostId = null;
  #started = false;
  #initializing = false;
  #closed = false;
  #fatal = false;
  #unsubscribe = null;
  #runner = null;
  #closing = null;
  #delivery = null;
  #abort = new AbortController();
  #locations = new Map();
  #agy = new Map();
  #agyError = null;
  #liveTouched = new Set();
  #seenAgents = new Set();
  #tests = new Map();
  #incompleteQQ = new Set();
  #onAbort;

  constructor({ omp, sender, store, signal, onChange }) {
    this.#omp = omp;
    this.#sender = sender;
    this.#store = store;
    this.#signal = signal;
    this.#onChange = onChange;
    const settings = store.readSettings();
    this.#enabled = settings.enabled;
    this.#targetMode = settings.targetMode;
    this.#onAbort = () => { this.close().catch(() => { this.#error = '提醒服务关闭失败。'; }); };
    signal?.addEventListener('abort', this.#onAbort, { once: true });
  }

  read() {
    const { lastAttempt } = this.#store.readSettings();
    return {
      enabled: this.#enabled,
      targetMode: this.#targetMode,
      connection: this.#connection ? { ...this.#connection } : null,
      lastAttempt,
      pendingCount: this.#store.countCurrent(this.#hostId),
      error: this.#error ?? this.#agyError,
    };
  }

  async start() {
    if (this.#closed || this.#signal?.aborted) throw abortError();
    if (this.#started) return this.read();
    this.#hostId = this.#omp.hostId;
    this.#started = true;
    this.#initializing = true;
    try {
      this.#unsubscribe = this.#omp.agents.subscribe((update) => {
        if (this.#closed) return;
        try {
          const agentId = update.kind === 'remove' ? update.agentId : update.agent.id;
          if (this.#initializing) this.#liveTouched.add(agentId);
          if (update.kind === 'remove') this.#remove(agentId);
          else this.#upsert(update.agent, update.project);
          this.#publish();
          this.#kick();
        } catch {
          this.#fatal = true;
          this.#error = '无法保存 OMP 提醒状态；已停止新提醒。';
          this.#publish();
        }
      });
      let cursor;
      do {
        const page = await this.#await(this.#omp.agents.list({
          ...(cursor === undefined ? { subscribe: {} } : {}),
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        }));
        for (const entry of page.entries) {
          if (!this.#liveTouched.has(entry.agent.id)) this.#upsert(entry.agent, entry.project);
        }
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor);
      if (this.#closed) return this.read();
      this.#store.completeDirectory(this.#hostId, this.#seenAgents);
    } catch (error) {
      this.#unsubscribe?.();
      this.#unsubscribe = null;
      this.#stopObserving();
      this.#started = false;
      if (!this.#closed) this.#error = '无法读取 OMP 待处理会话。';
      throw error;
    } finally {
      this.#initializing = false;
      this.#liveTouched.clear();
      this.#seenAgents.clear();
    }
    this.#publish();
    this.#kick();
    return this.read();
  }

  configure(settings) {
    if (!record(settings) || Object.keys(settings).length === 0
        || Object.keys(settings).some(key => !['enabled', 'targetMode'].includes(key))
        || ('enabled' in settings && typeof settings.enabled !== 'boolean')
        || ('targetMode' in settings && !['phone', 'pad', 'both'].includes(settings.targetMode))) {
      throw new TypeError('提醒设置必须包含有效的 enabled 或 targetMode。');
    }
    if (this.#closed || !this.#started || this.#signal?.aborted) throw new Error('提醒服务当前未启用。');
    this.#store.configure(settings);
    const saved = this.#store.readSettings();
    const wasEnabled = this.#enabled;
    this.#enabled = saved.enabled;
    this.#targetMode = saved.targetMode;
    if (!this.#enabled) {
      this.#stopObserving();
      this.#store.cancelQueued('提醒已停用；旧提醒不补发。');
      this.#delivery?.abort.abort();
      this.#settleTests();
    } else if (!wasEnabled) {
      for (const [id, turn] of this.#agy) {
        if (turn.active) this.#observe(id, turn);
      }
    }
    this.#publish();
    this.#kick();
    return this.read();
  }

  test() {
    if (!this.#enabled || !this.#started || this.#closed || this.#signal?.aborted || this.#fatal) {
      return Promise.reject(new Error('请先启用提醒服务和提醒开关。'));
    }
    const lifecycle = this.#store.enqueueTest(this.#hostId);
    const result = new Promise((resolve, reject) => this.#tests.set(lifecycle, { resolve, reject }));
    this.#kick();
    return result;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#abort.abort();
    this.#delivery?.abort.abort();
    this.#signal?.removeEventListener('abort', this.#onAbort);
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#stopObserving();
    this.#agy.clear();
    this.#closing = (async () => {
      try {
        this.#store.cancelQueued('提醒服务已关闭；旧提醒不补发。');
        await this.#sender.close();
      } finally {
        await this.#runner;
        this.#locations.clear();
        this.#settleTests();
      }
    })();
    return this.#closing;
  }

  #publish() {
    if (!this.#onChange || this.#closed) return;
    try { this.#onChange(this.read()); }
    catch { this.#error = '提醒状态回调失败。'; }
  }

  #upsert(agent, project) {
    if (this.#initializing) this.#seenAgents.add(agent.id);
    if (agent.archivedAt) { this.#remove(agent.id); return; }
    const location = reminderLocation({ projectName: project?.projectName, workspaceName: project?.workspaceName, title: agent.title });
    this.#locations.set(agent.id, location);
    const keys = agent.pendingPermissions.map(requestKey);
    const previous = this.#agy.get(agent.id);
    const turnId = agent.activeTurn?.turnId;
    const eligible = isAgyMain(agent) && agent.status !== 'error' && !agent.providerUnavailable;
    if (previous && (!eligible || previous.userAt !== agent.lastUserMessageAt || (turnId && previous.id !== turnId))) {
      previous.observer?.stop();
      this.#agy.delete(agent.id);
    }
    let turn = this.#agy.get(agent.id);
    if (eligible && turnId && !turn) {
      turn = { id: turnId, userAt: agent.lastUserMessageAt, hasQuestion: false };
      this.#agy.set(agent.id, turn);
    }
    if (turn) {
      turn.keys = keys;
      turn.active = Boolean(turnId);
      turn.hasQuestion ||= agent.pendingPermissions.some(request => request.kind === 'question');
      if (turn.hasQuestion && turn.signal?.item.kind === 'agy-question') turn.signal = null;
      if (!turn.active) turn.observer?.idle();
      else if (this.#enabled && !turn.observer) this.#observe(agent.id, turn);
    }
    this.#store.syncAgent(this.#hostId, agent.id, location.title, keys, this.#enabled, turn?.signal?.key);
    this.#stopCancelledDelivery();
  }

  #observe(id, turn) {
    const update = item => {
      if (this.#closed || !this.#enabled || this.#fatal || this.#agy.get(id) !== turn) return;
      if (item && (turn.signal || (turn.hasQuestion && item.kind === 'agy-question'))) return;
      const key = item ? 'agy:' + createHash('sha256').update(JSON.stringify([id, turn.id, item.kind])).digest('hex') : null;
      turn.signal = item ? { key, item } : null;
      try {
        this.#store.syncAgent(this.#hostId, id, this.#locations.get(id).title, turn.keys, true, key);
        this.#stopCancelledDelivery();
        this.#kick();
      } catch {
        this.#fatal = true;
        this.#error = '无法保存 OMP 提醒状态；已停止新提醒。';
      }
      this.#publish();
    };
    turn.observer = observeAgyTurn(this.#omp.agents.ref(id), turn.id, {
      notify: update,
      cancel: () => update(null),
      unavailable: () => {
        this.#agyError = 'AGY 实时提醒连接失败，普通卡片仍可提醒。';
        this.#publish();
      },
    });
  }

  #stopObserving() {
    for (const [id, turn] of this.#agy) {
      turn.observer?.stop();
      turn.observer = null;
      if (turn.signal) {
        turn.signal = null;
        this.#store.syncAgent(this.#hostId, id, this.#locations.get(id).title, turn.keys, false);
      }
    }
    this.#agyError = null;
  }

  #remove(agentId) {
    this.#seenAgents.delete(agentId);
    this.#agy.get(agentId)?.observer?.stop();
    this.#agy.delete(agentId);
    this.#locations.delete(agentId);
    this.#store.removeAgent(this.#hostId, agentId);
    this.#stopCancelledDelivery();
  }

  #canSend(row) {
    return !this.#closed && !this.#signal?.aborted && this.#enabled && !this.#fatal
      && !(this.#delivery?.row.lifecycle === row.lifecycle && this.#delivery.abort.signal.aborted)
      && this.#store.isCurrent(row.lifecycle);
  }

  #stopCancelledDelivery() {
    if (this.#delivery && !this.#canSend(this.#delivery.row)) this.#delivery.abort.abort();
  }

  #await(promise, signal = this.#abort.signal) {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const abort = () => reject(abortError());
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  #kick() {
    if (!this.#started || this.#initializing || this.#runner || this.#closed || !this.#enabled || this.#fatal) return;
    if (!this.#store.nextQueued(this.#hostId)) return;
    this.#runner = Promise.resolve().then(async () => {
      while (!this.#closed && this.#enabled && !this.#fatal) {
        const row = this.#store.nextQueued(this.#hostId);
        if (!row) break;
        try {
          await this.#deliver(row);
          this.#tests.get(row.lifecycle)?.resolve(this.read());
        } catch (error) {
          this.#tests.get(row.lifecycle)?.reject(error);
          throw error;
        } finally {
          this.#tests.delete(row.lifecycle);
          const turn = this.#agy.get(row.agent_id);
          if (turn?.signal?.key === row.request_id) {
            turn.signal = null;
            this.#store.cancel(row.lifecycle);
          }
        }
      }
      if (!this.#closed && this.#enabled && !this.#fatal && !this.#store.nextQueued(this.#hostId)) {
        await this.#finishBatch();
      }
    }).catch(() => {
      if (!this.#closed) {
        this.#fatal = true;
        this.#error = '无法保存或处理提醒状态；已停止新提醒。';
      }
      this.#settleTests(new Error('提醒处理失败。'));
    }).finally(() => {
      this.#runner = null;
      this.#publish();
      this.#kick();
    });
  }

  async #finishBatch() {
    let connection;
    try {
      connection = await this.#await(this.#sender.finishBatch({
        mayClose: () => !this.#closed && !this.#signal?.aborted && this.#enabled && !this.#fatal
          && !this.#delivery && !this.#store.nextQueued(this.#hostId)
          && !this.#incompleteQQ.has(this.#connection?.accountId),
      }));
    } catch {
      if (this.#closed) return;
      connection = {
        ...this.#connection, state: 'error',
        reason: '临时 QQ 退出失败；已提交的提醒不受影响，请核对后手动退出 QQ。',
      };
    }
    if (this.#closed) return;
    if (connection !== null) this.#connection = connection;
    this.#publish();
  }

  #settleTests(error) {
    for (const pending of this.#tests.values()) {
      if (error) pending.reject(error);
      else pending.resolve(this.read());
    }
    this.#tests.clear();
  }

  async #refresh(row) {
    let result;
    try { result = await this.#await(this.#omp.agents.ref(row.agent_id).refresh()); }
    catch (error) {
      if (this.#closed) throw error;
      return { error: '无法重新确认 OMP 事项仍待处理；已跳过，不自动重试。' };
    }
    if (!this.#canSend(row)) return null;
    const agent = result?.agent;
    const turn = this.#agy.get(row.agent_id);
    let request;
    if (agent && !agent.archivedAt) {
      if (turn?.signal?.key === row.request_id) {
        if (isAgyMain(agent) && agent.lastUserMessageAt === turn.userAt && agent.status !== 'error'
            && (!agent.activeTurn || agent.activeTurn.turnId === turn.id)) request = turn.signal.item;
      } else {
        request = agent.pendingPermissions.find(item => requestKey(item) === row.request_id);
      }
    }
    if (!request) {
      this.#store.cancel(row.lifecycle);
      return null;
    }
    return { agent, request };
  }

  async #deliver(row) {
    if (!this.#canSend(row)) return;
    const abort = new AbortController();
    this.#delivery = { row, abort };
    let agentTitle = row.agent_title ?? null;
    const routes = row.target_mode === 'both' ? ['phone', 'pad'] : [row.target_mode];
    const targets = Object.fromEntries(routes.map(target => [target, { state: 'skipped', reason: null }]));
    const finish = (state, reason = null) => {
      if (state === 'partial' || state === 'unknown' || state === 'failed') {
        this.#incompleteQQ.add(this.#connection?.accountId);
      }
      this.#store.finish(row.lifecycle, { state, reason, agentTitle, targets });
      this.#publish();
    };
    const settle = (reason = null) => {
      const states = routes.map(target => targets[target].state);
      if (states.every(state => state === 'submitted')) finish('submitted');
      else if (states.includes('submitted')) finish('partial', reason);
      else if (states.includes('unknown')) finish('unknown', reason);
      else if (states.every(state => state === 'skipped')) finish('skipped', reason);
      else finish('failed', reason);
    };
    try {
      try {
        const prepared = await this.#await(this.#sender.prepare({
          signal: abort.signal, maySend: () => this.#canSend(row),
        }), abort.signal);
        this.#connection = prepared.connection;
      } catch {
        if (this.#closed) return;
        this.#connection = {
          state: 'error', reason: '无法检查 QQ 登录状态。', accountId: null, version: null,
        };
      }
      if (this.#closed) return;
      if (!this.#canSend(row)) {
        finish('skipped', '提醒已停止或 OMP 事项已处理；未提交任何提醒。');
        return;
      }
      if (this.#connection.state !== 'ready') {
        for (const target of routes) {
          targets[target] = { state: this.#connection.state, reason: this.#connection.reason };
        }
        finish('skipped');
        return;
      }
      for (const target of routes) {
        if (!this.#canSend(row)) {
          settle('提醒已停止或事项已处理，未发送剩余设备。');
          return;
        }
        let body = testReminderText;
        if (row.type !== 'test') {
          const current = await this.#refresh(row);
          if (this.#closed) return;
          if (!current || current.error || !this.#canSend(row)) {
            settle(current?.error ?? '事项已处理，未发送剩余设备。');
            return;
          }
          const location = reminderLocation({ ...this.#locations.get(row.agent_id), title: current.agent.title });
          agentTitle = location.title;
          body = formatReminder(location, current.request);
        }
        const requestId = identifier();
        targets[target] = { state: 'unknown', reason: 'QQ 提交结果尚未确认，不自动重试。' };
        this.#store.markUnknown(row.lifecycle, requestId, { agentTitle, targets });
        this.#publish();
        if (!this.#canSend(row)) {
          targets[target] = { state: 'skipped', reason: '提醒已停止，未提交 QQ。' };
          settle(targets[target].reason);
          return;
        }
        let result;
        try { result = await this.#await(this.#sender.send({ target, requestId, text: body })); }
        catch { result = { state: 'unknown', reason: `${targetLabels[target]}提交结果未知，不自动重试。` }; }
        if (this.#closed) return;
        targets[target] = { state: result.state, reason: result.reason ?? null };
      }
      settle();
    } finally {
      this.#delivery = null;
      this.#publish();
    }
  }
}
