import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadHeadlessSettings, runHeadlessTool } from '../../cli/headless.mjs';

describe('headless settings', () => {
  const originalXdg = process.env.XDG_CONFIG_HOME;
  let tmp = '';
  let home = '';

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-headless-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-headless-home-'));
    process.env.XDG_CONFIG_HOME = home;
    const modelsDir = path.join(home, 'lantern-harness');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(
      path.join(modelsDir, 'models.json'),
      JSON.stringify({
        activeId: 'p1',
        reasoningEffort: 'high',
        providers: [
          {
            id: 'p1',
            name: 't',
            baseURL: 'https://api.example.com/v1',
            model: 'demo-model',
            apiKey: 'sk-test',
          },
        ],
      }),
    );
  });

  after(() => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    for (const d of [tmp, home]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('loadHeadlessSettings reads provider', () => {
    const s = loadHeadlessSettings(tmp);
    assert.equal(s.model, 'demo-model');
    assert.equal(s.baseURL, 'https://api.example.com/v1');
    assert.equal(s.apiKey, 'sk-test');
  });

  it('loadHeadlessSettings accepts Ollama without a key and uses the /v1 chat base', () => {
    const modelsDir = path.join(home, 'lantern-harness');
    fs.writeFileSync(
      path.join(modelsDir, 'models.json'),
      JSON.stringify({
        activeId: 'p_ollama',
        providers: [
          {
            id: 'p_ollama',
            name: 'Ollama',
            providerType: 'ollama',
            baseURL: 'http://127.0.0.1:11434',
            model: 'qwen3:8b',
          },
        ],
      }),
    );
    const s = loadHeadlessSettings(tmp);
    assert.equal(s.model, 'qwen3:8b');
    assert.equal(s.providerType, 'ollama');
    assert.equal(s.baseURL, 'http://127.0.0.1:11434/v1');
    assert.equal(s.apiKey, '');
  });
});

describe('headless Lantern 领域工具权限', () => {
  it('按 toolProfile 与 access 开放读取和写入，并复用本地领域 API', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-headless-tools-'));
    const calls: Array<{ method: string; body: any }> = [];
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        calls.push({ method: request.method || 'GET', body });
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            ok: true,
            items: request.method === 'GET' ? [{ id: 'todo-1', title: '回归测试' }] : [],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务没有端口');
    const apiBase = `http://127.0.0.1:${address.port}`;
    try {
      const fsRead = await runHeadlessTool(
        workspace,
        'lantern_domain_read',
        JSON.stringify({ resource: 'todos' }),
        { toolProfile: 'fs-readonly', access: 'readwrite', lanternApiBase: apiBase },
      );
      assert.match(fsRead, /disabled by tool profile/);

      const readonly = await runHeadlessTool(
        workspace,
        'lantern_domain_read',
        JSON.stringify({ resource: 'todos' }),
        { toolProfile: 'lantern-readonly', access: 'readonly', lanternApiBase: apiBase },
      );
      assert.match(readonly, /todo-1/);

      const blockedWrite = await runHeadlessTool(
        workspace,
        'lantern_domain_write',
        JSON.stringify({ resource: 'todos', operation: 'create', item: { title: 'x' } }),
        { toolProfile: 'lantern-readonly', access: 'readonly', lanternApiBase: apiBase },
      );
      assert.match(blockedWrite, /requires toolProfile=lantern/);

      const written = await runHeadlessTool(
        workspace,
        'lantern_domain_write',
        JSON.stringify({
          resource: 'todos',
          operation: 'create',
          item: { title: '补齐回归测试' },
        }),
        { toolProfile: 'lantern', access: 'readwrite', lanternApiBase: apiBase },
      );
      assert.match(written, /"ok":true/);
      assert.equal(calls.at(-1)?.method, 'POST');
      assert.equal(calls.at(-1)?.body.items[0].title, '补齐回归测试');
      assert.equal(calls.at(-1)?.body.mode, 'ai');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
