import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { chromium, type Browser } from 'playwright';
import ts from 'typescript';

import { emitCode } from '../../lh-plugins/uiauto-explorer/emit.mjs';
import { emitFiles } from '../../lh-plugins/uiauto-explorer/emit-files.mjs';
import { probeLocators } from '../../lh-plugins/uiauto-explorer/locators.mjs';
import {
  isSelfHealEligible,
  locatorAlternativePlan,
  locatorStability,
  semanticMatches,
} from '../../lh-plugins/uiauto-explorer/locator-metadata.mjs';
import { normalizeIr } from '../../lh-plugins/uiauto-explorer/ir.mjs';
import {
  bindPlanStep,
  hydrateIrFromPlan,
  mergePlanWithModel,
  normalizePlan,
} from '../../lh-plugins/uiauto-explorer/plan.mjs';
import {
  lanternAct,
  renderSelfHealModule,
  renderSelfHealPythonModule,
} from '../../lh-plugins/uiauto-explorer/self-heal.mjs';
import { describeElement } from '../../lh-plugins/uiauto-explorer/snapshot.mjs';
import {
  readAutomationProjectRun,
  startAutomationProjectRun,
  uiautoStorePaths,
} from '../../lh-plugins/lh-uiauto.mjs';

const semantic = {
  tag: 'button',
  role: 'button',
  name: '保存',
  testId: 'save-v1',
  strong: true,
};

function step(overrides: Record<string, unknown> = {}) {
  return {
    action: 'click',
    locator: { kind: 'testid', value: 'save-v1' },
    locatorAlternatives: [
      {
        locator: { kind: 'role', role: 'button', name: '保存', exact: true },
        source: 'role + 精确名称',
        stability: 'strong',
        score: 90,
      },
      {
        locator: { kind: 'text', value: '保存', exact: true },
        source: 'text 精确',
        stability: 'medium',
        score: 60,
      },
    ],
    locatorSemantic: semantic,
    selfHeal: { enabled: true },
    ...overrides,
  };
}

function planFor(primary: Record<string, unknown>, alternative: Record<string, unknown>) {
  return {
    stepId: 'save',
    action: 'click',
    primary,
    alternatives: [
      {
        locator: alternative,
        source: 'test alternative',
        stability: 'medium',
      },
    ],
    semantic,
  };
}

function parseTs(source: string) {
  return ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
}

