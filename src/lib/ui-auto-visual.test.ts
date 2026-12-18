import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import sharp from 'sharp';

import {
  compareVisualPngs,
  createVisualComparison,
  deleteVisualBaseline,
  getVisualBaseline,
  getVisualComparison,
  getVisualObservation,
  listVisualBaselines,
  listVisualComparisons,
  pruneVisualStore,
  readVisualImageData,
  saveVisualObservation,
  setVisualBaseline,
} from '../../lh-plugins/uiauto-explorer/visual.mjs';

const temps: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-visual-'));
  temps.push(dir);
  return dir;
}

async function makePng(
  width: number,
  height: number,
  rectangles: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    color: [number, number, number];
  }> = [],
) {
  const composites = rectangles.map((rectangle) => ({
    input: {
      create: {
        width: rectangle.width,
        height: rectangle.height,
        channels: 3 as const,
        background: {
          r: rectangle.color[0],
          g: rectangle.color[1],
          b: rectangle.color[2],
        },
      },
    },
    left: rectangle.x,
    top: rectangle.y,
  }));
  let image = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  });
  if (composites.length) image = image.composite(composites);
  return await image.png().toBuffer();
}

function writePng(root: string, name: string, data: Buffer) {
  const file = path.join(root, name);
  fs.writeFileSync(file, data);
  return file;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('受控视觉差异引擎', () => {
  it('识别一致、像素噪声、内容变化与布局位移，并生成差异图', async () => {
    const base = await makePng(128, 128, [
      { x: 20, y: 20, width: 80, height: 80, color: [30, 120, 220] },
    ]);
    const same = await compareVisualPngs(base, base);
    assert.equal(same.status, 'passed');
    assert.equal(same.classification, 'identical');
    assert.equal(same.metrics.changedPixels, 0);
    assert.equal((await sharp(same.diffPng).metadata()).width, 128);

    const noisy = await makePng(128, 128, [
      { x: 20, y: 20, width: 80, height: 80, color: [30, 120, 220] },
      { x: 5, y: 5, width: 1, height: 1, color: [0, 0, 0] },
    ]);
    const noise = await compareVisualPngs(base, noisy);
    assert.equal(noise.status, 'passed');
    assert.equal(noise.classification, 'noise');
    assert.equal(noise.regions[0]?.kind, 'noise');

    const changed = await makePng(128, 128, [
      { x: 20, y: 20, width: 80, height: 80, color: [220, 80, 40] },
    ]);
    const content = await compareVisualPngs(base, changed);
    assert.equal(content.status, 'different');
    assert.equal(content.classification, 'content');
    assert.equal(content.regions[0]?.kind, 'content');
    assert.ok(content.regions[0]!.structuralSimilarity > 0.9);

    const moved = await makePng(128, 128, [
      { x: 40, y: 40, width: 80, height: 80, color: [30, 120, 220] },
    ]);
    const layout = await compareVisualPngs(base, moved);
    assert.equal(layout.status, 'different');
    assert.equal(layout.classification, 'layout');
    assert.equal(layout.regions[0]?.kind, 'layout');
    assert.ok(layout.regions[0]!.structuralSimilarity < 0.35);
  });

  it('忽略显式区域，并对尺寸变化明确归类为布局变化', async () => {
    const base = await makePng(64, 64);
    const changedInside = await makePng(64, 64, [
      { x: 12, y: 12, width: 24, height: 24, color: [220, 40, 40] },
    ]);
    const ignored = await compareVisualPngs(base, changedInside, {
      ignoreRegions: [{ x: 8, y: 8, width: 32, height: 32, label: '动态区域' }],
    });
    assert.equal(ignored.status, 'passed');
    assert.equal(ignored.classification, 'identical');
    assert.equal(ignored.metrics.changedPixels, 0);
    assert.equal(ignored.metrics.ignoredPixels >= 32 * 32, true);

    const resized = await makePng(80, 64);
    const size = await compareVisualPngs(base, resized);
    assert.equal(size.status, 'different');
    assert.equal(size.classification, 'layout');
    assert.equal(size.dimensionsChanged, true);
    assert.ok(size.regions.some((region: any) => region.kind === 'layout'));
  });

  it('拒绝非 PNG 输入', async () => {
    await assert.rejects(
      () => compareVisualPngs(Buffer.from('not-png'), Buffer.from('not-png')),
      (error: any) => error.code === 'VISUAL_IMAGE_INVALID',
    );
  });
});

describe('视觉基线、比较证据与受控读取', () => {
  it('持久化观察、版本化基线和三张证据，并拒绝无 revision 的并发写入', async () => {
    const temp = tempDir();
    const baseDir = path.join(temp, 'cache');
    const baselineFile = writePng(
      temp,
      'baseline.png',
      await makePng(96, 96, [{ x: 16, y: 16, width: 64, height: 64, color: [30, 120, 220] }]),
    );
    const actualFile = writePng(
      temp,
      'actual.png',
      await makePng(96, 96, [{ x: 16, y: 16, width: 64, height: 64, color: [220, 70, 40] }]),
    );
    const baselineObservation = await saveVisualObservation(baseDir, baselineFile, {
      sessionId: 'gen_visual',
      runId: 'exp_visual',
      stepId: 'p1',
      key: 'orders/list',
      url: 'https://example.test/orders?token=secret',
      title: '订单列表',
      viewport: { width: 96, height: 96 },
      fullPage: false,
    });
    const actualObservation = await saveVisualObservation(baseDir, actualFile, {
      sessionId: 'gen_visual',
      runId: 'exp_visual',
      stepId: 'p1',
      key: 'orders/list',
      title: '订单列表',
    });
    assert.match(baselineObservation.id, /^vis_/);
    assert.equal(baselineObservation.width, 96);
    assert.match(baselineObservation.sha256, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(baselineObservation.url, /secret/);
    assert.match(baselineObservation.url, /token=\[REDACTED\]/);

    const empty = listVisualBaselines(baseDir);
    assert.equal(empty.revision, 0);
    const created = setVisualBaseline(baseDir, {
      key: 'orders/list',
      observationId: baselineObservation.id,
      expectedRevision: empty.revision,
      actor: 'tester',
    });
    assert.equal(created.revision, 1);
    assert.equal(created.baseline.baselineVersion, 1);
    assert.equal(
      getVisualBaseline(baseDir, 'orders/list').baseline.observationId,
      baselineObservation.id,
    );

    const duplicate = setVisualBaseline(baseDir, {
      key: 'orders/list',
      observationId: baselineObservation.id,
      expectedRevision: created.revision,
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.revision, 1);

    const comparison = await createVisualComparison(baseDir, {
      key: 'orders/list',
      actualObservationId: actualObservation.id,
    });
    assert.match(comparison.id, /^cmp_/);
    assert.equal(comparison.classification, 'content');
    assert.equal(getVisualComparison(baseDir, comparison.id).id, comparison.id);
    assert.equal(listVisualComparisons(baseDir, { key: 'orders/list' }).total, 1);

    for (const kind of ['baseline', 'actual', 'diff']) {
      const image = readVisualImageData(baseDir, { comparisonId: comparison.id, kind });
      assert.equal(image.mediaType, 'image/png');
      assert.equal(image.width, 96);
      assert.equal(
        await sharp(image.data)
          .metadata()
          .then((meta) => meta.format),
        'png',
      );
    }

    assert.throws(
      () =>
        setVisualBaseline(baseDir, {
          key: 'orders/list',
          observationId: actualObservation.id,
          expectedRevision: created.revision,
        }),
      (error: any) => error.code === 'VISUAL_BASELINE_EXISTS',
    );
    const replaced = setVisualBaseline(baseDir, {
      key: 'orders/list',
      observationId: actualObservation.id,
      expectedRevision: created.revision,
      replaceExisting: true,
    });
    assert.equal(replaced.revision, 2);
    assert.equal(replaced.baseline.baselineVersion, 2);

    assert.throws(
      () =>
        deleteVisualBaseline(baseDir, 'orders/list', {
          expectedRevision: created.revision,
        }),
      (error: any) => error.code === 'VISUAL_REVISION_CONFLICT',
    );
    const deleted = deleteVisualBaseline(baseDir, 'orders/list', {
      expectedRevision: replaced.revision,
    });
    assert.equal(deleted.revision, 3);
    assert.equal(listVisualBaselines(baseDir).total, 0);
  });

  it('只清理过期的未引用观察，保留基线与未过期证据', async () => {
    const temp = tempDir();
    const baseDir = path.join(temp, 'cache');
    const file = writePng(temp, 'old.png', await makePng(32, 32));
    const kept = await saveVisualObservation(baseDir, file, {
      key: 'kept/baseline',
      capturedAt: '2020-01-01T00:00:00.000Z',
    });
    const orphan = await saveVisualObservation(baseDir, file, {
      key: 'orphan/old',
      capturedAt: '2020-01-01T00:00:00.000Z',
    });
    const created = setVisualBaseline(baseDir, {
      key: 'kept/baseline',
      observationId: kept.id,
      expectedRevision: 0,
    });
    assert.equal(created.revision, 1);
    assert.throws(
      () => pruneVisualStore(baseDir, { retainDays: 30 }),
      (error: any) => error.code === 'CONFIRM_REQUIRED',
    );
    const pruned = pruneVisualStore(baseDir, { retainDays: 30, confirm: true });
    assert.equal(pruned.removedObservations, 1);
    assert.equal(pruned.retainedBaselines, 1);
    assert.equal(getVisualObservation(baseDir, kept.id).id, kept.id);
    assert.throws(
      () => getVisualObservation(baseDir, orphan.id),
      (error: any) => error.code === 'VISUAL_OBSERVATION_NOT_FOUND',
    );
  });
});
