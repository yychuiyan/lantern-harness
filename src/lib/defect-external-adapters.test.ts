import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  createExternalDefectAdapter,
  externalDefectAdapterSummary,
  normalizeDefectAdapterOptions,
} from '../../lh-plugins/defect-adapters/external.mjs';
import { createDefectService, parseDefectUrl } from '../../lh-plugins/lh-defect-submit.mjs';

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('外部缺陷适配器', () => {
  it('识别 JIRA 与禅道入口并拒绝明文凭据配置', () => {
    const jira = parseDefectUrl('https://jira.example.test/jira/browse/OPS-123');
    assert.equal(jira.platform, 'jira');
    assert.equal(jira.baseUrl, 'https://jira.example.test/jira');
    assert.equal(jira.projectKey, 'OPS');
    const zentao = parseDefectUrl('https://quality.example.test/zentao/bug-view-12.html');
    assert.equal(zentao.platform, 'zentao');
    assert.equal(zentao.baseUrl, 'https://quality.example.test/zentao');
    const mcp = parseDefectUrl('mcp://bug-hub/create_issue');
    assert.equal(mcp.platform, 'mcp');
    assert.equal(mcp.server, 'bug-hub');
    assert.equal(mcp.inspectTool, 'create_issue');
    assert.throws(
      () =>
        normalizeDefectAdapterOptions('jira', {
          baseUrl: 'https://jira.example.test',
          token: 'literal-secret',
        }),
      (error: any) => error.code === 'DEFECT_CREDENTIAL_REF_REQUIRED',
    );
    assert.equal(externalDefectAdapterSummary().credentials.referencesOnly, true);
  });

  it('JIRA 只读识别字段，显式提交后回读编号，凭据不进入返回值', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.includes('/issue/createmeta')) {
        return response({
          projects: [
            {
              key: 'OPS',
              issuetypes: [
                {
                  id: '10001',
                  fields: {
                    summary: {
                      name: '摘要',
                      required: true,
                      schema: { type: 'string' },
                    },
                    priority: {
                      name: '优先级',
                      schema: { type: 'option' },
                      allowedValues: [
                        { id: '2', name: 'High' },
                        { id: '3', name: 'Medium' },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        });
      }
      if (url.endsWith('/rest/api/2/issue') && init?.method === 'POST') {
        return response({ id: '20001', key: 'OPS-124' }, 201);
      }
      if (url.includes('/rest/api/2/issue/OPS-124')) {
        return response({ id: '20001', key: 'OPS-124' });
      }
      return response({}, 404);
    };
    const secretReader = (ref: string) => (ref === 'env:JIRA_TOKEN' ? 'jira-secret' : '');
    const adapter: any = createExternalDefectAdapter(
      {
        platform: 'jira',
        url: 'https://jira.example.test/browse/OPS-123',
        baseUrl: 'https://jira.example.test',
        projectKey: 'OPS',
      },
      {
        issueTypeId: '10001',
        tokenRef: 'env:JIRA_TOKEN',
      },
      { fetchImpl, secretReader },
    );
    const fields = await adapter.inspectFields();
    assert.deepEqual(
      fields.map((field: any) => field.id),
      ['summary', 'priority'],
    );
    const submitted = await adapter.submit(
      [
        { id: 'summary', kind: 'text', label: '摘要', options: [] },
        {
          id: 'priority',
          kind: 'option',
          label: '优先级',
          options: [
            { id: '2', label: 'High' },
            { id: '3', label: 'Medium' },
          ],
        },
      ],
      { summary: '订单提交失败', priority: '2' },
    );
    assert.equal(submitted.number, 'OPS-124');
    const submitRequest = requests.find(
      (item) => item.url.endsWith('/rest/api/2/issue') && item.init?.method === 'POST',
    );
    const body = JSON.parse(String(submitRequest?.init?.body));
    assert.deepEqual(body.fields.project, { key: 'OPS' });
    assert.deepEqual(body.fields.issuetype, { id: '10001' });
    assert.equal(body.fields.summary, '订单提交失败');
    assert.deepEqual(body.fields.priority, { id: '2' });
    assert.equal(
      String((submitRequest?.init?.headers as Record<string, string>)?.Authorization).includes(
        'jira-secret',
      ),
      true,
    );
    assert.equal(JSON.stringify(submitted).includes('jira-secret'), false);
    assert.equal((await adapter.verify('OPS-124')).verified, true);
  });

  it('禅道使用字段 schema、产品提交地址和 Token 引用，不返回秘密', async () => {
    let submittedBody: any;
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        submittedBody = JSON.parse(String(init.body));
        return response({ id: 88, title: '订单缺陷' }, 201);
      }
      if (url.endsWith('/api.php/v1/bugs/88')) {
        return response({ id: 88, title: '订单缺陷' });
      }
      return response({}, 404);
    };
    const adapter: any = createExternalDefectAdapter(
      {
        platform: 'zentao',
        url: 'https://quality.example.test/zentao/',
        baseUrl: 'https://quality.example.test/zentao',
      },
      { productId: 3, moduleId: 7, tokenRef: 'env:ZENTAO_TOKEN' },
      {
        fetchImpl,
        secretReader: (ref: string) => (ref === 'env:ZENTAO_TOKEN' ? 'zentao-secret' : ''),
      },
    );
    const fields = await adapter.inspectFields();
    assert.ok(fields.some((field: any) => field.id === 'severity'));
    const submitted = await adapter.submit(fields, {
      title: '订单缺陷',
      steps: '打开订单并提交',
      severity: '1',
      type: 'codeerror',
    });
    assert.equal(submitted.number, '订单缺陷');
    assert.equal(submittedBody.module, 7);
    assert.equal(submittedBody.severity, '1');
    assert.equal(JSON.stringify(submitted).includes('zentao-secret'), false);
    assert.equal((await adapter.verify('88')).verified, true);
  });

  it('通用 MCP 通过 inspectTool / submitTool / receiptTool 工作并保持显式边界', async () => {
    const calls: Array<{ name: string; args: any }> = [];
    const call = async (name: string, args: any) => {
      calls.push({ name, args });
      if (name.endsWith('__describe')) {
        return {
          ok: true,
          text: JSON.stringify({
            fields: [
              { id: 'title', title: '标题', kind: 'text', required: true },
              { id: 'environment', title: '环境', kind: 'text', required: false },
            ],
          }),
        };
      }
      if (name.endsWith('__create')) {
        return { ok: true, text: JSON.stringify({ id: 'BUG-7', number: 'BUG-7' }) };
      }
      return { ok: true, text: JSON.stringify({ id: 'BUG-7', number: 'BUG-7' }) };
    };
    const adapter: any = createExternalDefectAdapter(
      { platform: 'mcp', server: 'bug-hub', inspectTool: 'describe', submitTool: 'create' },
      {
        server: 'bug-hub',
        inspectTool: 'describe',
        submitTool: 'create',
        receiptTool: 'receipt',
        targetRef: 'project/demo',
      },
      { call, root: '/tmp/demo' },
    );
    const fields = await adapter.inspectFields();
    assert.equal(fields.length, 2);
    const created = await adapter.submit(fields, {
      title: '登录失败',
      environment: '测试环境',
    });
    assert.equal(created.number, 'BUG-7');
    assert.equal((await adapter.verify('BUG-7')).verified, true);
    assert.equal(calls[0].name, 'mcp__bug-hub__describe');
    assert.equal(calls[1].args.fields.title, '登录失败');
  });
});

describe('缺陷规则服务外部适配闭环', () => {
  it('从 JIRA 字段识别到草稿确认、提交与回执完整闭环', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-defect-jira-'));
    try {
      const fetchImpl = async (url: string, init?: RequestInit) => {
        if (url.includes('/issue/createmeta')) {
          return response({
            projects: [
              {
                key: 'OPS',
                issuetypes: [
                  {
                    id: '10001',
                    fields: {
                      summary: {
                        name: '摘要',
                        required: true,
                        schema: { type: 'string' },
                      },
                      description: {
                        name: '描述',
                        required: false,
                        schema: { type: 'string' },
                      },
                    },
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith('/rest/api/2/issue') && init?.method === 'POST') {
          return response({ id: '1', key: 'OPS-9' }, 201);
        }
        if (url.includes('/rest/api/2/issue/OPS-9')) {
          return response({ id: '1', key: 'OPS-9' });
        }
        return response({}, 404);
      };
      const service = createDefectService(root, async () => ({ ok: false, error: 'unused' }), {
        fetchImpl,
        secretReader: (ref: string) => (ref === 'env:JIRA_TOKEN' ? 'jira-secret' : ''),
      });
      const target: any = await service.configure({
        url: 'https://jira.example.test/browse/OPS-1',
        adapterOptions: {
          projectKey: 'OPS',
          issueTypeId: '10001',
          tokenRef: 'env:JIRA_TOKEN',
        },
        mapping: [
          { id: 'summary', label: '标题', required: true },
          { id: 'description', label: '描述', required: false },
        ],
      });
      assert.equal(target.target.platform, 'jira');
      assert.equal(JSON.stringify(target).includes('jira-secret'), false);
      const draft = await service.saveDraft({
        contextRevision: target.revision,
        values: {
          summary: '订单保存失败',
          description: '保存时返回 500',
        },
      });
      const submitted = await service.submit({ id: draft.id, revision: draft.revision });
      assert.equal(submitted.status, 'submitted');
      assert.equal(submitted.number, 'OPS-9');
      const receipt = await service.receipt(draft.id);
      assert.equal(receipt.status, 'submitted');
      assert.equal(receipt.number, 'OPS-9');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
