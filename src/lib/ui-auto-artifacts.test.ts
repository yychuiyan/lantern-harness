/**
 * 截图证据资源：文件本体留在 shots，元数据单独落盘，模型可见性必须显式授权。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  artifactFilePath,
  readArtifact,
  saveScreenshotArtifact,
} from '../../lh-plugins/uiauto-explorer/artifacts.mjs';

const temps: string[] = [];

function tempShot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-artifact-'));
  temps.push(base);
  const shots = path.join(base, 'sessions', 'gen_demo', 'shots');
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, '01-demo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return { base, shots };
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('截图证据资源', () => {
  it('默认不授权模型读取，并保存哈希、运行和步骤信息', () => {
    const { base } = tempShot();
    const meta = saveScreenshotArtifact(
      base,
      'gen_demo',
      { file: '01-demo.png', url: 'https://example.test/orders', title: '订单列表' },
      {
        capturedAt: '2026-12-16T10:00:00.000Z',
        runId: 'exp_demo',
        stepId: 'p2',
      },
    );
    assert.match(meta.id, /^art_[a-z0-9]+_[a-f0-9]{12}$/);
    assert.equal(meta.modelVisible, false);
    assert.equal(meta.bytes, 4);
    assert.match(meta.sha256, /^[a-f0-9]{64}$/);
    assert.equal('dataFile' in meta, false);

    const stored = readArtifact(base, 'gen_demo', meta.id);
    assert.equal(stored?.runId, 'exp_demo');
    assert.equal(stored?.stepId, 'p2');
    assert.equal(stored?.modelVisible, false);
    assert.equal(stored?.dataFile.endsWith('/shots/01-demo.png'), true);
    assert.equal(fs.existsSync(artifactFilePath(base, 'gen_demo', meta.id)), true);
  });

  it('只有显式授权时才标记模型可见', () => {
    const { base } = tempShot();
    const meta = saveScreenshotArtifact(
      base,
      'gen_demo',
      { file: '01-demo.png' },
      { modelVisible: true },
    );
    assert.equal(meta.modelVisible, true);
    assert.equal(readArtifact(base, 'gen_demo', meta.id)?.modelVisible, true);
    assert.equal(readArtifact(base, 'gen_demo', 'art_missing'), null);
  });

  it('拒绝跳出截图目录的文件名或资源 ID', () => {
    const { base } = tempShot();
    assert.throws(
      () => saveScreenshotArtifact(base, 'gen_demo', { file: '../../secret.png' }),
      /截图文件 不合法/,
    );
    assert.throws(() => artifactFilePath(base, 'gen_demo', '../../secret'), /资源 ID 不合法/);
  });
});