describe('定位器元数据与计划', () => {
  it('按真实选择器语义分级，顺序依赖和脆弱 CSS 不进入自愈', () => {
    assert.equal(
      locatorStability({ kind: 'role', role: 'button', name: '保存', exact: true, nth: 0 }),
      'order-dependent',
    );
    assert.equal(
      locatorStability({ kind: 'css', value: 'html > body > main > form > button' }),
      'fragile',
    );
    assert.equal(locatorStability({ kind: 'testid', value: 'save' }), 'strong');
    assert.equal(isSelfHealEligible({ kind: 'role', role: 'button', name: '保存', nth: 0 }), false);
    assert.equal(
      isSelfHealEligible({ kind: 'css', value: 'html > body > main > form > button' }),
      false,
    );
  });

  it('语义指纹防止相似文字、不同角色和冲突 testid 误命中', () => {
    assert.equal(
      semanticMatches(
        { tag: 'button', role: 'button', name: '保存', testId: 'save', strong: true },
        { tag: 'button', role: 'button', name: '提交', testId: 'save', strong: true },
      ),
      true,
    );
    assert.equal(
      semanticMatches(
        { tag: 'button', role: 'button', name: '保存', testId: 'save', strong: true },
        { tag: 'button', role: 'button', name: '保存', testId: 'other', strong: true },
      ),
      false,
    );
    assert.equal(
      semanticMatches(
        { tag: 'button', role: 'button', name: '删除', testId: '', strong: true },
        { tag: 'a', role: 'link', name: '删除', testId: '', strong: true },
      ),
      false,
    );
    assert.equal(
      semanticMatches(
        { tag: 'button', role: 'button', name: '', testId: 'save', strong: true },
        { tag: 'button', role: 'button', name: '保存', testId: '', strong: true },
      ),
      false,
    );
  });

  it('备选最多保留 6 个，去重并排除首选、nth 和 fragile CSS', () => {
    const alternatives = [
      { locator: { kind: 'role', role: 'button', name: '保存', nth: 0 }, stability: 'strong' },
      {
        locator: { kind: 'css', value: 'html > body > main > form > button' },
        stability: 'strong',
      },
      ...Array.from({ length: 8 }, (_, index) => ({
        locator: { kind: 'text', value: `保存-${index}`, exact: true },
        stability: 'medium',
      })),
    ];
    const plan = locatorAlternativePlan(
      step({
        locator: { kind: 'testid', value: 'save-v1' },
        locatorAlternatives: alternatives,
      }),
    );
    assert.ok(plan);
    assert.equal(plan.alternatives.length, 6);
    assert.ok(
      plan.alternatives.every((item) => {
        const locator = item.locator as Record<string, unknown>;
        return locator.nth == null && locator.kind !== 'css' && locator.value !== 'save-v1';
      }),
    );
    assert.equal(locatorAlternativePlan(step({ selfHeal: { enabled: false } })), null);
    assert.equal(locatorAlternativePlan(step({ locatorSemantic: { tag: 'button' } })), null);
    assert.equal(
      locatorAlternativePlan(
        step({ locator: { kind: 'role', role: 'button', name: '保存', nth: 0 } }),
      ),
      null,
    );
  });

  it('探测回填、计划归一化和 IR 归一化保留自愈元数据', () => {
    const plan = normalizePlan([{ id: 'p1', action: 'click', target: '保存' }]);
    const bound = bindPlanStep(plan, 'p1', {
      recommended: { kind: 'testid', value: 'save-v1' },
      alternatives: step().locatorAlternatives,
      semantic,
      confidence: 'high',
    });
    assert.equal(bound[0].selfHeal?.enabled, true);
    assert.equal(bound[0].locatorAlternatives?.length, 2);
    assert.equal(bound[0].locatorSemantic?.testId, 'save-v1');

    const ir = normalizeIr({
      steps: [
        {
          ...step({ action: 'fill', value: '保持原值' }),
          planStepId: 'p1',
        },
      ],
    });
    const normalizedStep = ir.steps[0] as any;
    assert.equal(normalizedStep.locatorAlternatives.length, 2);
    assert.equal(normalizedStep.locatorSemantic.strong, true);
    assert.equal(normalizedStep.selfHeal.enabled, true);

    const modelIr = {
      title: '模型提交',
      steps: [
        {
          action: 'click',
          locator: { kind: 'testid', value: 'save-v1' },
          planStepId: 'p1',
        },
      ],
    };
    const hydrated = hydrateIrFromPlan(modelIr, bound);
    assert.equal(hydrated.steps[0].locatorAlternatives.length, 2);
    assert.equal(hydrated.steps[0].locatorSemantic.testId, 'save-v1');
    assert.equal(hydrated.steps[0].selfHeal.enabled, true);

    const withoutId = hydrateIrFromPlan(
      {
        title: '按唯一首选回填',
        steps: [{ action: 'click', locator: { kind: 'testid', value: 'save-v1' } }],
      },
      bound,
    );
    assert.equal(withoutId.steps[0].planStepId, 'p1');
    assert.equal(withoutId.steps[0].locatorAlternatives.length, 2);

    const mismatched = hydrateIrFromPlan(
      {
        title: '手工换了首选',
        steps: [
          {
            action: 'click',
            locator: { kind: 'testid', value: 'another' },
            planStepId: 'p1',
          },
        ],
      },
      bound,
    );
    assert.equal(mismatched.steps[0].locatorAlternatives, undefined);

    const sameLocator = mergePlanWithModel(bound, [
      {
        id: 'p1',
        action: 'click',
        target: '模型改写标题',
        locator: { kind: 'testid', value: 'save-v1' },
      },
    ]);
    assert.equal((sameLocator[0] as any).locatorAlternatives.length, 2);
    const changedLocator = mergePlanWithModel(bound, [
      { id: 'p1', action: 'click', target: '保存', locator: { kind: 'testid', value: 'other' } },
    ]);
    assert.equal((changedLocator[0] as any).locatorAlternatives, undefined);
    assert.equal((changedLocator[0] as any).locatorSemantic, undefined);
  });
});

