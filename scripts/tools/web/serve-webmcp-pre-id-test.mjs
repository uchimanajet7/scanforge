import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WEB_ROOT = resolve(PROJECT_ROOT, 'web');
const ADAPTER_PATH = '/modules/webmcp/tools/prepare-scanforge-export.js';
const TRANSFER_PATH = '/modules/webmcp/export-transfer.js';
const PROBE_PATH = '/__test__/webmcp-pre-id-stop-probe.js';
const MODES = ['observe', 'rehearsal', 'actual-stop'];
const MARKER = '// WebMCP test-only response instrumentation\n';
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) {
    throw new Error('Source changed; refusing an uncertain checkpoint');
  }
  return source.replace(anchor, () => replacement);
}

function requireUninstrumented(source) {
  if (source.includes(MARKER) || source.includes('holdBeforeExportReturn')) {
    throw new Error('Already instrumented; refusing an uncertain checkpoint');
  }
}

export function instrumentPrepareResponse(source, { mode = 'observe' } = {}) {
  if (!MODES.includes(mode)) throw new Error('Invalid observation mode');
  requireUninstrumented(source);
  const entry = 'export async function executePrepareScanForgeExport(input, options = {}) {\n';
  let result = replaceOnce(source, entry, entry
    + '  const __probeCall = beginExportObservation(options?.signal);\n  try {\n');
  result = replaceOnce(result, '    }, signal);\n', '    }, signal);\n'
    + "    markExportObservation(__probeCall, 'export-prepared', { transferId: prepared.transferId, expiresAt: prepared.expiresAt });\n"
    + (mode === 'observe' ? '' : '    await holdBeforeExportReturn(prepared, signal);\n'));
  const returns = [
    ["    return failure('invalid-input');", "{ status: 'invalid-input' }"],
    ['    return prepared;', '{ status: prepared.status }'],
    ['      return failure(error.code);', '{ status: error.code }'],
    ["    return failure('export-prepare-failed');", "{ status: 'export-prepare-failed' }"],
  ];
  for (const [statement, details] of returns) {
    result = replaceOnce(result, statement,
      `    markExportObservation(__probeCall, 'execution-returning', ${details});\n${statement}`);
  }
  result = replaceOnce(result, '  } catch (error) {\n', '  } catch (error) {\n'
    + "    markExportObservation(__probeCall, 'execution-caught', { signalAborted: !!signal?.aborted, errorType: typeof error });\n");
  result = replaceOnce(result, '        releaseScanForgeExport(prepared.transferId);',
    "        observeExportTransfer('abort-cleanup-requested', prepared.transferId);\n"
    + '        releaseScanForgeExport(prepared.transferId);');
  const tail = "    return failure('export-prepare-failed');\n  }\n}\n";
  result = replaceOnce(result, tail, tail.slice(0, -2)
    + "  } catch (__probeError) {\n"
    + "    markExportObservation(__probeCall, 'execution-throwing', { errorType: typeof __probeError });\n"
    + '    throw __probeError;\n  }\n}\n');
  const names = ['beginExportObservation', 'markExportObservation', 'observeExportTransfer'];
  if (mode !== 'observe') names.push('holdBeforeExportReturn');
  return MARKER + `import { ${names.join(', ')} } from '${PROBE_PATH}';\n` + result;
}

export function instrumentTransferResponse(source) {
  requireUninstrumented(source);
  let result = replaceOnce(source,
    '  record.expiryTimer = setTimeout(() => releaseScanForgeExport(transferId), EXPORT_IDLE_TIMEOUT_MS);',
    '  record.expiryTimer = setTimeout(() => {\n'
    + "    observeExportTransfer('expiry-fired', transferId);\n"
    + '    releaseScanForgeExport(transferId);\n  }, EXPORT_IDLE_TIMEOUT_MS);\n'
    + "  observeExportTransfer('expiry-armed', transferId, { expiresAt: record.expiresAt });");
  result = replaceOnce(result, '  preparedExports.set(kind, record);',
    '  preparedExports.set(kind, record);\n'
    + "  observeExportTransfer('transfer-created', record.transferId, { kind, present: preparedExports.has(kind), entryCount: preparedExports.size }, signal);");
  result = replaceOnce(result, '      preparedExports.delete(kind);',
    '      preparedExports.delete(kind);\n'
    + "      observeExportTransfer('transfer-deleted', transferId, { kind, present: preparedExports.has(kind), entryCount: preparedExports.size });");
  result = replaceOnce(result, 'export function releaseScanForgeExport(transferId) {\n',
    'export function releaseScanForgeExport(transferId) {\n'
    + "  observeExportTransfer('release-entered', transferId);\n");
  result = replaceOnce(result, '  if (previous) releaseScanForgeExport(previous.transferId);',
    '  if (previous) {\n'
    + "    observeExportTransfer('replacement-release-requested', previous.transferId);\n"
    + '    releaseScanForgeExport(previous.transferId);\n  }');
  result = replaceOnce(result, '      if (Date.now() >= record.expiresAt) {\n',
    '      if (Date.now() >= record.expiresAt) {\n'
    + "        observeExportTransfer('expired-on-access', transferId);\n");
  return MARKER + `import { observeExportTransfer } from '${PROBE_PATH}';\n` + result;
}

function withinWebRoot(path) {
  const child = relative(WEB_ROOT, path);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export async function startPreIdTestServer({ port = 0, mode = 'observe' } = {}) {
  // Read and check once before listening. No source file is written.
  const adapterSource = await readFile(WEB_ROOT + ADAPTER_PATH, 'utf8');
  const transferSource = await readFile(WEB_ROOT + TRANSFER_PATH, 'utf8');
  const probeSource = await readFile(resolve(PROJECT_ROOT, 'tests/fixtures/webmcp-pre-id-stop-probe.js'), 'utf8');
  const adapter = instrumentPrepareResponse(adapterSource, { mode });
  const transfer = instrumentTransferResponse(transferSource);
  const hash = source => createHash('sha256').update(source).digest('hex');
  const sourceHashes = {
    adapter: hash(adapterSource), transfer: hash(transferSource), probe: hash(probeSource),
    servedAdapter: hash(adapter), servedTransfer: hash(transfer),
  };
  const configuredProbe = replaceOnce(probeSource, "'__WEBMCP_TEST_MODE__'", JSON.stringify(mode));
  const probe = replaceOnce(configuredProbe, "'__WEBMCP_TEST_SOURCES__'", JSON.stringify(sourceHashes));
  const instrumented = new Map([[ADAPTER_PATH, adapter], [TRANSFER_PATH, transfer], [PROBE_PATH, probe]]);
  const server = createServer(async (request, response) => {
    try {
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(405).end();
        return;
      }
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      let body;
      let extension;
      if (instrumented.has(pathname)) {
        body = instrumented.get(pathname);
        extension = '.js';
      } else {
        let path = resolve(WEB_ROOT, `.${pathname}`);
        if (!withinWebRoot(path)) throw new Error('Outside web root');
        if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
        path = await realpath(path);
        if (!withinWebRoot(path)) throw new Error('Outside web root');
        body = await readFile(path);
        extension = extname(path);
      }
      response.writeHead(200, {
        'Content-Type': MIME_TYPES[extension] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404).end('Not found');
    }
  });
  await new Promise((resolveReady, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveReady);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? 'observe';
  const server = await startPreIdTestServer({ mode });
  console.log(JSON.stringify({
    testOnly: true,
    mode,
    url: `http://127.0.0.1:${server.address().port}/`,
    pid: process.pid,
  }));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
}
