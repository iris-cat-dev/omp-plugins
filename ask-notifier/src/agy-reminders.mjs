import { scanFromAlt } from './reminder-message.mjs';

export function isAgyMain(agent) {
  const labels = agent.labels ?? {};
  return agent.provider === 'antigravity' && !agent.archivedAt && !agent.sandbox
    && !Object.hasOwn(labels, 'omp.team.worker') && !Object.hasOwn(labels, 'paseo.parent-agent-id');
}

function publishedScan(item) {
  if (item.status !== 'completed' || item.error != null
      || item.metadata?.presentedFilesSource !== 'omp-present-image'
      || !Array.isArray(item.metadata.presentedFiles) || !item.metadata.presentedFiles.length
      || item.detail?.preview?.type !== 'image') return null;
  return scanFromAlt(item.detail.preview.alt);
}

// 只处理这一轮的实时事件。不解包文字、文件或工具参数，不保存事件对象。
export function observeAgyTurn(ref, turnId, { notify, cancel, unavailable }) {
  const calls = new Map();
  let scanned = false;
  let stopped = false;
  let release;
  let timer;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    release?.();
    release = undefined;
    calls.clear();
  }

  function receive({ event }) {
    if (stopped || event.turnId !== turnId || event.provider !== 'antigravity') return;
    if (event.type === 'turn_failed' || event.type === 'turn_canceled') {
      stop();
      cancel();
      return;
    }
    if (event.type === 'turn_completed') {
      const asked = !scanned && [...calls.values()].some(call => call.completed && call.message);
      stop();
      if (asked) notify({ kind: 'agy-question' });
      return;
    }
    if (scanned || event.type !== 'timeline') return;
    const { item } = event;
    if (item.type === 'assistant_message') {
      for (const call of calls.values()) call.message = true;
      return;
    }
    if (item.type !== 'tool_call' || !item.callId) return;
    if (item.name === 'present_image') {
      const scan = publishedScan(item);
      if (scan) {
        scanned = true;
        calls.clear();
        notify(scan);
      }
      return;
    }
    if (item.name !== 'ask_question' && item.name !== 'Run ask_question') return;
    const call = calls.get(item.callId);
    if (item.status === 'running' && !call) calls.set(item.callId, { message: false, completed: false });
    if (item.status === 'completed' && call && item.error == null) call.completed = true;
    if (item.status === 'failed' || item.status === 'canceled' || item.error != null) calls.delete(item.callId);
  }

  async function connect() {
    try {
      // observe 建立选择性订阅时按游标过滤事件，临时监听接住这段时间的新消息。
      release = ref.timeline.subscribe(payload => receive(payload));
      const observation = await ref.observe(receive);
      if (stopped) { observation.unsubscribe(); return; }
      release();
      release = observation.unsubscribe;
    } catch {
      if (stopped) return;
      stop();
      unavailable();
    }
  }
  void connect();
  return {
    stop,
    // 目录空闲更新有时早于同一轮的结束事件。只等收尾，不补读历史。
    idle() { if (!stopped && !timer) timer = setTimeout(stop, 5000); },
  };
}
