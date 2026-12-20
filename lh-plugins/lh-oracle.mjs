import fs from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../builtin/session/space-context.mjs';
import {
  decideApproval,
  getApproval,
  listOracleAudit,
  readApprovalRecord,
} from '../builtin/oracle/approval-service.mjs';
import {
  previewOracleProviderConfig,
  readOracleProviderConfig,
  writeOracleProviderConfig,
} from '../builtin/oracle/config-store.mjs';
import { createOracleEvidenceStore } from '../builtin/oracle/evidence.mjs';
import {
  applyFixturePlan,
  cleanupFixture,
  listFixtureLedgers,
  previewFixturePlan,
  readFixtureLedger,
} from '../builtin/oracle/fixture-service.mjs';
import { createOracleService } from '../builtin/oracle/service.mjs';
import { guardCredentialExecution } from './credential-governance/service.mjs';

const PREFIX = '/__tb_oracle';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  );
  res.end(html);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const RISK_LABELS = {
  production_write: '生产环境写入',
  cross_system_write: '跨系统修改',
  irreversible: '不可逆操作',
};

const APPROVAL_STATUS_LABELS = {
  pending: '等待人工确认',
  approved: '已批准，可在有效期内使用一次',
  rejected: '已拒绝',
  expired: '已过期',
  used: '已使用',
};

