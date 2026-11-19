import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { createExportObserver, createPreIdStopProbe, preIdCue } from './fixtures/webmcp-pre-id-stop-probe.js';
import { instrumentPrepareResponse, instrumentTransferResponse } from '../scripts/tools/web/serve-webmcp-pre-id-test.mjs';

const prepared = { transferId: 'transfer-test', expiresAt: 121000 };

function probeFixture(mode = 'rehearsal') {
  let time = 1000;
  let timer;
  const snapshots = [];
  const probe = createPreIdStopProbe({
    runId: 'test-run', mode,
    now: () => time,
    schedule: callback => { timer = callback; return 1; },
    unschedule: () => { timer = undefined; },
    onChange: snapshot => snapshots.push(snapshot),
  });
  return {
    ...probe,
    snapshots,
    advance: ms => { time += ms; },
    timeout: () => timer(),
    hasTimer: () => !!timer,
  };
}

test('cue is tied to an unresolved hold, then disappears before result continuation', async () => {
  for (const mode of ['rehearsal', 'actual-stop']) {
    const probe = probeFixture(mode);
    assert.match(preIdCue(probe.inspect()), /待機中/);
    let returned = false;
    const pending = probe.holdBeforeReturn(prepared).then(() => { returned = true; });
    await Promise.resolve();
    assert.equal(returned, false);
    assert.equal(probe.inspect().records[0].phase, 'holding');
    assert.equal(preIdCue(probe.inspect()), mode === 'actual-stop'
      ? '今すぐ停止' : '予行確認中：返却を保留しています（停止操作は不要）');
    probe.advance(10000);
    probe.timeout();
    assert.doesNotMatch(preIdCue(probe.inspect()), /今すぐ停止|保留しています/);
    await pending;
    assert.equal(returned, true);
    assert.equal(probe.inspect().records[0].exitReason, 'timeout');
  }
});

test('inspection cannot modify metadata, extend expiry, or finish the hold', async () => {
  const probe = probeFixture();
  const metadataOnly = { ...prepared, artifact: new Blob(['do not retain']) };
  const pending = probe.holdBeforeReturn(metadataOnly);
  const observed = probe.inspect();
  observed.records[0].phase = 'hold-ended';
  observed.records[0].expiresAt = 999999;
  probe.advance(10000);
  const again = probe.inspect();
  assert.equal(again.records[0].phase, 'holding');
  assert.equal(again.records[0].expiresAt, prepared.expiresAt);
  assert.equal('artifact' in again.records[0], false);
  assert.equal(probe.snapshots.length, 1);
  assert.equal(probe.hasTimer(), true);
  probe.timeout();
  await pending;
});

test('signal notification ends only the test hold; the original adapter still owns abort cleanup', async () => {
  const probe = probeFixture();
  const controller = new AbortController();
  const pending = probe.holdBeforeReturn(prepared, controller.signal);
  probe.advance(100);
  controller.abort(new Error('test abort'));
  await pending;
  const record = probe.inspect().records[0];
  assert.equal(record.exitReason, 'native-abort');
  assert.equal(record.abortAt, 1100);
  assert.equal(probe.hasTimer(), false);
  assert.throws(() => controller.signal.throwIfAborted(), /test abort/);
});

test('already aborted signal never publishes a stop cue', async () => {
  const probe = probeFixture('actual-stop');
  const controller = new AbortController();
  controller.abort();
  await probe.holdBeforeReturn(prepared, controller.signal);
  assert.equal(probe.snapshots.length, 1);
  assert.equal(probe.snapshots[0].records[0].phase, 'hold-ended');
  assert.equal(probe.hasTimer(), false);
});

test('overlapping invocations cannot overwrite the transfer being tracked', async () => {
  const probe = probeFixture();
  const pending = probe.holdBeforeReturn(prepared);
  await assert.rejects(probe.holdBeforeReturn({ ...prepared, transferId: 'other' }), /already holding/);
  assert.equal(probe.inspect().records.length, 1);
  assert.equal(probe.inspect().records[0].transferId, prepared.transferId);
  probe.timeout();
  await pending;
});

