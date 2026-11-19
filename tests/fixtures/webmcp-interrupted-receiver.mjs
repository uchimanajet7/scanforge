import { createHash } from 'node:crypto';
import { receiveScanForgeExport } from '../../scripts/tools/web/receive-scanforge-export.mjs';

const bytes = Buffer.from(`<svg width="1" height="1"><!--${'x'.repeat(600000)}--></svg>`);
const manifest = {
  ok: true, status: 'export-prepared', transferId: 'transfer-interrupted',
  kind: 'generated-code', generationId: 'generation-interrupted',
  artifact: {
    fileName: 'interrupted.svg', format: 'svg', mimeType: 'image/svg+xml',
    byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    width: 1, height: 1,
  },
};
// IPCを維持し、読み取り待ちの受信実行をテスト側からSIGKILLする。
process.on('message', () => {});
await receiveScanForgeExport({
  kind: manifest.kind, generationId: manifest.generationId, outputDirectory: process.argv[2],
  async callTool(name, input) {
    if (name === 'prepare-scanforge-export') return JSON.stringify(manifest);
    if (name === 'read-scanforge-export' && input.offset === 0) {
      return JSON.stringify({
        ok: true, status: 'export-chunk', transferId: manifest.transferId,
        kind: manifest.kind, generationId: manifest.generationId,
        offset: 0, nextOffset: input.maxBytes, eof: false,
        base64: bytes.subarray(0, input.maxBytes).toString('base64'),
      });
    }
    if (name === 'read-scanforge-export') {
      process.send({ offset: input.offset });
      return new Promise(() => {});
    }
    throw new Error('強制終了後に受信側のfinallyは実行されない');
  },
});
