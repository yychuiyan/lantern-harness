import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  consumeApproval,
  createApprovalRequest,
  decideApproval,
  evaluateWritePolicy,
  getApproval,
  listOracleAudit,
  readApprovalRecord,
} from '../../builtin/oracle/approval-service.mjs';

let root = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-oracle-approval-'));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Oracle 高风险写审批', () => {
  it('对本地、staging、production、跨系统和不可逆操作给出不同策略', () => {
    assert.equal(
      evaluateWritePolicy({ environment: 'test', approval: 'none' }).decision,
      'allowed',
    );
    assert.equal(
      evaluateWritePolicy({ environment: 'staging', approval: 'before_write' }).decision,
      'explicit_note_required',
    );
    assert.equal(
      evaluateWritePolicy({ environment: 'production', approval: 'before_write' }).decision,
      'denied',
    );
    const production = evaluateWritePolicy({
      environment: 'production',
      approval: 'before_risky_write',
    });
    assert.equal(production.decision, 'human_approval_required');
    assert.deepEqual(production.risks, ['production_write']);
    assert.equal(
      evaluateWritePolicy({
        environment: 'test',
        approval: 'before_risky_write',
        crossSystem: true,
        irreversible: true,
      }).decision,
      'human_approval_required',
    );
    assert.deepEqual(
      evaluateWritePolicy({
        environment: 'test',
        approval: 'before_risky_write',
        crossSystem: true,
        irreversible: true,
      }).risks,
      ['cross_system_write', 'irreversible'],
    );
  });

  it('审批页凭证不进公开响应，批准只能消费一次且作用域必须匹配', () => {
    const now = new Date('2026-12-16T10:00:00.000Z');
    const scope = { planId: 'fxp_demo', planRevision: 'rev-1', operations: ['order'] };
    const approval = createApprovalRequest({
      root,
      planId: 'fxp_demo',
      planRevision: 'rev-1',
      risks: ['production_write'],
      scope,
      summary: { providerId: 'prod-db', environment: 'production', operationCount: 1 },
      now,
    });
    assert.equal('pageToken' in approval, false);
    assert.equal('nonce' in approval, false);
    const record = readApprovalRecord(root, approval.id);
    const pageToken = String(record.pageToken);
    assert.ok(pageToken.length > 20);

    assert.throws(
      () => decideApproval(root, approval.id, { nonce: 'wrong', decision: 'approve' }, now),
      /审批页面凭证不匹配/,
    );
    const approved = decideApproval(
      root,
      approval.id,
      { nonce: pageToken, decision: 'approve' },
      now,
    );
    assert.equal(approved.status, 'approved');
    assert.throws(
      () =>
        consumeApproval({
          root,
          approvalId: approval.id,
          planId: 'fxp_demo',
          planRevision: 'rev-1',
          scope: { ...scope, operations: ['other'] },
          now,
        }),
      /审批作用域与当前写操作不匹配/,
    );
    const used = consumeApproval({
      root,
      approvalId: approval.id,
      planId: 'fxp_demo',
      planRevision: 'rev-1',
      scope,
      now,
    });
    assert.equal(used.status, 'used');
    assert.throws(
      () =>
        consumeApproval({
          root,
          approvalId: approval.id,
          planId: 'fxp_demo',
          planRevision: 'rev-1',
          scope,
          now,
        }),
      /审批状态为 used/,
    );

    const audit = listOracleAudit(root, { limit: 50 });
    assert.ok(audit.some((event) => event.type === 'approval.requested'));
    assert.ok(audit.some((event) => event.type === 'approval.nonce_rejected'));
    assert.ok(audit.some((event) => event.type === 'approval.approved'));
    assert.ok(audit.some((event) => event.type === 'approval.consumed'));
    assert.equal(JSON.stringify(audit).includes(pageToken), false);
  });

  it('拒绝、确认超期和使用超期都会变为不可执行状态', () => {
    const now = new Date('2026-12-16T11:00:00.000Z');
    const rejected = createApprovalRequest({
      root,
      planId: 'fxp_reject',
      planRevision: 'rev-r',
      risks: ['irreversible'],
      scope: { id: 1 },
      now,
    });
    const rejectedRecord = readApprovalRecord(root, rejected.id);
    const rejectedResult = decideApproval(
      root,
      rejected.id,
      { nonce: rejectedRecord.pageToken, decision: 'reject' },
      now,
    );
    assert.equal(rejectedResult.status, 'rejected');

    const expiring = createApprovalRequest({
      root,
      planId: 'fxp_expire',
      planRevision: 'rev-e',
      risks: ['cross_system_write'],
      scope: { id: 2 },
      ttlMs: 1000,
      now,
    });
    const expired = getApproval(root, expiring.id, new Date(now.getTime() + 2000));
    assert.equal(expired.status, 'expired');
    assert.throws(
      () =>
        decideApproval(
          root,
          expiring.id,
          {
            nonce: readApprovalRecord(root, expiring.id).pageToken,
            decision: 'approve',
          },
          now,
        ),
      /审批已处于 expired 状态/,
    );

    const useExpiring = createApprovalRequest({
      root,
      planId: 'fxp_use_expire',
      planRevision: 'rev-u',
      risks: ['production_write'],
      scope: { id: 3 },
      now,
    });
    decideApproval(
      root,
      useExpiring.id,
      { nonce: readApprovalRecord(root, useExpiring.id).pageToken, decision: 'approve' },
      now,
    );
    const useExpired = getApproval(root, useExpiring.id, new Date(now.getTime() + 20 * 60 * 1000));
    assert.equal(useExpired.status, 'expired');
  });
});