test('observation injection adds no await or hold and rejects uncertain checkpoints', async () => {
  const source = await readFile(new URL('../web/modules/webmcp/tools/prepare-scanforge-export.js', import.meta.url), 'utf8');
  const result = instrumentPrepareResponse(source);
  assert.equal((result.match(/\bawait\b/g) ?? []).length, (source.match(/\bawait\b/g) ?? []).length);
  assert.doesNotMatch(result, /holdBeforeExportReturn|setTimeout/);
  assert.match(instrumentPrepareResponse(source, { mode: 'rehearsal' }), /await holdBeforeExportReturn/);
  assert.match(instrumentPrepareResponse(source, { mode: 'actual-stop' }), /await holdBeforeExportReturn/);
  assert.throws(() => instrumentPrepareResponse(source.replace('    return prepared;', '    return null;')), /refusing/);
  assert.throws(() => instrumentPrepareResponse(source + source), /refusing/);
  assert.throws(() => instrumentPrepareResponse(result), /refusing/);
  assert.throws(() => instrumentPrepareResponse(source, { mode: 'unknown' }), /Invalid/);
});

function observationFixture() {
  let time = 1000;
  let nextTimer = 0;
  const timers = new Map();
  const schedule = (callback, ms) => {
    timers.set(++nextTimer, { at: time + ms, callback });
    return nextTimer;
  };
  const unschedule = timer => timers.delete(timer);
  class Context extends EventTarget {
    ontoolcancel = null;
    listenerCount = 0;
    addEventListener(...args) { this.listenerCount += 1; super.addEventListener(...args); }
    removeEventListener(...args) { this.listenerCount -= 1; super.removeEventListener(...args); }
  }
  const modelContext = new Context();
  const observer = createExportObserver({
    runId: 'observation-test', now: () => time, monotonicNow: () => time - 1000,
    schedule, unschedule, modelContext,
  });
  return {
    observer, modelContext, schedule, unschedule,
    now: () => time,
    pendingTimers: () => timers.size,
    advance(ms) {
      const target = time + ms;
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].callback();
      }
      time = target;
    },
  };
}

async function adapterFixture(fixture, {
  mode = 'observe', prepare = async () => prepared, release = () => true,
} = {}) {
  const source = await readFile(new URL('../web/modules/webmcp/tools/prepare-scanforge-export.js', import.meta.url), 'utf8');
  const instrumented = instrumentPrepareResponse(source, { mode });
  const body = instrumented.slice(instrumented.indexOf('const FAILURE_MESSAGES'))
    .replace('export async function executePrepareScanForgeExport', 'async function executePrepareScanForgeExport');
  let markHolding;
  const holdingReady = new Promise(resolve => { markHolding = resolve; });
  const hold = createPreIdStopProbe({
    runId: 'held-test', mode: mode === 'observe' ? 'rehearsal' : mode,
    now: fixture.now, schedule: fixture.schedule, unschedule: fixture.unschedule,
    onChange: snapshot => {
      if (snapshot.records.some(record => record.phase === 'holding')) markHolding();
    },
  });
  const execute = new Script(`${body}\nexecutePrepareScanForgeExport;`).runInNewContext({
    validatePrepareExportInput: input => ({ valid: input.valid !== false, kind: 'generated-code' }),
    prepareScanForgeExport: prepare,
    releaseScanForgeExport: release,
    beginExportObservation: fixture.observer.begin,
    markExportObservation: fixture.observer.record,
    observeExportTransfer: fixture.observer.transfer,
    holdBeforeExportReturn: hold.holdBeforeReturn,
  });
  return { execute, hold, holdingReady };
}

test('no-hold adapter returns the identical result while observation remains active', async () => {
  const fixture = observationFixture();
  const controller = new AbortController();
  const { execute } = await adapterFixture(fixture, {
    prepare: async (_input, signal) => {
      assert.equal(signal, controller.signal);
      return prepared;
    },
  });
  const result = await execute({}, { signal: controller.signal });
  assert.equal(result, prepared);
  assert.equal(fixture.now(), 1000);
  const snapshot = fixture.observer.inspect();
  assert.equal(snapshot.activeSignalObservers, 1);
  assert.equal(snapshot.executions[0].phase, 'execution-returning');
  assert.deepEqual(snapshot.events.map(event => event.event), [
    'execution-entered', 'export-prepared', 'execution-returning',
  ]);
  assert.doesNotMatch(preIdCue({ mode: 'observe', records: [] }), /今すぐ停止/);
});

