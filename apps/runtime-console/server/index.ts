import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readConsoleConfig } from './config';
import { createConsoleApiHandler } from './handler';

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2'
};

function sendText(res: ServerResponse, statusCode: number, body: string): void {
  res.writeHead(statusCode, {
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'text/plain; charset=utf-8'
  });
  res.end(body);
}

function resolveStaticPath(distDir: string, pathname: string): string | null {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const safePath = normalize(decodedPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const filePath = resolve(join(distDir, safePath));
  if (filePath !== distDir && !filePath.startsWith(`${distDir}${sep}`)) {
    return null;
  }
  return filePath;
}

async function serveStaticFile(res: ServerResponse, filePath: string): Promise<boolean> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) return false;
    const contentType = contentTypes[extname(filePath)] ?? 'application/octet-stream';
    const isHtml = filePath.endsWith('.html');
    res.writeHead(200, {
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
      'Content-Length': fileStat.size,
      'Content-Type': contentType
    });
    createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

const config = readConsoleConfig();
const apiHandler = createConsoleApiHandler(config);

const currentDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const clientDistDir = resolve(
  process.env.CONSOLE_CLIENT_DIST_DIR ||
    (existsSync(join(currentDir, '../client'))
      ? join(currentDir, '../client')
      : resolve('dist/client'))
);

const server = createServer(async (req, res) => {
  try {
    const handled = await apiHandler(req, res);
    if (handled) return;

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const requestedPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const resolvedPath = resolveStaticPath(clientDistDir, requestedPath);

    if (!resolvedPath) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    if (existsSync(resolvedPath) && (await serveStaticFile(res, resolvedPath))) {
      return;
    }

    const indexPath = join(clientDistDir, 'index.html');
    if (existsSync(indexPath) && (await serveStaticFile(res, indexPath))) {
      return;
    }

    sendText(res, 404, 'Console client assets not built. Run pnpm build:runtime-console first.');
  } catch (error) {
    console.error('[runtime-console] Unhandled error:', error);
    if (!res.headersSent) {
      sendText(res, 500, 'Internal server error');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.listen(config.port, config.host, () => {
  console.log(
    `[runtime-console] Listening on http://${config.host}:${config.port} ` +
      `(coworkerd=${config.coworkerdApiUrl ? 'configured' : 'unset'}, ` +
      `readOnly=${config.readOnly}, auth=${Boolean(config.consoleAuthToken)})`
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      process.exit(0);
    });
  });
}
