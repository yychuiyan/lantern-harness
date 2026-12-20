import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  deleteKnowledgeDocument,
  getKnowledgeCategories,
  knowledgeGenerationContext,
  listKnowledgeDocuments,
  readKnowledgeDocument,
  renameKnowledgeDocument,
  saveValidatedKnowledgeGeneration,
  searchKnowledgeDocuments,
  updateKnowledgeCategories,
  validateKnowledgeGeneration,
  writeKnowledgeDocument,
} from '../../builtin/knowledge/service.mjs';

describe('知识库正式服务', () => {
  it('分类可并发保护地增改删，并持久化到空间配置', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-knowledge-'));
    try {
      const initial = getKnowledgeCategories(root);
      assert.deepEqual(initial.categories, ['测试规范', '方法论', '环境约定']);
      const added = updateKnowledgeCategories(root, {
        expectedRevision: initial.revision,
        action: 'add',
        name: '安全基线',
      });
      assert.ok(added.categories.includes('安全基线'));
      assert.throws(
        () =>
          updateKnowledgeCategories(root, {
            expectedRevision: initial.revision,
            action: 'rename',
            name: '方法论',
            newName: '测试方法',
          }),
        (error: any) => error.code === 'KNOWLEDGE_CATEGORY_REVISION_CONFLICT',
      );
      const renamed = updateKnowledgeCategories(root, {
        expectedRevision: added.revision,
        action: 'rename',
        name: '方法论',
        newName: '测试方法',
      });
      assert.ok(renamed.categories.includes('测试方法'));
      const removed = updateKnowledgeCategories(root, {
        expectedRevision: renamed.revision,
        action: 'remove',
        name: '安全基线',
      });
      const config = JSON.parse(
        fs.readFileSync(path.join(root, '.lantern', 'local', 'app.config.json'), 'utf8'),
      );
      assert.deepEqual(config.knowledgeCategories, removed.categories);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('文档读写、搜索、改名和可恢复删除都带内容 revision 保护', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-knowledge-'));
    try {
      const content = [
        '---',
        'title: 接口环境约定',
        'category: 环境约定',
        'description: 测试环境地址与凭据约定',
        '---',
        '',
        '# 接口环境约定',
        '',
        '所有接口测试必须先读取当前空间的环境变量引用，不能把令牌和密码写入用例或报告。',
        '',
      ].join('\n');
      const created = writeKnowledgeDocument(root, {
        path: '接口环境约定.md',
        content,
        expectedRevision: 'new',
      });
      assert.equal(created.created, true);
      const read = readKnowledgeDocument(root, '接口环境约定.md').document;
      assert.equal(read.category, '环境约定');
      assert.equal(read.revision, created.document.revision);
      const found = searchKnowledgeDocuments(root, { query: '环境变量引用' });
      assert.equal(found.results.length, 1);
      assert.match(found.results[0].snippet, /环境变量引用/);
      assert.equal(listKnowledgeDocuments(root).total, 1);
      assert.throws(
        () =>
          writeKnowledgeDocument(root, {
            path: '接口环境约定.md',
            content: `${content}\n改动`,
            expectedRevision: 'stale',
          }),
        (error: any) => error.code === 'KNOWLEDGE_REVISION_CONFLICT',
      );
      const renamed = renameKnowledgeDocument(root, {
        path: '接口环境约定.md',
        name: '环境与凭据约定.md',
        expectedRevision: created.document.revision,
      });
      assert.equal(renamed.document.path, '环境与凭据约定.md');
      const removed = deleteKnowledgeDocument(root, {
        path: '环境与凭据约定.md',
        expectedRevision: renamed.document.revision,
      });
      assert.equal(removed.recoverable, true);
      assert.equal(listKnowledgeDocuments(root).total, 0);
      assert.equal(
        fs.existsSync(path.join(root, '.lantern', 'local', 'knowledge-trash', removed.trashId)),
        true,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('生成先校验，再显式确认入库，并提供幂等回执', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-knowledge-'));
    try {
      const context = knowledgeGenerationContext(root, {
        category: '测试规范',
        titleHint: '接口断言规范',
      });
      const invalid = validateKnowledgeGeneration(root, {
        contextRevision: context.contextRevision,
        payload: {
          title: 'x',
          category: '测试规范',
          qcPass: false,
          body: '太短',
        },
      });
      assert.equal(invalid.ok, false);
      assert.ok(invalid.issues.length >= 2);

      const payload = {
        title: '接口断言规范',
        category: '测试规范',
        description: '规范接口测试断言和证据口径',
        qcPass: true,
        qcIssues: [],
        qcNote: '分类、结构和可执行性检查通过',
        body:
          '# 接口断言规范\n\n每个接口用例至少校验状态码与一项业务字段，错误响应必须记录可复核的响应摘要。' +
          '断言失败时不得把结果标成通过，响应正文中的令牌、Cookie 和密码必须脱敏。' +
          '所有数据都应来自真实执行证据，不能根据历史通过记录推断当前版本已通过。',
      };
      const validated = validateKnowledgeGeneration(root, {
        contextRevision: context.contextRevision,
        payload,
      });
      assert.equal(validated.ok, true);
      assert.throws(
        () =>
          saveValidatedKnowledgeGeneration(root, {
            contextRevision: context.contextRevision,
            validationRevision: validated.validationRevision,
            payload,
          }),
        (error: any) => error.code === 'KNOWLEDGE_SAVE_CONFIRM_REQUIRED',
      );
      const saved = saveValidatedKnowledgeGeneration(root, {
        contextRevision: context.contextRevision,
        validationRevision: validated.validationRevision,
        payload,
        confirm: true,
        idempotencyKey: 'save-interface-assertion-rule',
      });
      assert.equal(saved.persisted, true);
      assert.equal(saved.path, '接口断言规范.md');
      assert.match(
        fs.readFileSync(path.join(root, '知识库管理', '接口断言规范.md'), 'utf8'),
        /category: 测试规范/,
      );
      const duplicate = saveValidatedKnowledgeGeneration(root, {
        contextRevision: context.contextRevision,
        validationRevision: validated.validationRevision,
        payload,
        confirm: true,
        idempotencyKey: 'save-interface-assertion-rule',
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(listKnowledgeDocuments(root).total, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
