import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const mainPort = Number(process.env.UI_FIXTURE_PORT || 4323);
const crossPort = Number(process.env.UI_FIXTURE_CROSS_PORT || 4322);

function server(port) {
  return http.createServer((request, response) => {
    const pathname = new URL(request.url || '/', `http://127.0.0.1:${port}`).pathname;
    if (pathname === '/download.txt') {
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.setHeader('Content-Disposition', 'attachment; filename="lantern-demo.txt"');
      response.end('Lantern fixture download\n');
      return;
    }
    const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const target = path.resolve(root, file);
    if (!target.startsWith(`${path.resolve(root)}${path.sep}`) || !fs.existsSync(target)) {
      response.statusCode = 404;
      response.end('not found');
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(fs.readFileSync(target));
  });
}

const main = server(mainPort);
const cross = server(crossPort);
await Promise.all([
  new Promise((resolve) => main.listen(mainPort, '127.0.0.1', resolve)),
  new Promise((resolve) => cross.listen(crossPort, '127.0.0.1', resolve)),
]);
process.stdout.write(
  `UI fixture ready:\nmain=http://127.0.0.1:${mainPort}/\ncross=http://127.0.0.1:${crossPort}/\n`,
);