test('mock abort after return is retained until the observation deadline, then listeners detach', async () => {
  const fixture = observationFixture();
  const controller = new AbortController();
  const { execute } = await adapterFixture(fixture);
  await execute({}, { signal: controller.signal });
  fixture.advance(20000);
  controller.abort(new Error('simulated late notification'));
  const during = fixture.observer.inspect();
  assert.equal(during.executions[0].abortAt, 21000);
  assert.equal(during.events.at(-1).event, 'signal-abort');
  assert.equal(during.executions[0].phase, 'execution-returning');
  fixture.advance(160000);
  const ended = fixture.observer.inspect();
  assert.equal(ended.executions[0].signalAbortedAtEnd, true);
  assert.equal(ended.events.at(-1).event, 'observation-ended');
  assert.equal(ended.activeSignalObservers, 0);
  assert.equal(ended.toolCancelObserverAttached, false);
  assert.equal(fixture.modelContext.listenerCount, 0);
  assert.equal(fixture.pendingTimers(), 0);
});

test('mock abort after a hold ends is observed by the independent observer', async () => {
  const fixture = observationFixture();
  const controller = new AbortController();
  const { execute, hold, holdingReady } = await adapterFixture(fixture, { mode: 'rehearsal' });
  const pending = execute({}, { signal: controller.signal });
  await holdingReady;
  assert.equal(hold.inspect().records[0].phase, 'holding');
  fixture.advance(10000);
  await pending;
  controller.abort();
  assert.equal(hold.inspect().records[0].abortAt, null);
  assert.equal(fixture.observer.inspect().executions[0].abortAt, 11000);
});

test('already-aborted calls preserve the reason and are not mislabeled as newly received abort events', async () => {
  const fixture = observationFixture();
  const controller = new AbortController();
  const reason = { test: 'exact reason identity' };
  controller.abort(reason);
  const { execute } = await adapterFixture(fixture, { prepare: () => assert.fail('prepare must not run') });
  await assert.rejects(execute({}, { signal: controller.signal }), error => error === reason);
  const snapshot = fixture.observer.inspect();
  assert.equal(snapshot.executions[0].signalAbortedAtEntry, true);
  assert.equal(snapshot.events.some(event => event.event === 'signal-abort'), false);
  assert.equal(snapshot.events.at(-1).event, 'execution-throwing');
});

test('absent signals and product failure results remain observable without adding a failure', async () => {
  const fixture = observationFixture();
  const { execute } = await adapterFixture(fixture, { prepare: async () => { throw new Error('prepare failed'); } });
  const failed = await execute({});
  assert.equal(failed.status, 'export-prepare-failed');
  const invalid = await execute({ valid: false });
  assert.equal(invalid.status, 'invalid-input');
  const snapshot = fixture.observer.inspect();
  assert.equal(snapshot.executions.length, 2);
  assert.ok(snapshot.executions.every(execution => !execution.signalPresent));
  assert.equal(snapshot.events.filter(event => event.event === 'execution-returning').length, 2);
});

test('snapshots retain only scalar metadata, cannot mutate evidence, and never extend the deadline', () => {
  const fixture = observationFixture();
  const sequence = fixture.observer.begin();
  const details = { ...prepared, artifact: new Blob(['not retained']), status: 'export-prepared' };
  fixture.observer.record(sequence, 'export-prepared', details);
  const first = fixture.observer.inspect();
  first.executions[0].expiresAt = 999999;
  first.events[0].event = 'changed';
  fixture.advance(170000);
  fixture.observer.inspect();
  fixture.advance(10000);
  const last = fixture.observer.inspect();
  assert.equal(last.executions[0].expiresAt, prepared.expiresAt);
  assert.equal(last.executions[0].observationEndedAt, 181000);
  assert.equal(last.events[0].event, 'execution-entered');
  assert.ok(last.events.every(event => Object.values(event).every(value => value === null || typeof value !== 'object')));
  assert.equal(JSON.stringify(last).includes('artifact'), false);
});

test('notifications after observation ends are not recorded and the end is explicit', () => {
  const fixture = observationFixture();
  const controller = new AbortController();
  fixture.observer.begin(controller.signal);
  fixture.advance(180000);
  const before = fixture.observer.inspect();
  controller.abort();
  fixture.modelContext.dispatchEvent(Object.assign(new Event('toolcancel'), { toolName: 'prepare-scanforge-export' }));
  assert.deepEqual(fixture.observer.inspect(), before);
  assert.equal(before.events.at(-1).event, 'observation-ended');
});

