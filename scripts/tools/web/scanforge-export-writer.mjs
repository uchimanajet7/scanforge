import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const writerPath = fileURLToPath(new URL('./scanforge-export-writer-process.mjs', import.meta.url));

// 保存の所有者を受信実行から分離する。受信実行の強制終了時にも削除できる。
export function createExportWriter() {
  const child = fork(writerPath, [], {
    detached: true,
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let pending = null;
  let ended = false;
  let expectedExit = false;
  let rejectFailure;
  const failure = new Promise((_, reject) => { rejectFailure = reject; });
  // guard()を待っていない瞬間の終了も、未処理のrejectにはしない。
  failure.catch(() => {});
  const fail = error => {
    pending?.reject(error);
    pending = null;
    rejectFailure(error);
  };
  child.on('error', fail);
  child.on('message', message => {
    const current = pending;
    pending = null;
    if (message.ok) current?.resolve(message.result);
    else current?.reject(new Error(message.error));
  });
  const closed = new Promise(resolveClosed => {
    child.once('close', (code, signal) => {
      ended = true;
      if (!expectedExit || pending) fail(new Error(`成果物の保存プロセスが終了しました (${signal || code})`));
      resolveClosed();
    });
  });
  function request(type, data = {}) {
    if (ended || !child.connected) return Promise.reject(new Error('成果物の保存プロセスに接続できません'));
    if (pending) return Promise.reject(new Error('成果物の保存要求が重複しました'));
    return new Promise((resolveRequest, reject) => {
      pending = { resolve: resolveRequest, reject };
      child.send({ type, ...data }, error => { if (error) fail(error); });
    });
  }
  return {
    initialize: (outputDirectory, fileName) => request('initialize', { outputDirectory, fileName }),
    append: bytes => request('append', { bytes }),
    finish: () => request('finish'),
    guard: operation => Promise.race([operation, failure]),
    async commit() {
      expectedExit = true;
      const result = await request('commit');
      await closed;
      return result;
    },
    async cancel() {
      if (!ended) {
        expectedExit = true;
        try { await request('abort'); } finally { await closed; }
      }
    },
  };
}