describe('自愈代码生成', () => {
  it('单文件草稿只包住定位目标，填写值、动作和断言保持原样', () => {
    const ir = {
      title: '受控自愈',
      steps: [
        step({ action: 'fill', value: '${LOGIN_USER}' }),
        step({
          action: 'expect',
          text: '保存成功',
          locator: { kind: 'text', value: '保存成功', exact: true },
          locatorAlternatives: [
            {
              locator: { kind: 'role', role: 'status', name: '保存成功', exact: true },
              source: 'role + 精确名称',
              stability: 'strong',
            },
          ],
          locatorSemantic: {
            tag: 'div',
            role: 'status',
            name: '保存成功',
            testId: '',
            strong: true,
          },
        }),
      ],
    };
    const emitted = emitCode(ir, 'ts').code;
    assert.match(emitted, /__lanternAct\(page,/);
    assert.match(emitted, /target\.fill\(process\.env\.LOGIN_USER \?\? ''\)/);
    assert.match(emitted, /expect\(target\)\.toContainText\("保存成功"\)/);
    assert.equal((parseTs(emitted).diagnostics ?? []).length, 0);

    const plain = emitCode(
      { title: '普通', steps: [{ action: 'click', locator: { kind: 'testid', value: 'ok' } }] },
      'ts',
    ).code;
    assert.doesNotMatch(plain, /__lanternAct/);
    assert.match(plain, /page\.getByTestId\("ok"\)\.click\(\)/);
  });

  it('多文件项目生成版本化 helper，页面对象与流程 spec 的相对 import 正确', () => {
    const multi = emitFiles(
      {
        title: 'Save Flow',
        steps: [{ action: 'goto', url: '/' }, step({ action: 'fill', value: 'abc' })],
      },
      'ts',
      { testDir: 'tests' },
    );
    assert.deepEqual(
      multi.files.map((file) => [file.path, file.role]),
      [
        ['tests/save-flow.spec.ts', 'spec'],
        ['tests/helpers/lantern-locator-v2.ts', 'helper'],
        ['tests/pages/HomePage.ts', 'page'],
      ],
    );
    const helper = multi.files.find((file) => file.role === 'helper');
    const page = multi.files.find((file) => file.role === 'page');
    assert.ok(helper && page);
    assert.match(helper.content, /export async function lanternAct/);
    assert.match(page.content, /from '\.\.\/helpers\/lantern-locator-v2'/);
    assert.match(page.content, /lanternAct\(this\.page,/);
    assert.equal((parseTs(helper.content).diagnostics ?? []).length, 0);

    const flow = emitFiles(
      {
        title: 'Multi Role Flow',
        roleStorageStates: { clerk: 'auth/clerk.json' },
        steps: [{ ...step({ action: 'click' }), actorRoleId: 'clerk' }],
      },
      'ts',
      {
        testDir: 'tests',
        pagesDir: 'pages',
        helpersDir: 'helpers',
        specDir: 'tests/iteration',
      },
    );
    assert.ok(flow.files.some((file) => file.path === 'helpers/lantern-locator-v2.ts'));
    const flowSpec = flow.files.find((file) => file.role === 'spec');
    assert.ok(flowSpec);
    assert.equal(flowSpec.path, 'tests/iteration/multi-role-flow.spec.ts');
    assert.match(flowSpec.content, /from '\.\.\/\.\.\/helpers\/lantern-locator-v2'/);
    assert.match(flowSpec.content, /lanternAct\(roleFor\("clerk"\)\.page,/);
  });

  it('Python 多文件同样生成受控 helper，缺失元数据时不增加文件', () => {
    const emitted = emitFiles(
      {
        title: '保存',
        steps: [{ action: 'goto', url: '/' }, step({ action: 'click' })],
      },
      'python',
      { testDir: 'tests' },
    );
    assert.ok(
      emitted.files.some(
        (file) => file.path === 'tests/pages/lantern_locator.py' && file.role === 'helper',
      ),
    );
    const page = emitted.files.find((file) => file.path.endsWith('home_page.py'));
    assert.ok(page);
    assert.match(page.content, /from pages\.lantern_locator import lantern_act/);
    assert.match(page.content, /lantern_act\(self\.page, \{"stepId": "step-2"/);
    assert.match(renderSelfHealPythonModule(), /def resolve_lantern_locator/);

    const plain = emitFiles(
      { title: '普通', steps: [{ action: 'click', locator: { kind: 'testid', value: 'ok' } }] },
      'python',
    );
    assert.equal(
      plain.files.some((file) => file.role === 'helper'),
      false,
    );
  });
});

describe('真实 Chromium 受控自愈', () => {
  let browser: Browser;
  let server: http.Server;
  let tempDir = '';
  let baseURL = '';
  let generated: typeof import('../../lh-plugins/uiauto-explorer/self-heal.mjs');

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-self-heal-'));
    const responses: Record<string, string> = {
      '/fallback': '<button id="target" onclick="this.dataset.hit=\'1\'">保存</button>',
      '/duplicate':
        '<button data-hit="1" onclick="this.dataset.clicked=\'1\'">保存</button><button data-hit="2" onclick="this.dataset.clicked=\'1\'">保存</button>',
      '/mismatch': '<a href="#" onclick="this.dataset.hit=\'1\';return false">删除</a>',
      '/renamed':
        '<button id="target" data-testid="save" onclick="this.dataset.hit=\'1\'">提交</button>',
      '/input': '<label for="user">用户名</label><input id="user" value="" />',
      '/probe': '<button data-testid="save" onclick="this.dataset.hit=\'1\'">保存</button>',
    };
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(responses[pathname] || '<main>not found</main>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    baseURL = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });

    const source = renderSelfHealModule();
    const output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    const helper = path.join(tempDir, 'lantern-locator-v2.mjs');
    fs.writeFileSync(helper, output);
    generated = (await import(
      `${pathToFileURL(helper).href}?t=${Date.now()}`
    )) as typeof import('../../lh-plugins/uiauto-explorer/self-heal.mjs');
  });

  after(async () => {
    await browser?.close().catch(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function withLog(runId: string, run: (logPath: string) => Promise<void>) {
    const logPath = path.join(tempDir, `${runId}.jsonl`);
    const previousRun = process.env.LANTERN_RUN_ID;
    const previousLog = process.env.LANTERN_SELF_HEAL_LOG;
    process.env.LANTERN_RUN_ID = runId;
    process.env.LANTERN_SELF_HEAL_LOG = logPath;
    try {
      await run(logPath);
    } finally {
      if (previousRun === undefined) delete process.env.LANTERN_RUN_ID;
      else process.env.LANTERN_RUN_ID = previousRun;
      if (previousLog === undefined) delete process.env.LANTERN_SELF_HEAL_LOG;
      else process.env.LANTERN_SELF_HEAL_LOG = previousLog;
    }
  }

  it('首选唯一失效时按顺序使用备选，只操作同一语义元素并写事件', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseURL}/fallback`);
    let logPath = '';
    let result: { healed: boolean; candidateIndex: number } | undefined;
    await withLog('run-fallback', async (file) => {
      logPath = file;
      result = await generated.lanternAct(
        page,
        planFor(
          { kind: 'testid', value: 'save-v1' },
          { kind: 'role', role: 'button', name: '保存', exact: true },
        ),
        async (target: any) => target.click(),
      );
    });
    assert.equal(result?.healed, true);
    assert.equal(result?.candidateIndex, 1);
    assert.equal(await page.locator('#target').getAttribute('data-hit'), '1');
    const event = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
    assert.equal(event.type, 'locator.self_healed');
    assert.equal(event.runId, 'run-fallback');
    assert.equal(event.stepId, 'save');
    assert.equal(event.candidateIndex, 1);
    assert.equal(event.attempts[0].reason, 'not_unique');
    await page.close();
  });

  it('首选正常命中写 locator.resolved，全部失效写 locator.unresolved', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseURL}/fallback`);
    let primaryLog = '';
    await withLog('run-primary', async (file) => {
      primaryLog = file;
      const result = await generated.lanternAct(
        page,
        {
          ...planFor(
            { kind: 'role', role: 'button', name: '保存', exact: true },
            { kind: 'text', value: '保存', exact: true },
          ),
          alternatives: [
            {
              locator: { kind: 'text', value: '保存', exact: true },
              source: 'text 精确',
              stability: 'medium',
            },
          ],
        },
        async (target: any) => target.click(),
      );
      assert.equal(result.healed, false);
    });
    const resolved = JSON.parse(fs.readFileSync(primaryLog, 'utf8').trim());
    assert.equal(resolved.type, 'locator.resolved');
    assert.equal(resolved.contractVersion, 2);
    assert.equal(resolved.candidateIndex, 0);
    assert.equal(resolved.source, 'primary');

    let failureLog = '';
    await withLog('run-unresolved', async (file) => {
      failureLog = file;
      await assert.rejects(
        () =>
          generated.lanternAct(
            page,
            planFor(
              { kind: 'testid', value: 'missing-primary' },
              { kind: 'role', role: 'button', name: '不存在', exact: true },
            ),
            async () => undefined,
          ),
        (error: any) => error.code === 'LOCATOR_UNRESOLVED',
      );
    });
    const unresolved = JSON.parse(fs.readFileSync(failureLog, 'utf8').trim());
    assert.equal(unresolved.type, 'locator.unresolved');
    assert.equal(unresolved.contractVersion, 2);
    assert.equal(unresolved.candidateIndex, -1);
    assert.equal(unresolved.attempts.length, 2);
    assert.match(unresolved.error, /定位器不可用/);
    await page.close();
  });

  it('探测只保存唯一且指向同一元素的备选，并带语义指纹和稳定性来源', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseURL}/probe`);
    await page.evaluate(() => {
      const store = new Map();
      store.set('probe-save', document.querySelector('button'));
      (globalThis as any).__lanternRefs = store;
    });
    const probed = await probeLocators(page, { describeElement }, 'probe-save');
    assert.deepEqual(probed.recommended, { kind: 'testid', value: 'save' });
    assert.ok(probed.semantic);
    assert.equal((probed.semantic as { strong?: boolean }).strong, true);
    assert.equal(probed.semantic.testId, 'save');
    assert.ok(probed.alternatives.length > 0);
    assert.ok(
      probed.alternatives.every(
        (item: any) =>
          item.source &&
          item.stability &&
          JSON.stringify(item.locator) !== JSON.stringify(probed.recommended),
      ),
    );
    assert.ok(
      probed.alternatives.some(
        (item: any) =>
          item.locator.kind === 'role' &&
          item.locator.name === '保存' &&
          item.stability === 'strong',
      ),
    );
    await page.close();
  });

  it('填写值保持不变，testid 已命中时允许同一元素的可见名称变化', async () => {
    const inputPage = await browser.newPage();
    await inputPage.goto(`${baseURL}/input`);
    let fillResult: { healed: boolean } | undefined;
    await withLog('run-fill', async () => {
      fillResult = await generated.lanternAct(
        inputPage,
        {
          stepId: 'fill-user',
          action: 'fill',
          primary: { kind: 'css', value: '#legacy-user' },
          alternatives: [
            {
              locator: { kind: 'label', value: '用户名', exact: true },
              source: 'label 精确',
              stability: 'medium',
            },
          ],
          semantic: {
            tag: 'input',
            role: 'textbox',
            name: '用户名',
            testId: '',
            strong: true,
          },
        },
        async (target: any) => target.fill('保持原值'),
      );
    });
    assert.equal(fillResult?.healed, true);
    assert.equal(await inputPage.locator('#user').inputValue(), '保持原值');
    await inputPage.close();

    const renamedPage = await browser.newPage();
    await renamedPage.goto(`${baseURL}/renamed`);
    await withLog('run-testid', async () => {
      const result = await generated.lanternAct(
        renamedPage,
        {
          ...planFor(
            { kind: 'attr', attr: 'data-stage', value: 'v1' },
            { kind: 'testid', value: 'save' },
          ),
          semantic: {
            tag: 'button',
            role: 'button',
            name: '保存',
            testId: 'save',
            strong: true,
          },
        },
        async (target: any) => target.click(),
      );
      assert.equal(result.healed, true);
    });
    assert.equal(await renamedPage.locator('#target').getAttribute('data-hit'), '1');
    await renamedPage.close();
  });

  it('重复命中、相似文字不同角色和全部失效都明确失败，不误点元素', async () => {
    const duplicate = await browser.newPage();
    await duplicate.goto(`${baseURL}/duplicate`);
    await withLog('run-duplicate', async () => {
      await assert.rejects(
        () =>
          generated.lanternAct(
            duplicate,
            planFor(
              { kind: 'testid', value: 'save-v1' },
              { kind: 'role', role: 'button', name: '保存', exact: true },
            ),
            async (target: any) => target.click(),
          ),
        (error: any) =>
          error.code === 'LOCATOR_UNRESOLVED' &&
          error.attempts[1].reason === 'not_unique' &&
          error.attempts[1].count === 2,
      );
    });
    assert.equal(await duplicate.locator('[data-clicked="1"]').count(), 0);
    await duplicate.close();

    const mismatch = await browser.newPage();
    await mismatch.goto(`${baseURL}/mismatch`);
    await withLog('run-mismatch', async () => {
      await assert.rejects(
        () =>
          generated.lanternAct(
            mismatch,
            {
              ...planFor(
                { kind: 'testid', value: 'delete-v1' },
                { kind: 'text', value: '删除', exact: true },
              ),
              semantic: {
                tag: 'button',
                role: 'button',
                name: '删除',
                testId: 'delete-v1',
                strong: true,
              },
            },
            async (target: any) => target.click(),
          ),
        (error: any) =>
          error.code === 'LOCATOR_UNRESOLVED' && error.attempts[1].reason === 'semantic_mismatch',
      );
    });
    assert.equal(await mismatch.locator('a[data-hit="1"]').count(), 0);
    await mismatch.close();
  });

  it('Node 运行时同样拒绝弱语义与顺序依赖计划', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseURL}/fallback`);
    await assert.rejects(
      () =>
        lanternAct(
          page,
          {
            action: 'click',
            primary: { kind: 'role', role: 'button', name: '保存', nth: 0 },
            alternatives: [
              {
                locator: { kind: 'text', value: '保存', exact: true },
                source: 'text',
                stability: 'medium',
              },
            ],
            semantic,
          },
          async () => undefined,
          { logPath: path.join(tempDir, 'unused.jsonl') },
        ),
      (error: any) => error.code === 'SELF_HEAL_PLAN_INVALID',
    );
    await page.close();
  });
});

describe('正式自动化运行回执', () => {
  it('注入 runId 与专属日志路径，并在运行记录中汇总自愈事件', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-self-heal-run-'));
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(path.join(projectDir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'playwright.config.ts'),
      "export default { testDir: './tests' };\n",
    );
    fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"self-heal-project"}\n');
    const bin = path.join(projectDir, 'node_modules', '.bin', 'playwright');
    fs.writeFileSync(
      bin,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        'const record = {',
        '  contractVersion: 2,',
        "  type: 'locator.self_healed',",
        '  at: new Date().toISOString(),',
        '  runId: process.env.LANTERN_RUN_ID,',
        "  stepId: 'p1',",
        "  action: 'click',",
        "  source: 'role + 精确名称',",
        "  stability: 'strong',",
        '  candidateIndex: 1,',
        '  attempts: [{ index: 0, count: 0, sameSemantic: false, reason: "not_unique" }],',
        '};',
        "fs.appendFileSync(process.env.LANTERN_SELF_HEAL_LOG, JSON.stringify(record) + '\\n');",
        "fs.appendFileSync(process.env.LANTERN_SELF_HEAL_LOG, JSON.stringify({ ...record, type: 'locator.resolved', candidateIndex: 0, source: 'primary', stability: 'primary' }) + '\\n');",
        'fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ stats: { expected: 1, unexpected: 0, skipped: 0, flaky: 0, duration: 1 }, suites: [], errors: [] }));',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const paths = uiautoStorePaths(root);
    fs.mkdirSync(path.dirname(paths.projectsFile), { recursive: true });
    fs.writeFileSync(
      paths.projectsFile,
      JSON.stringify({
        version: 1,
        projects: [
          {
            id: 'ui-1',
            name: '自愈项目',
            dir: projectDir,
            framework: 'playwright',
          },
        ],
      }),
    );
    try {
      const started = startAutomationProjectRun(root, {
        projectId: 'ui-1',
        taskId: 'full',
      });
      assert.equal(started.error, undefined);
      let run = started.run;
      for (let attempt = 0; attempt < 100 && run?.status === 'running'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        run = readAutomationProjectRun(root, started.run.id);
      }
      assert.equal(run.status, 'passed');
      assert.equal(run.selfHeal.count, 1);
      assert.equal(run.selfHeal.events[0].runId, started.run.id);
      assert.equal(run.selfHeal.events[0].stepId, 'p1');
      assert.equal(run.selfHeal.events[0].candidateIndex, 1);
      assert.match(run.selfHeal.logRel, /\.self-heal\.jsonl$/);
      assert.equal(fs.existsSync(path.join(paths.dir, run.selfHeal.logRel)), true);
      assert.equal(run.locator.measured, true);
      assert.equal(run.locator.resolvedHits, 2);
      assert.equal(run.locator.primaryHits, 1);
      assert.equal(run.locator.fallbackHits, 1);
      assert.equal(run.locator.unresolved, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
