/**
 * 浏览器动作的唯一注册表。
 *
 * 生成 IR、受控执行器和 MCP 都从这里读取动作名、参数与风险；generated=false
 * 表示只能在探索时受控执行，不能悄悄进入尚不支持该动作的脚本。
 */
export const ACTION_CONTRACT_VERSION = 1;

const string = (description) => ({ type: 'string', description });
const number = (description) => ({ type: 'number', description });
const stringArray = (description) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
const dialogParams = {
  dialogPolicy: {
    type: 'string',
    enum: ['accept', 'dismiss'],
    description: '下一个浏览器对话框的处理；默认 dismiss',
  },
  dialogText: string('accept 弹窗时输入的内容'),
};

const DEFINITIONS = {
  goto: {
    risk: 'navigation',
    generated: true,
    params: { url: string('目标地址') },
    required: ['url'],
  },
  click: {
    risk: 'mutating',
    generated: true,
    locatorRequired: true,
    params: { ref: string('元素 ref'), note: string('动作说明'), ...dialogParams },
    required: ['ref'],
  },
  dblclick: {
    risk: 'mutating',
    generated: false,
    locatorRequired: true,
    params: { ref: string('元素 ref'), note: string('动作说明'), ...dialogParams },
    required: ['ref'],
  },
  rightclick: {
    risk: 'mutating',
    generated: false,
    locatorRequired: true,
    params: { ref: string('元素 ref'), note: string('动作说明'), ...dialogParams },
    required: ['ref'],
  },
  fill: {
    risk: 'mutating',
    generated: true,
    locatorRequired: true,
    params: { ref: string('输入框 ref'), text: string('填写内容') },
    required: ['ref', 'text'],
  },
  select: {
    risk: 'mutating',
    generated: true,
    locatorRequired: true,
    params: {
      ref: string('下拉框 ref'),
      value: string('单选项'),
      values: stringArray('多选项'),
    },
    required: ['ref'],
  },
  press: {
    risk: 'mutating',
    generated: true,
    locatorRequired: false,
    params: { ref: string('可选元素 ref'), key: string('按键或组合键'), ...dialogParams },
    required: ['key'],
  },
  hover: {
    risk: 'read',
    generated: true,
    locatorRequired: true,
    params: { ref: string('元素 ref') },
    required: ['ref'],
  },
  expect: {
    risk: 'read',
    generated: true,
    locatorRequired: true,
    params: {
      ref: string('元素 ref'),
      text: string('期望文本'),
      state: { type: 'string', enum: ['visible', 'hidden'] },
    },
    required: ['ref'],
  },
  expectUrl: {
    risk: 'read',
    generated: true,
    params: { url: string('期望地址') },
    required: ['url'],
  },
  wait: {
    risk: 'read',
    generated: true,
    params: { text: string('等待文本'), ms: number('等待毫秒') },
  },
  check: {
    risk: 'mutating',
    generated: false,
    locatorRequired: true,
    params: { ref: string('复选框 ref') },
    required: ['ref'],
  },
  uncheck: {
    risk: 'mutating',
    generated: false,
    locatorRequired: true,
    params: { ref: string('复选框 ref') },
    required: ['ref'],
  },
  scroll: {
    risk: 'navigation',
    generated: false,
    params: { value: number('纵向滚动像素') },
  },
  back: { risk: 'navigation', generated: false, params: { ...dialogParams } },
  reload: { risk: 'navigation', generated: false, params: { ...dialogParams } },
  switchPage: {
    risk: 'navigation',
    generated: false,
    params: { pageId: string('目标页面句柄，如 pg2') },
    required: ['pageId'],
  },
  closePage: {
    risk: 'mutating',
    generated: false,
    params: { pageId: string('可选页面句柄；省略时关闭当前页') },
  },
  drag: {
    risk: 'mutating',
    generated: false,
    locatorRequired: true,
    params: { ref: string('拖拽源 ref'), targetRef: string('拖拽目标 ref') },
    required: ['ref', 'targetRef'],
  },
  upload: {
    risk: 'file-read',
    generated: false,
    locatorRequired: true,
    params: { ref: string('文件输入框 ref'), files: stringArray('批准目录内的文件路径') },
    required: ['ref', 'files'],
  },
  download: {
    risk: 'file-write',
    generated: false,
    locatorRequired: true,
    params: { ref: string('触发下载的元素 ref'), timeout: number('下载超时毫秒') },
    required: ['ref'],
  },
  screenshot: {
    risk: 'file-write',
    generated: true,
    params: { label: string('截图标签'), fullPage: { type: 'boolean' } },
  },
};

export const ACTIONS = Object.freeze(
  Object.fromEntries(
    Object.entries(DEFINITIONS).map(([name, value]) => [
      name,
      Object.freeze({
        name,
        risk: value.risk,
        generated: value.generated === true,
        locatorRequired: value.locatorRequired === true,
        params: Object.freeze(value.params || {}),
        required: Object.freeze(value.required || []),
      }),
    ]),
  ),
);

export const RUNTIME_ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));
export const GENERATED_ACTION_NAMES = Object.freeze(
  Object.values(ACTIONS)
    .filter((item) => item.generated)
    .map((item) => item.name),
);
export const GENERATED_LOCATOR_REQUIRED_ACTIONS = Object.freeze(
  Object.values(ACTIONS)
    .filter((item) => item.generated && item.locatorRequired)
    .map((item) => item.name),
);
export const INTERACTIVE_ACTION_NAMES = Object.freeze(
  RUNTIME_ACTION_NAMES.filter(
    (name) => !['goto', 'expect', 'expectUrl', 'wait', 'screenshot'].includes(name),
  ),
);

export function getActionDefinition(name) {
  return ACTIONS[String(name || '')] || null;
}

export function requireRuntimeAction(name) {
  const definition = getActionDefinition(name);
  if (!definition) throw new Error(`不支持的动作：${name}`);
  return definition;
}

export function runtimeActionSchema(name) {
  const definition = requireRuntimeAction(name);
  return {
    additionalProperties: false,
    properties: definition.params,
    required: [...definition.required],
  };
}