function approvalHtml(record) {
  const risks = (record.risks || [])
    .map((risk) => `<span class="risk">${escapeHtml(RISK_LABELS[risk] || risk)}</span>`)
    .join('');
  const rows = (record.summary?.rows || [])
    .map(
      (row) =>
        `<li><code>${escapeHtml(row.table)}</code><span>${escapeHtml(
          JSON.stringify(row.key),
        )}</span></li>`,
    )
    .join('');
  const pending = record.status === 'pending';
  const token = JSON.stringify(record.pageToken || '').replaceAll('<', '\\u003c');
  const statusLabel = APPROVAL_STATUS_LABELS[record.status] || record.status;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Lantern 高风险写入审批</title>
  <style>
    :root{color-scheme:light dark;--page:#f3f5f8;--surface:#fff;--border:#d7dde6;--text:#18202b;--muted:#657080;--accent:#2563eb;--danger:#b42318;--danger-bg:#fff1f0;--ok:#067647;--ok-bg:#ecfdf3;--ring:rgba(37,99,235,.28)}
    @media(prefers-color-scheme:dark){:root{--page:#11151c;--surface:#1a2029;--border:#303947;--text:#eef2f7;--muted:#9aa6b6;--accent:#5b8cff;--danger:#ff7b72;--danger-bg:#3a1d1d;--ok:#6ce9a6;--ok-bg:#153729;--ring:rgba(91,140,255,.34)}}
    *{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
    main{max-width:760px;margin:0 auto;padding:32px 20px 56px}.eyebrow{margin:0 0 6px;color:var(--muted);font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase}
    h1{margin:0;font-size:24px;line-height:1.25}.lead{margin:8px 0 22px;color:var(--muted)}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:20px;box-shadow:0 8px 28px rgba(15,23,42,.06)}
    .status{display:inline-flex;align-items:center;min-height:28px;padding:3px 10px;border-radius:999px;background:var(--danger-bg);color:var(--danger);font-weight:600}
    .status[data-state="approved"]{background:var(--ok-bg);color:var(--ok)}.risks{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0 4px}
    .risk{padding:4px 9px;border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);border-radius:999px;color:var(--danger);font-weight:600}
    dl{display:grid;grid-template-columns:minmax(120px,180px) minmax(0,1fr);gap:10px 16px;margin:18px 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
    ul{display:grid;gap:8px;margin:10px 0 0;padding:0;list-style:none}li{display:flex;flex-wrap:wrap;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:10px}code{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
    .notice{margin:18px 0;padding:12px 14px;border:1px solid var(--border);border-radius:10px;color:var(--muted)}
    .confirm{display:flex;gap:10px;align-items:flex-start;margin:16px 0}.confirm input{width:18px;height:18px;margin-top:2px;accent-color:var(--accent)}
    .actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.btn{min-height:42px;padding:0 16px;border:1px solid var(--border);border-radius:10px;background:var(--surface);color:var(--text);font:inherit;font-weight:650;cursor:pointer}
    .btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.danger{color:var(--danger)}.btn:disabled{opacity:.45;cursor:not-allowed}.btn:focus-visible{outline:3px solid var(--ring);outline-offset:2px}
    .result{min-height:22px;margin:14px 0 0;font-weight:600}.result[data-error="true"]{color:var(--danger)}.result[data-ok="true"]{color:var(--ok)}
    @media(max-width:560px){main{padding:20px 12px 40px}.card{padding:16px}dl{grid-template-columns:1fr;gap:3px}dd{margin-bottom:12px}.actions .btn{flex:1 1 140px}}
    @media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">Lantern · Oracle</p>
    <h1>确认高风险写操作</h1>
    <p class="lead">此操作会修改测试环境之外的数据。请核对下方范围后，在有效期内批准一次。</p>
    <section class="card">
      <span class="status" data-state="${escapeHtml(record.status)}" data-testid="approval-status">${escapeHtml(
        statusLabel,
      )}</span>
      <div class="risks">${risks}</div>
      <dl>
        <dt>Provider</dt><dd>${escapeHtml(record.summary?.providerId)}</dd>
        <dt>环境</dt><dd>${escapeHtml(record.summary?.environment)}</dd>
        <dt>命名空间</dt><dd><code>${escapeHtml(record.summary?.namespace)}</code></dd>
        <dt>涉及数据表</dt><dd>${escapeHtml((record.summary?.tables || []).join('、'))}</dd>
        <dt>行数</dt><dd>${escapeHtml(record.summary?.operationCount)}</dd>
        <dt>计划 revision</dt><dd><code>${escapeHtml(record.planRevision)}</code></dd>
        <dt>确认截止</dt><dd>${escapeHtml(record.decisionExpiresAt)}</dd>
      </dl>
      <ul>${rows}</ul>
      <p class="notice">批准只绑定当前计划 revision，最多使用一次；使用或确认窗口过期后必须重新预览。Provider 配置发生变化时批准也会失效。</p>
      ${
        pending
          ? `<label class="confirm"><input type="checkbox" data-testid="approval-confirm"><span>我已核对 Provider、环境、数据表和主键范围，确认只执行这一批测试数据写入。</span></label>
             <div class="actions"><button class="btn primary" type="button" data-testid="approval-approve" disabled>批准一次</button><button class="btn danger" type="button" data-testid="approval-reject">拒绝</button></div>
             <p class="result" data-testid="approval-result" role="status"></p>`
          : `<p class="result" data-testid="approval-result" data-ok="${
              record.status === 'approved' ? 'true' : 'false'
            }">${escapeHtml(statusLabel)}</p>`
      }
    </section>
  </main>
  <script>
    (() => {
      const token = ${token};
      const status = document.querySelector('[data-testid="approval-status"]');
      const result = document.querySelector('[data-testid="approval-result"]');
      const confirm = document.querySelector('[data-testid="approval-confirm"]');
      const approve = document.querySelector('[data-testid="approval-approve"]');
      const reject = document.querySelector('[data-testid="approval-reject"]');
      if (confirm && approve) confirm.addEventListener('change', () => { approve.disabled = !confirm.checked; });
      async function decide(decision) {
        for (const button of [approve, reject]) if (button) button.disabled = true;
        result.dataset.error = 'false'; result.dataset.ok = 'false'; result.textContent = '正在保存决定…';
        try {
          const response = await fetch(location.pathname + '/decision', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: token, decision }) });
          const data = await response.json();
          if (!response.ok || !data.ok) throw new Error(data.error || '保存失败');
          status.textContent = data.approval.status === 'approved' ? '已批准，可在有效期内使用一次' : '已拒绝';
          status.dataset.state = data.approval.status;
          result.dataset.ok = 'true'; result.textContent = data.approval.status === 'approved' ? '批准成功，可以返回 Codex 继续应用。' : '已拒绝，本次写操作不会执行。';
          for (const button of [approve, reject]) if (button) button.remove();
        } catch (error) {
          result.dataset.error = 'true'; result.textContent = error instanceof Error ? error.message : String(error);
          if (confirm && approve) approve.disabled = !confirm.checked;
          if (reject) reject.disabled = false;
        }
      }
      approve?.addEventListener('click', () => void decide('approve'));
      reject?.addEventListener('click', () => void decide('reject'));
    })();
  </script>
</body>
</html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求内容过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readSpaceEnv(root) {
  const result = {};
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return result;
  try {
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    // 凭证读取失败时由 Provider 查询返回不可用证据，不把文件路径或内容写入响应。
  }
  return result;
}

function resolveCredential(root, reference) {
  const ref = String(reference || '');
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const value = readSpaceEnv(root)[name] || process.env[name];
    if (typeof value === 'string' && value) return value;
    throw new Error(`环境凭证 ${name} 没有可用值`);
  }
  if (ref.startsWith('secret:')) {
    throw new Error('当前空间未配置 secret: 凭证提供器；请使用 env: 引用空间 .env 或进程环境变量');
  }
  throw new Error('不支持的凭证引用');
}

export function lhOraclePlugin() {
  const states = new Map();

  function serviceFor(root) {
    const config = readOracleProviderConfig(root);
    const key = path.resolve(root);
    let state = states.get(key);
    if (!state) {
      state = { evidence: createOracleEvidenceStore(), revision: '', service: null };
      states.set(key, state);
    }
    if (!state.service || state.revision !== config.revision) {
      const service = createOracleService({
        evidence: state.evidence,
        credentialResolver: (reference) => resolveCredential(root, reference),
      });
      for (const provider of config.providers) service.registerProvider(provider);
      state.service = service;
      state.revision = config.revision;
    }
    return { service: state.service, config };
  }

  function guardOracle(root, body, providerId = '') {
    const { config } = serviceFor(root);
    const provider = config.providers.find((item) => item.id === providerId);
    guardCredentialExecution(root, {
      executor: 'oracle',
      environment:
        body?.credentialEnvironment ||
        body?.environment ||
        provider?.policy?.environment ||
        'local',
      confirmCredentialUse: body?.confirmCredentialUse === true,
    });
  }

  return {
    name: 'lh-oracle',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (!parsed.pathname.startsWith(PREFIX)) return next();
        const tail = parsed.pathname.slice(PREFIX.length) || '/';
        const method = req.method || 'GET';
        try {
          if (tail === '/health' && parsed.searchParams.get('health') === '1') {
            return sendJson(res, 200, { ok: true, enabled: true });
          }
          if (!sameOrigin(req) && method !== 'GET') {
            return sendJson(res, 403, { ok: false, error: 'Oracle 请求必须来自当前 Lantern 页面' });
          }
          const root = getDataRoot();

          if (method === 'GET' && tail === '/audit') {
            const limit = Math.max(
              1,
              Math.min(500, Number(parsed.searchParams.get('limit')) || 100),
            );
            return sendJson(res, 200, {
              ok: true,
              events: listOracleAudit(root, { limit }),
            });
          }
          if (method === 'GET' && /^\/approvals\/[^/]+\/status$/.test(tail)) {
            const approvalId = decodeURIComponent(tail.split('/')[2] || '');
            return sendJson(res, 200, {
              ok: true,
              approval: getApproval(root, approvalId),
            });
          }
          if (method === 'GET' && /^\/approvals\/[^/]+$/.test(tail)) {
            const approvalId = decodeURIComponent(tail.split('/')[2] || '');
            getApproval(root, approvalId);
            const record = readApprovalRecord(root, approvalId);
            return sendHtml(res, 200, approvalHtml(record));
          }
          if (method === 'POST' && /^\/approvals\/[^/]+\/decision$/.test(tail)) {
            const approvalId = decodeURIComponent(tail.split('/')[2] || '');
            const body = JSON.parse((await readBody(req)) || '{}');
            return sendJson(res, 200, {
              ok: true,
              approval: decideApproval(root, approvalId, {
                nonce: body.nonce,
                decision: body.decision,
                actor: 'local-approval-page',
              }),
            });
          }

          if (method === 'GET' && tail === '/providers') {
            const { config } = serviceFor(root);
            return sendJson(res, 200, {
              ok: true,
              revision: config.revision,
              providers: config.publicProviders,
            });
          }
          if (method === 'POST' && tail === '/providers/preview') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const preview = previewOracleProviderConfig(body);
            return sendJson(res, 200, {
              ok: true,
              revision: preview.revision,
              providers: preview.publicProviders,
            });
          }
          if (method === 'PUT' && tail === '/providers') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const saved = writeOracleProviderConfig(root, body);
            return sendJson(res, 200, { ok: true, ...saved });
          }
          if (method === 'POST' && tail === '/fixtures/preview') {
            const body = JSON.parse((await readBody(req)) || '{}');
            guardOracle(root, body, body.providerId || body.plan?.providerId || '');
            const { config } = serviceFor(root);
            const plan = await previewFixturePlan({
              root,
              providers: config.providers,
              configRevision: config.revision,
              plan: body,
            });
            return sendJson(res, 200, { ok: true, plan });
          }
          if (method === 'POST' && tail === '/fixtures/apply') {
            const body = JSON.parse((await readBody(req)) || '{}');
            guardOracle(root, body, body.providerId || body.plan?.providerId || '');
            const { config } = serviceFor(root);
            const result = await applyFixturePlan({
              root,
              providers: config.providers,
              configRevision: config.revision,
              input: body,
            });
            return sendJson(res, result.applied ? 200 : 422, {
              ok: result.applied,
              ...result,
            });
          }
          if (method === 'POST' && tail === '/fixtures/cleanup') {
            const body = JSON.parse((await readBody(req)) || '{}');
            guardOracle(root, body);
            const { config } = serviceFor(root);
            const result = await cleanupFixture({
              root,
              providers: config.providers,
              fixtureId: body.fixtureId,
              maxAttempts: body.maxAttempts,
              timeoutMs: body.timeoutMs,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (method === 'GET' && tail === '/fixtures') {
            return sendJson(res, 200, { ok: true, fixtures: listFixtureLedgers(root) });
          }
          if (method === 'GET' && tail.startsWith('/fixtures/')) {
            const fixtureId = decodeURIComponent(tail.slice('/fixtures/'.length));
            return sendJson(res, 200, {
              ok: true,
              ledger: readFixtureLedger(root, fixtureId),
            });
          }
          if (method === 'POST' && tail === '/query') {
            const body = JSON.parse((await readBody(req)) || '{}');
            guardOracle(root, body, body.providerId || '');
            const { service } = serviceFor(root);
            const fact = await service.read(body);
            return sendJson(res, 200, { ok: true, evidence: fact });
          }
          if (method === 'GET' && tail === '/evidence') {
            const { service } = serviceFor(root);
            const facts = service.listEvidence({
              source: parsed.searchParams.get('source') || '',
              providerId: parsed.searchParams.get('providerId') || '',
            });
            return sendJson(res, 200, { ok: true, evidence: facts });
          }
          if (method === 'GET' && tail.startsWith('/evidence/')) {
            const evidenceRef = decodeURIComponent(tail.slice('/evidence/'.length));
            const { service } = serviceFor(root);
            const fact = service.getEvidence(evidenceRef);
            if (!fact) return sendJson(res, 404, { ok: false, error: '证据不存在' });
            return sendJson(res, 200, { ok: true, evidence: fact });
          }
          if (method === 'POST' && tail === '/evaluate') {
            const body = JSON.parse((await readBody(req)) || '{}');
            guardOracle(root, body);
            if (body.customRules !== undefined) {
              return sendJson(res, 400, {
                ok: false,
                error: 'HTTP 接口不接受模型提供的自定义规则代码',
              });
            }
            const { service } = serviceFor(root);
            const verdict = service.evaluate({
              assertions: body.assertions,
              requiredSources: body.requiredSources,
            });
            return sendJson(res, 200, { ok: true, verdict });
          }
          return sendJson(res, 404, { ok: false, error: 'Oracle API 路由不存在' });
        } catch (error) {
          return sendJson(res, Number(error?.statusCode) || 400, {
            ok: false,
            ...(error?.code ? { code: error.code } : {}),
            error: String(error?.message || error).slice(0, 1000),
            ...(error?.credentialGate ? { credentialGate: error.credentialGate } : {}),
          });
        }
      });
    },
  };
}
