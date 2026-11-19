import {
  closeSync, fsyncSync, linkSync, mkdtempSync, openSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPORT_IDLE_TIMEOUT_MS } from '../../../web/modules/webmcp/transfer-policy.js';

const writerPath = fileURLToPath(import.meta.url);
const allowedRoot = resolve(dirname(writerPath), '../../../_local/_ai-agent/tmp');

function runWriter() {
  let directory;
  let partialPath;
  let finalPath;
  let descriptor = null;
  let committed = false;
  let stopping = false;
  let idleTimer;

  function closeFile() {
    if (descriptor !== null) {
      closeSync(descriptor);
      descriptor = null;
    }
  }
  function cleanup() {
    closeFile();
    if (partialPath) {
      try { unlinkSync(partialPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (directory && !committed) rmdirSync(directory);
  }
  function stop(message) {
    if (stopping) return;
    stopping = true;
    clearTimeout(idleTimer);
    try { cleanup(); } catch (error) { message = { ok: false, error: error.message }; }
    const exit = () => process.exit(message?.ok === false ? 1 : 0);
    if (message && process.connected) process.send(message, exit);
    else exit();
  }
  function renew() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop({ ok: false, error: '成果物の受信が120秒間進まなかったため、不完全ファイルを削除しました' }), EXPORT_IDLE_TIMEOUT_MS);
  }
  process.on('disconnect', () => stop());
  process.on('SIGTERM', () => stop());
  process.on('SIGINT', () => stop());
  process.on('message', message => {
    if (stopping) return;
    try {
      renew();
      let result;
      switch (message.type) {
        case 'initialize': {
          if (directory) throw new Error('保存先は初期化済みです');
          const output = realpathSync(message.outputDirectory);
          const childPath = relative(allowedRoot, output);
          if (childPath === '..' || childPath.startsWith(`..${sep}`) || isAbsolute(childPath)) throw new Error('保存先が許可領域外です');
          if (typeof message.fileName !== 'string' || !message.fileName || /[\\/:\x00-\x1f\x7f]/.test(message.fileName)) throw new Error('成果物のファイル名が不正です');
          directory = mkdtempSync(join(output, 'scanforge-export-'));
          finalPath = join(directory, message.fileName);
          partialPath = `${finalPath}.part`;
          descriptor = openSync(partialPath, 'wx', 0o600);
          result = { directory, path: partialPath };
          break;
        }
        case 'append':
          if (descriptor === null || !Buffer.isBuffer(message.bytes) || message.bytes.length > 262144) throw new Error('保存チャンクが不正です');
          writeFileSync(descriptor, message.bytes);
          break;
        case 'finish':
          if (descriptor === null) throw new Error('保存ファイルが開かれていません');
          fsyncSync(descriptor);
          closeFile();
          break;
        case 'commit':
          if (!partialPath || descriptor !== null) throw new Error('保存ファイルが完成していません');
          // 検証済みinodeを完成名で公開する。既存の完成名は上書きしない。
          linkSync(partialPath, finalPath);
          committed = true;
          stop({ ok: true, result: { path: finalPath } });
          return;
        case 'abort':
          stop({ ok: true });
          return;
        default:
          throw new Error('未知の保存要求です');
      }
      process.send({ ok: true, result }, error => { if (error) stop(); });
    } catch (error) {
      stop({ ok: false, error: error.message });
    }
  });
  renew();
}

runWriter();
