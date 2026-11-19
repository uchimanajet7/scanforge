/** Test-only checkpoint. Never imports, reads, renews, or releases transfer data. */
export function createPreIdStopProbe({
  runId,
  mode = 'rehearsal',
  holdMs = 10000,
  now = Date.now,
  schedule = setTimeout,
  unschedule = clearTimeout,
  onChange = () => {},
}) {
  if (!runId || !['rehearsal', 'actual-stop'].includes(mode)
    || !Number.isSafeInteger(holdMs) || holdMs <= 0) {
    throw new Error('Invalid pre-ID test configuration');
  }
  const records = [];
  const inspect = () => ({
    testOnly: true,
    runId,
    mode,
    holdMs,
    records: records.map(record => ({ ...record })),
  });
  const publish = () => onChange(inspect());

  async function holdBeforeReturn(prepared, signal) {
    if (records.some(record => record.phase === 'holding')) {
      throw new Error('A pre-ID test is already holding a result');
    }
    if (!prepared?.transferId || !Number.isSafeInteger(prepared.expiresAt)) {
      throw new Error('The pre-ID checkpoint requires a prepared transfer');
    }
    // Deliberately copy scalar metadata only, not the manifest or artifact bytes.
    const record = {
      sequence: records.length + 1,
      transferId: prepared.transferId,
      expiresAt: prepared.expiresAt,
      enteredAt: now(),
      holdDeadline: null,
      phase: 'holding',
      signalPresent: !!signal,
      signalAbortedAtEntry: !!signal?.aborted,
      abortAt: null,
      holdExitedAt: null,
      exitReason: null,
    };
    record.holdDeadline = record.enteredAt + holdMs;
    records.push(record);
    await new Promise(resolve => {
      let timer;
      const finish = reason => {
        if (record.phase !== 'holding') return;
        unschedule(timer);
        signal?.removeEventListener('abort', onAbort);
        record.phase = 'hold-ended';
        record.holdExitedAt = now();
        record.exitReason = reason;
        if (reason === 'native-abort') record.abortAt = record.holdExitedAt;
        publish();
        // The original adapter performs throwIfAborted and its own cleanup next.
        resolve();
      };
      const onAbort = () => finish('native-abort');
      timer = schedule(() => finish('timeout'), holdMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else publish();
    });
  }

  return { inspect, holdBeforeReturn };
}

export function preIdCue(snapshot) {
  if (snapshot.mode === 'observe') return '保留なしの観測（停止操作は不要）';
  const holding = snapshot.records.some(record => record.phase === 'holding');
  if (holding) {
    return snapshot.mode === 'actual-stop'
      ? '今すぐ停止'
      : '予行確認中：返却を保留しています（停止操作は不要）';
  }
  return snapshot.records.length
    ? '返却保留は終了しました（停止操作は不要）'
    : '検証待機中（停止操作は不要）';
}

const DETAIL_KEYS = new Set([
  'transferId', 'expiresAt', 'kind', 'present', 'entryCount', 'status',
  'signalAborted', 'errorType', 'toolName', 'isTrusted', 'candidateCount',
  'candidateSequence', 'correlation',
]);

/** Keeps scalar evidence only. Observation timers never delay a tool's return. */
export function createExportObserver({
  runId,
  observationMs = 180000,
  now = Date.now,
  monotonicNow = () => performance.now(),
  schedule = setTimeout,
  unschedule = clearTimeout,
  modelContext,
}) {
  if (!runId || !Number.isSafeInteger(observationMs) || observationMs <= 0) {
    throw new Error('Invalid export observation configuration');
  }
  const executions = [];
  const events = [];
  const listeners = new Map();
  const signalSequences = new WeakMap();
  let toolCancelObserverAttached = false;

  function append(callSequence, event, details = {}) {
    const scalars = Object.fromEntries(Object.entries(details).filter(([key, value]) =>
      DETAIL_KEYS.has(key) && (value === null || ['string', 'number', 'boolean'].includes(typeof value))));
    events.push({
      sequence: events.length + 1, callSequence, event,
      at: now(), monotonicMs: monotonicNow(), ...scalars,
    });
  }

  function onToolCancel(event) {
    if (event.toolName !== 'prepare-scanforge-export') return;
    const candidates = [...listeners.keys()];
    // toolName is not a native execution ID. Do not assert a call correlation.
    append(null, 'toolcancel', {
      toolName: event.toolName, isTrusted: event.isTrusted,
      candidateCount: candidates.length,
      candidateSequence: candidates.length === 1 ? candidates[0] : null,
      correlation: 'tool-name-only',
    });
  }

  function end(sequence) {
    const listener = listeners.get(sequence);
    if (!listener) return;
    listener.signal?.removeEventListener('abort', listener.onAbort);
    unschedule(listener.timer);
    listeners.delete(sequence);
    if (listener.signal) signalSequences.delete(listener.signal);
    const execution = executions[sequence - 1];
    execution.observationEndedAt = now();
    execution.signalAbortedAtEnd = !!listener.signal?.aborted;
    append(sequence, 'observation-ended', { signalAborted: execution.signalAbortedAtEnd });
    if (!listeners.size && toolCancelObserverAttached) {
      modelContext.removeEventListener('toolcancel', onToolCancel);
      toolCancelObserverAttached = false;
    }
  }

  function begin(signal) {
    const sequence = executions.length + 1;
    const enteredAt = now();
    executions.push({
      sequence, enteredAt, observationDeadline: enteredAt + observationMs,
      observationEndedAt: null, signalPresent: !!signal,
      signalAbortedAtEntry: !!signal?.aborted, signalAbortedAtEnd: null,
      abortAt: null, phase: 'entered', transferId: null, expiresAt: null,
      transferDeletedAt: null,
    });
    const onAbort = event => {
      executions[sequence - 1].abortAt = now();
      append(sequence, 'signal-abort', { signalAborted: !!signal.aborted, isTrusted: event.isTrusted });
    };
    const listener = { signal, onAbort, timer: null };
    listeners.set(sequence, listener);
    if (signal) signalSequences.set(signal, sequence);
    signal?.addEventListener('abort', onAbort);
    if (!toolCancelObserverAttached && typeof modelContext?.addEventListener === 'function') {
      modelContext.addEventListener('toolcancel', onToolCancel);
      toolCancelObserverAttached = true;
    }
    append(sequence, 'execution-entered', { signalAborted: !!signal?.aborted });
    listener.timer = schedule(() => end(sequence), observationMs);
    listener.timer?.unref?.();
    return sequence;
  }

  function record(sequence, event, details) {
    if (!listeners.has(sequence)) return;
    const execution = executions[sequence - 1];
    execution.phase = event;
    if (typeof details?.transferId === 'string') execution.transferId = details.transferId;
    if (Number.isSafeInteger(details?.expiresAt)) execution.expiresAt = details.expiresAt;
    append(sequence, event, details);
  }

  function transfer(event, transferId, details = {}, signal) {
    const sequence = (signal && signalSequences.get(signal))
      || executions.find(execution => execution.transferId === transferId)?.sequence;
    if (!sequence || !listeners.has(sequence)) return;
    const execution = executions[sequence - 1];
    execution.transferId = transferId;
    if (Number.isSafeInteger(details.expiresAt)) execution.expiresAt = details.expiresAt;
    if (event === 'transfer-deleted' && details.present === false) execution.transferDeletedAt = now();
    append(sequence, event, { ...details, transferId });
  }

  return {
    begin, record, transfer,
    inspect: () => ({
      runId, observationMs, activeSignalObservers: listeners.size,
      toolCancelObserverAttached,
      toolCancelHandlerExposed: !!modelContext && 'ontoolcancel' in modelContext,
      executions: executions.map(execution => ({ ...execution })),
      events: events.map(event => ({ ...event })),
    }),
  };
}

// The test server replaces these values in the HTTP response only.
const SERVED_MODE = '__WEBMCP_TEST_MODE__';
const SERVED_SOURCES = '__WEBMCP_TEST_SOURCES__';
let pageProbe;
let pageObserver;
if (typeof document !== 'undefined') {
  const mode = SERVED_MODE;
  if (!['observe', 'rehearsal', 'actual-stop'].includes(mode)) throw new Error('Unconfigured test probe');
  const runId = crypto.randomUUID();
  pageObserver = createExportObserver({ runId, modelContext: document.modelContext });
  const panel = document.createElement('aside');
  panel.id = 'pre-id-stop-test';
  panel.setAttribute('aria-label', '転送ID返却前の検証専用表示');
  panel.style.cssText = 'position:fixed;top:12px;left:12px;right:12px;z-index:2147483647;'
    + 'background:white;color:black;border:2px solid black;padding:12px;'
    + 'font:16px/1.5 sans-serif;max-height:45vh;overflow:auto;';
  const cue = document.createElement('strong');
  cue.id = 'pre-id-stop-cue';
  cue.setAttribute('role', 'status');
  const details = document.createElement('pre');
  details.id = 'pre-id-stop-observation';
  details.style.cssText = 'white-space:pre-wrap;font:12px/1.4 monospace;margin:8px 0 0;';
  panel.append(cue, details);
  document.body.append(panel);
  const render = snapshot => {
    cue.textContent = preIdCue(snapshot);
    panel.dataset.holding = String(snapshot.records.some(record => record.phase === 'holding'));
    details.textContent = JSON.stringify(snapshot, null, 2);
  };
  const inspect = () => ({
    testOnly: true, probeVersion: 'observe-v1', runId, mode,
    holdMs: mode === 'observe' ? 0 : 10000,
    sourceHashes: SERVED_SOURCES,
    records: pageProbe?.inspect().records ?? [],
    observation: pageObserver.inspect(),
  });
  if (mode !== 'observe') {
    pageProbe = createPreIdStopProbe({ runId, mode, onChange: () => render(inspect()) });
  }
  render(inspect());
  await document.modelContext.registerTool({
    name: 'inspect-pre-id-stop-test',
    title: '転送ID返却前テストの観測',
    description: '検証専用。呼び出し、停止通知、転送登録・削除の時刻と観測期限を参照します。転送の読み取り、期限延長、解放は行いません。',
    annotations: { readOnlyHint: true, untrustedContentHint: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    execute: () => {
      const snapshot = inspect();
      render(snapshot);
      return snapshot;
    },
  });
}

export function beginExportObservation(signal) {
  if (!pageObserver) throw new Error('The browser observer is not initialized');
  return pageObserver.begin(signal);
}

export function markExportObservation(sequence, event, details) {
  pageObserver.record(sequence, event, details);
}

export function observeExportTransfer(event, transferId, details, signal) {
  pageObserver.transfer(event, transferId, details, signal);
}

export async function holdBeforeExportReturn(prepared, signal) {
  if (!pageProbe) throw new Error('The browser test probe is not initialized');
  await pageProbe.holdBeforeReturn(prepared, signal);
}
