import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import sharp from 'sharp';

import {
  buildVisualAnchorIdentity,
  compareVisualAnchorSignatures,
  createVisualAnchorSignature,
  getVisualAnchor,
  listVisualAnchors,
  normalizeVisualAnchorMatchOptions,
  pruneVisualAnchors,
  readVisualAnchorImageData,
  saveVisualAnchor,
  visualAnchorSemanticMatches,
} from '../../lh-plugins/uiauto-explorer/visual-anchor.mjs';

const temps: string[] = [];

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function buttonPng(options: {
  width?: number;
  height?: number;
  background: string;
  foreground?: string;
  markX?: number;
}) {
  const width = options.width ?? 160;
  const height = options.height ?? 48;
  const markX = options.markX ?? Math.round(width * 0.16);
  const markWidth = Math.round(width * 0.28);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" rx="8" fill="${options.background}"/>
    <rect x="${markX}" y="${Math.round(height * 0.28)}" width="${markWidth}" height="${Math.round(height * 0.44)}" rx="4" fill="${options.foreground || '#ffffff'}"/>
    <rect x="${Math.round(width * 0.52)}" y="${Math.round(height * 0.36)}" width="${Math.round(width * 0.3)}" height="${Math.round(height * 0.28)}" rx="3" fill="${options.foreground || '#ffffff'}" opacity="0.82"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function saveFixture(baseDir: string, source: string) {
  return saveVisualAnchor(baseDir, source, {
    sessionId: 'gen_anchor',
    runId: 'exp_anchor',
    stepId: 'p1',
    key: 'orders/save',
    url: 'https://example.test/orders?token=secret',
    title: '订单 user@example.com',
    viewport: { width: 1280, height: 800 },
    region: { x: 120, y: 190, width: 160, height: 48 },
    frameId: 'fr1',
    pageId: 'pg1',
    locator: { kind: 'role', role: 'button', name: '保存', exact: true },
    alternatives: [
      {
        locator: { kind: 'testid', value: 'save-order' },
        source: 'data-testid',
        stability: 'strong',
        score: 100,
      },
    ],
    semantic: { tag: 'button', role: 'button', name: '保存', testId: '' },
  });
}

describe('视觉锚点签名与语义边界', () => {
  it('稳定比较配色、结构和宽高比，同时保持签名与宽高无关', async () => {
    const blue = await buttonPng({ background: '#1f5fbf' });
    const blueAgain = await buttonPng({ background: '#1f5fbf' });
    const red = await buttonPng({ background: '#c43b2f' });
    const narrow = await buttonPng({ background: '#1f5fbf', width: 80 });
    const left = await createVisualAnchorSignature(blue);
    const same = await createVisualAnchorSignature(blueAgain);
    const differentColor = await createVisualAnchorSignature(red);
    const differentAspect = await createVisualAnchorSignature(narrow);

    assert.equal(left.width, 160);
    assert.equal(left.height, 48);
    assert.equal(left.grid.length > 1000, true);
    assert.equal(compareVisualAnchorSignatures(left, same).score, 1);
    assert.ok(
      compareVisualAnchorSignatures(left, differentColor).score <
        compareVisualAnchorSignatures(left, same).score,
    );
    assert.equal(compareVisualAnchorSignatures(left, differentAspect).aspectScore < 1, true);
  });

  it('沿用 tag / role / testid 约束，名称变化显式报告但可由视觉继续判断', async () => {
    const identity = buildVisualAnchorIdentity({
      tag: 'button',
      role: 'button',
      name: '保存',
      testId: '',
    });
    assert.equal(
      visualAnchorSemanticMatches(
        { identity },
        {
          tag: 'button',
          role: 'button',
          name: '保存',
        },
      ).compatible,
      true,
    );
    const renamed = visualAnchorSemanticMatches(
      { identity },
      {
        tag: 'button',
        role: 'button',
        name: '继续',
      },
    );
    assert.equal(renamed.compatible, true);
    assert.equal(renamed.nameChanged, true);
    assert.equal(
      visualAnchorSemanticMatches(
        { identity },
        {
          tag: 'a',
          role: 'link',
          name: '保存',
        },
      ).reason,
      'tag_mismatch',
    );
    assert.equal(
      visualAnchorSemanticMatches(
        { identity: { tag: 'button', role: 'button', testId: 'save-v1', strong: true } },
        { tag: 'button', role: 'button', testId: 'save-v2', name: '保存' },
      ).reason,
      'testid_mismatch',
    );
    assert.throws(
      () => buildVisualAnchorIdentity({ tag: 'div', role: '', name: '', testId: '' }),
      (error: any) => error.code === 'VISUAL_ANCHOR_SEMANTIC_WEAK',
    );
  });

  it('校验解析范围、阈值、边际和候选上限', () => {
    const options = normalizeVisualAnchorMatchOptions({
      scope: 'viewport',
      threshold: 0.9,
      margin: 0.05,
      regionPadding: 32,
      maxCandidates: 20,
    });
    assert.deepEqual(options, {
      scope: 'viewport',
      threshold: 0.9,
      margin: 0.05,
      regionPadding: 32,
      maxCandidates: 20,
    });
    assert.throws(
      () => normalizeVisualAnchorMatchOptions({ threshold: 0.5 }),
      (error: any) => error.code === 'VISUAL_ANCHOR_OPTIONS_INVALID',
    );
    assert.throws(
      () => normalizeVisualAnchorMatchOptions({ maxCandidates: 81 }),
      (error: any) => error.code === 'VISUAL_ANCHOR_OPTIONS_INVALID',
    );
  });
});

describe('视觉锚点持久化、读图与清理', () => {
  it('保存不可变参考图与语义元数据，并按确认和保留期清理', async () => {
    const baseDir = tempDir('lantern-visual-anchor-store-');
    const sourceDir = tempDir('lantern-visual-anchor-source-');
    const source = path.join(sourceDir, 'button.png');
    fs.writeFileSync(source, await buttonPng({ background: '#1f5fbf' }));

    const saved = await saveFixture(baseDir, source);
    assert.match(saved.anchor.id, /^anc_/);
    assert.equal(saved.revision, 1);
    assert.equal(saved.anchor.image.width, 160);
    assert.equal(saved.anchor.signature.width, 160);
    assert.equal('grid' in saved.anchor.signature, false);
    assert.match(saved.anchor.url, /REDACTED/);
    assert.match(saved.anchor.title, /REDACTED/);
    assert.equal(saved.anchor.locator.kind, 'role');
    assert.equal(saved.anchor.alternatives.length, 1);

    const listed = listVisualAnchors(baseDir, { sessionId: 'gen_anchor' });
    assert.equal(listed.total, 1);
    assert.equal(listed.revision, 1);
    assert.equal(listed.anchors[0].id, saved.anchor.id);
    assert.equal(getVisualAnchor(baseDir, saved.anchor.id).key, 'orders/save');
    const image = readVisualAnchorImageData(baseDir, { anchorId: saved.anchor.id });
    assert.equal(image.kind, 'anchor');
    assert.equal(image.width, 160);
    assert.equal(image.data.subarray(1, 4).toString(), 'PNG');

    assert.throws(
      () => pruneVisualAnchors(baseDir, { retainDays: 30 } as any),
      (error: any) => error.code === 'VISUAL_ANCHOR_CONFIRM_REQUIRED',
    );
    const storeFile = path.join(baseDir, 'visual', 'anchors', 'store.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    store.anchors[0].createdAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(storeFile, JSON.stringify(store));
    const pruned = pruneVisualAnchors(baseDir, { retainDays: 30, confirm: true });
    assert.equal(pruned.removed, 1);
    assert.equal(pruned.revision, 2);
    assert.equal(listVisualAnchors(baseDir).total, 0);
    assert.throws(
      () => getVisualAnchor(baseDir, saved.anchor.id),
      (error: any) => error.code === 'VISUAL_ANCHOR_NOT_FOUND',
    );
  });
});
