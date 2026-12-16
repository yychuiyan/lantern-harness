/**
 * 真实浏览器验证严格引用代次；非严格模式继续复用仍存活元素的 ref。
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { describe, it } from 'node:test';

import { takeSnapshot } from '../../lh-plugins/uiauto-explorer/snapshot.mjs';

describe('UI 自动化严格引用', () => {
  it('严格模式清除上一代引用，非严格模式保持既有复用行为', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<main><button>保存</button><label>姓名 <input aria-label="姓名"></label></main>',
      );

      const compatibleFirst = await takeSnapshot(page, { strictRefs: false });
      const compatibleSecond = await takeSnapshot(page, { strictRefs: false });
      const compatibleRefs = compatibleFirst.items.map((item: { ref: string }) => item.ref);
      assert.ok(compatibleRefs.length > 0);
      assert.deepEqual(
        compatibleSecond.items.map((item: { ref: string }) => item.ref),
        compatibleRefs,
      );

      const first = await takeSnapshot(page, { strictRefs: true, generation: 'g1' });
      assert.match(first.text, /g1-e\d+/);
      const firstRefs = first.items.map((item: { ref: string }) => item.ref).filter(Boolean);
      assert.ok(firstRefs.length > 0);
      assert.ok(firstRefs.every((ref: string) => ref.includes('g1-e')));

      const second = await takeSnapshot(page, { strictRefs: true, generation: 'g2' });
      assert.match(second.text, /g2-e\d+/);
      assert.doesNotMatch(second.text, /g1-e\d+/);
      const stores = await page.evaluate((refs) => {
        const map = (
          window as unknown as {
            __lanternRefs?: Map<string, Element>;
          }
        ).__lanternRefs;
        return refs.map((ref) => Boolean(map?.has(ref)));
      }, firstRefs);
      assert.equal(stores.some(Boolean), false);
    } finally {
      await browser.close();
    }
  });
});
