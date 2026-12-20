import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import sharp from 'sharp';

import {
  analyzeVisualObjectSignature,
  classifyVisualObject,
  compareVisualObjectEvidence,
  getVisualObject,
  listVisualObjects,
  pruneVisualObjects,
  readVisualObjectImageData,
  saveVisualObject,
} from '../../lh-plugins/uiauto-explorer/visual-object.mjs';
import { createVisualAnchorSignature } from '../../lh-plugins/uiauto-explorer/visual-anchor.mjs';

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

async function chartPng(kind: 'blank' | 'blue' | 'red') {
  if (kind === 'blank') {
    return sharp({
      create: { width: 180, height: 100, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
  }
  const color = kind === 'blue' ? '#2563eb' : '#dc2626';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="100">
    <rect width="180" height="100" fill="#f8fafc"/>
    <rect x="18" y="58" width="24" height="28" fill="${color}"/>
    <rect x="56" y="38" width="24" height="48" fill="${color}" opacity="0.85"/>
    <rect x="94" y="22" width="24" height="64" fill="${color}" opacity="0.7"/>
    <path d="M16 48 L64 24 L104 36 L164 12" fill="none" stroke="${color}" stroke-width="6"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function saveFixture(baseDir: string, source: string, overrides: Record<string, any> = {}) {
  return saveVisualObject(baseDir, source, {
    sessionId: 'gen_object',
    runId: 'exp_object',
    stepId: 'p1',
    key: 'dashboard/sales-chart',
    kindHint: 'chart',
    tag: 'canvas',
    role: 'img',
    name: '销售趋势图',
    testId: 'sales-chart',
    url: 'https://example.test/dashboard?token=secret',
    title: '仪表盘 user@example.com',
    viewport: { width: 1280, height: 800 },
    region: { x: 40, y: 80, width: 180, height: 100 },
    frameId: 'fr1',
    pageId: 'pg1',
    ...overrides,
  });
}

describe('视觉对象分类与内容指标', () => {
  it('显式类型优先，并能推断地图、上传预览、图表和通用 Canvas', () => {
    assert.deepEqual(classifyVisualObject({ kindHint: 'map', tag: 'canvas' }), {
      kind: 'map',
      kindSource: 'explicit',
      kindReason: '使用显式 kindHint',
    });
    assert.equal(
      classifyVisualObject({ tag: 'canvas', hintText: 'leaflet-map-container' }).kind,
      'map',
    );
    assert.equal(
      classifyVisualObject({ tag: 'img', hintText: 'avatar upload preview' }).kind,
      'upload-preview',
    );
    assert.equal(classifyVisualObject({ tag: 'svg', hintText: '销售趋势 chart' }).kind, 'chart');
    assert.equal(classifyVisualObject({ tag: 'canvas' }).kind, 'canvas');
    assert.equal(classifyVisualObject({ tag: 'div', containsSvg: true }).kind, 'generic');
    assert.throws(
      () => classifyVisualObject({ kindHint: 'video' }),
      (error: any) => error.code === 'VISUAL_OBJECT_KIND_INVALID',
    );
  });

  it('识别空白图，并给出边缘密度和内容覆盖指标', async () => {
    const blank = await createVisualAnchorSignature(await chartPng('blank'));
    const content = await createVisualAnchorSignature(await chartPng('blue'));
    const blankAnalysis = analyzeVisualObjectSignature(blank);
    const contentAnalysis = analyzeVisualObjectSignature(content);
    assert.equal(blankAnalysis.blank, true);
    assert.equal(blankAnalysis.edgeDensity, 0);
    assert.equal(blankAnalysis.contentCoverage, 0);
    assert.equal(contentAnalysis.blank, false);
    assert.equal(contentAnalysis.edgeDensity > 0, true);
    assert.equal(contentAnalysis.contentCoverage > 0, true);
    assert.equal(contentAnalysis.uniqueColors > blankAnalysis.uniqueColors, true);
  });
});

describe('视觉对象证据持久化与对比', () => {
  it('保存不可变对象图、类型和指标，按需读图并可显式清理', async () => {
    const baseDir = tempDir('lantern-visual-object-store-');
    const sourceDir = tempDir('lantern-visual-object-source-');
    const source = path.join(sourceDir, 'chart.png');
    fs.writeFileSync(source, await chartPng('blue'));
    const saved = await saveFixture(baseDir, source);
    assert.match(saved.object.id, /^vobj_/);
    assert.equal(saved.revision, 1);
    assert.equal(saved.object.kind, 'chart');
    assert.equal(saved.object.kindSource, 'explicit');
    assert.equal(saved.object.analysis.blank, false);
    assert.equal(saved.object.analysis.edgeDensity > 0, true);
    assert.equal('grid' in saved.object.signature, false);
    assert.match(saved.object.url, /REDACTED/);
    assert.match(saved.object.title, /REDACTED/);

    const listed = listVisualObjects(baseDir, {
      sessionId: 'gen_object',
      kind: 'chart',
    });
    assert.equal(listed.total, 1);
    assert.equal(listed.revision, 1);
    assert.equal(getVisualObject(baseDir, saved.object.id).key, 'dashboard/sales-chart');
    const image = readVisualObjectImageData(baseDir, { objectId: saved.object.id });
    assert.equal(image.kind, 'object');
    assert.equal(image.width, 180);
    assert.equal(image.data.subarray(1, 4).toString(), 'PNG');

    assert.throws(
      () => pruneVisualObjects(baseDir, { retainDays: 30 } as any),
      (error: any) => error.code === 'VISUAL_OBJECT_CONFIRM_REQUIRED',
    );
    const storeFile = path.join(baseDir, 'visual', 'objects', 'store.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    store.objects[0].createdAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(storeFile, JSON.stringify(store));
    const pruned = pruneVisualObjects(baseDir, { retainDays: 30, confirm: true });
    assert.equal(pruned.removed, 1);
    assert.equal(pruned.revision, 2);
    assert.equal(listVisualObjects(baseDir).total, 0);
  });

  it('比较同一类型对象的精确、外观变化和类型不可比结果', async () => {
    const baseDir = tempDir('lantern-visual-object-compare-');
    const sourceDir = tempDir('lantern-visual-object-compare-source-');
    const blueFile = path.join(sourceDir, 'blue.png');
    const blueCopy = path.join(sourceDir, 'blue-copy.png');
    const redFile = path.join(sourceDir, 'red.png');
    const blue = await chartPng('blue');
    fs.writeFileSync(blueFile, blue);
    fs.writeFileSync(blueCopy, blue);
    fs.writeFileSync(redFile, await chartPng('red'));
    const baseline = await saveFixture(baseDir, blueFile);
    const same = await saveFixture(baseDir, blueCopy);
    const changed = await saveFixture(baseDir, redFile);
    const map = await saveFixture(baseDir, redFile, { kindHint: 'map', key: 'map' });

    const identical = compareVisualObjectEvidence(baseDir, {
      baselineId: baseline.object.id,
      candidateId: same.object.id,
    });
    assert.equal(identical.status, 'identical');
    assert.equal(identical.exact, true);
    assert.equal(identical.metrics?.score, 1);

    const different = compareVisualObjectEvidence(baseDir, {
      baselineId: baseline.object.id,
      candidateId: changed.object.id,
    });
    assert.equal(different.status, 'changed');
    assert.equal(different.exact, false);
    assert.equal((different.metrics?.colorScore ?? 1) < 1, true);

    const incomparable = compareVisualObjectEvidence(baseDir, {
      baselineId: baseline.object.id,
      candidateId: map.object.id,
    });
    assert.equal(incomparable.status, 'incomparable');
    assert.equal(incomparable.comparable, false);
    assert.equal(incomparable.reason, 'kind_mismatch');
  });
});