test('toolcancel records are supplemental and never assert a native invocation ID', () => {
  const fixture = observationFixture();
  fixture.observer.begin(new AbortController().signal);
  fixture.observer.begin(new AbortController().signal);
  fixture.modelContext.dispatchEvent(Object.assign(new Event('toolcancel'), { toolName: 'prepare-scanforge-export' }));
  const event = fixture.observer.inspect().events.at(-1);
  assert.equal(event.callSequence, null);
  assert.equal(event.candidateCount, 2);
  assert.equal(event.candidateSequence, null);
  assert.equal(event.correlation, 'tool-name-only');
  assert.equal(event.isTrusted, false);
});

async function transferFixture(fixture) {
  const source = await readFile(new URL('../web/modules/webmcp/export-transfer.js', import.meta.url), 'utf8');
  const instrumented = instrumentTransferResponse(source);
  const body = instrumented.slice(instrumented.indexOf('const EXPORT_KINDS'))
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ')
    .replace('export { EXPORT_KINDS, MAX_EXPORT_CHUNK_BYTES };', '');
  let id = 0;
  const artifact = () => ({
    fileName: 'scanforge-normal-qr-code-test.svg', format: 'svg', mimeType: 'image/svg+xml',
    blob: new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>']), generationId: 'generation-test',
  });
  return new Script(`${body}\n({ prepareScanForgeExport, releaseScanForgeExport });`).runInNewContext({
    defaultDownloadBlob: () => assert.fail('no download in observation'),
    generateId: () => String(++id),
    createHistoryJsonArtifact: artifact, createCurrentPreviewArtifact: artifact,
    EXPORT_IDLE_TIMEOUT_MS: 120000, Blob, crypto: webcrypto,
    Date: class extends Date { static now() { return fixture.now(); } },
    setTimeout: fixture.schedule, clearTimeout: fixture.unschedule,
    observeExportTransfer: fixture.observer.transfer,
  });
}

test('expiry records the real map deletion and inspection cannot release or renew the transfer', async () => {
  const fixture = observationFixture();
  const transfer = await transferFixture(fixture);
  const controller = new AbortController();
  const { execute } = await adapterFixture(fixture, {
    prepare: transfer.prepareScanForgeExport, release: transfer.releaseScanForgeExport,
  });
  const result = await execute({}, { signal: controller.signal });
  fixture.observer.inspect();
  fixture.advance(119999);
  assert.equal(fixture.observer.inspect().executions[0].transferDeletedAt, null);
  fixture.advance(1);
  const snapshot = fixture.observer.inspect();
  assert.deepEqual(snapshot.events.slice(-3).map(event => event.event), ['expiry-fired', 'release-entered', 'transfer-deleted']);
  assert.equal(snapshot.events.at(-1).present, false);
  assert.equal(snapshot.events.at(-1).entryCount, 0);
  assert.equal(snapshot.executions[0].transferDeletedAt, result.expiresAt);
  assert.equal(transfer.releaseScanForgeExport(result.transferId), false);
  assert.equal(fixture.observer.inspect().events.filter(event => event.event === 'transfer-deleted').length, 1);
});

test('a mock abort before adapter return preserves the rejection and observes actual product cleanup', async () => {
  const fixture = observationFixture();
  const transfer = await transferFixture(fixture);
  const controller = new AbortController();
  const reason = new Error('simulated cancellation');
  const { execute } = await adapterFixture(fixture, {
    prepare: async (input, signal) => {
      const result = await transfer.prepareScanForgeExport(input, signal);
      controller.abort(reason);
      return result;
    },
    release: transfer.releaseScanForgeExport,
  });
  await assert.rejects(execute({}, { signal: controller.signal }), error => error === reason);
  const snapshot = fixture.observer.inspect();
  assert.ok(snapshot.events.some(event => event.event === 'abort-cleanup-requested'));
  assert.equal(snapshot.events.filter(event => event.event === 'transfer-deleted').length, 1);
  assert.equal(snapshot.events.at(-1).event, 'execution-throwing');
  fixture.advance(120000);
  assert.equal(fixture.observer.inspect().events.some(event => event.event === 'expiry-fired'), false);
});

test('transfer instrumentation refuses missing, duplicated, or already instrumented anchors', async () => {
  const source = await readFile(new URL('../web/modules/webmcp/export-transfer.js', import.meta.url), 'utf8');
  assert.throws(() => instrumentTransferResponse(source.replace('      preparedExports.delete(kind);', '')), /refusing/);
  assert.throws(() => instrumentTransferResponse(source + source), /refusing/);
  assert.throws(() => instrumentTransferResponse(instrumentTransferResponse(source)), /refusing/);
});
