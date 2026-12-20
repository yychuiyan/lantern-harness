---
name: case-automation-bridge
description: 将功能测试用例分成自动执行与手动执行，拆解为可执行的原子 UI 自动化用例，标记需要冒烟/回归流程的业务链路，并绑定角色、项目和 iteration 文件。
---

# 功能用例转 UI 自动化

## 适用范围

用于从已评审功能测试用例中提取 UI 自动化范围。功能用例仍是业务事实来源；本技能负责执行方式判断、原子自动化拆分、角色声明和 UI Plan 设计。

## 必做判断

每个来源用例都要明确：

- `executionMode`：`auto` 或 `manual`。
- `scopeAction`：`keep`、`move_to_api`、`move_to_perf` 或 `retire`。
- `flowRequired`：单条独立功能为 `false`；跨角色、跨页面、依赖前序结果或完整业务闭环为 `true`。
- `stability`：`stable`、`relationship` 或 `exploratory`。
- `gateEligible`：只有稳定自动用例、保留在功能范围且有可靠断言时可进入门禁。
- `requiredRoles`：稳定 `roleId`、中文 `roleName` 和用途；账号只引用环境变量。

首版运行器直接消费 `storageState`；`usernameEnv` / `passwordEnv` 只做登录 setup 登记，不会透明登录。storageState 缺失时必须阻断并提示补充。

手动用例仍留在功能用例清单中，写明 `manualReason`；不要生成伪自动化行，也不要删除原用例。

## 原子自动化

1. 一个来源用例可以拆成多条原子用例，每条只验证一个用户可观察结果。
2. P0 不会自动等于 `@smoke`。原子用例默认使用 `@regression` 或 `@edge`；`@smoke` 由独立流程编排产生。
3. 每条原子用例声明 `actorRoleId`、`requiredRoleIds` 和最小 UI Plan。
4. Plan 只允许 goto / click / fill / select / press / hover / expect / expectUrl / wait，至少一个结果断言。
5. 使用用户可见名称，禁止 CSS、XPath、坐标、nth 猜测和真实凭据。
6. 需要跨检查点传业务编号时，上游 `captureAs`，下游 `valueFrom`；只能引用真实前序捕获。
7. 只要 Plan 使用 `valueFrom`，该原子块必须标记 `flowOnly=true`，只能从冒烟/回归流程运行。

## 执行边界

- 接口、Mock、数据库、性能、App 原生操作归专项，不伪装成 UI。
- 只有 `scopeAction=keep` 才生成当前 UI 自动化；`move_to_api`、`move_to_perf`、`retire` 保留分类结论但不生成 `automationCases`。
- 功能测试不得通过模拟接口/服务超时来覆盖 UI 场景；改写为用户可操作的断网、空数据、权限不足或外部渠道不可用。
- 人工验证码、短信、扫码、原生弹窗、支付确认、文件选择器和线下动作默认手动；已有登录态可规避时再评估自动。

## 工具链

- `lantern_case_automation_cases`：读取稳定来源用例。
- `lantern_case_automation_assess`：按批评估与拆分。
- `lantern_case_automation_apply`：只写明确勾选的自动化用例并创建探索会话。
- `lantern_case_automation_flow_preview`：预览冒烟/回归流程、脚本和业务地图补丁。
- `lantern_case_automation_flow_create`：用户确认后写 iteration 文件、流程和地图。
- `lantern_case_automation_flaky_list` / `flaky_get`：读取真实批次历史、Flaky 指标、耗时、定位器与隔离证据。
- `lantern_case_automation_case_isolate` / `case_release`：按最新 revision 隔离或恢复用例。
- `lantern_case_automation_review_*`：创建人工复核、受控证据重跑并提交结论。
- `lantern_case_automation_governance_suggestions`：读取频繁自愈步骤的稳定 `data-testid`、role 与可访问名称建议。
- `lantern_case_automation_reexplore_*`：从失败或隔离证据创建和读取重新探索请求，再继续现有探索与出码链路。
- `lantern_case_automation_repair_*`：预览真实成功自愈生成的脚本修复候选、行级 diff 和文件哈希；用户明确确认后才能应用，也可记录拒绝原因。
- `lantern_uiauto_visual_*`：捕获确定性截图、维护带 revision 的视觉基线、比较基线 / 实际图和区域差异，并按需读取单张证据图片。
- `lantern_uiauto_visual_anchor_*` / `visual_anchors`：为已通过语义探测的主文档元素保存视觉锚点，在同视口 / 区域辅助解析新的唯一语义定位器，并按确认清理。
- `lantern_uiauto_visual_object_*` / `visual_objects`：把 Canvas、图表、地图、上传预览保存为只读对象证据，读取空白 / 内容指标并比较两次捕获。
- `lantern_uiauto_platforms`：只读查询 browser / mobile-web / native-app / mini-program 的适配器 Manifest、真实可用状态、依赖、证据与限制。
- `lantern_uiauto_accessibility_scan` / `accessibility_audits` / `accessibility_prune`：扫描 WCAG / 对比度与键盘 Tab 顺序，回查或清理持久化审计。
- `lantern_uiauto_matrix_profiles` / `matrix_run` / `matrix_runs` / `matrix_get` / `matrix_stop` / `matrix_compare` / `matrix_prune`：对同一个 Playwright 测试文件串行运行浏览器、响应式视口或设备矩阵，读取逐目标证据、停止、比较两轮差异，或在确认后清理过期记录。

## 禁止

- 不修改原功能用例，不覆盖人工执行结果。
- 不自动开始浏览器探索、写项目或运行脚本。
- 流程结果不能批量回写来源功能用例。
- 复核重跑通过不能自动把原失败标为通过；必须保留原批次证据并等待人工结论。
- 频繁自愈建议不能直接改脚本；重新探索请求只建立或绑定草稿会话。修复候选必须先展示来源、目标和 diff，得到明确确认后才能携带 `confirm=true` 与最新 revision 应用；应用后仍需单独复核、解除隔离和运行验证。
- 视觉基线更新必须显式选择观察并携带最新 revision；已有 key 替换要明确同意。比较结果只是证据分流，不能替代人工确认；图片 URL 不等于已看见图片，必须显式调用读图工具。视觉差异能力不允许按坐标点击页面或绕过唯一语义定位校验。
- 视觉锚点必须来自真实页面 `ref` 和强语义指纹；解析只在捕获视口与限定区域比较，`matched=false` 不得退回坐标点击。只有通过语义兼容、阈值、边际、唯一性且非顺序依赖 / 脆弱 CSS 的 `recommended` 定位器才能继续使用；`nameChanged` 必须报告，bbox / 区域 / 截图坐标不能写入动作或脚本。
- 视觉对象没有强语义时只作证据，不生成点击或定位器。空白、边缘密度和内容覆盖不能单独证明业务正确；对象对比类型不同必须报 `incomparable`，尺寸变化不能报 exact identical。显式 `kindHint` 优先，否则报告真实推断来源与 `generic`。
- 只有 `platforms.available=true` 且能力匹配的平台适配器才能进入执行规划。移动 Web 设备描述符只是 `realDevice=false` 的模拟；当前 Appium 原生与小程序适配器均为 `planned / available=false`，必须报告缺失依赖和 `ADAPTER_NOT_IMPLEMENTED`，不能用浏览器或界面截图替代真实平台执行。
- 无障碍扫描只按 Tab、不触发提交或输入；`issues` 不能被视觉通过掩盖。必须报告 `skippedFrames` 与 axe incomplete，不把未扫描跨域 frame 或 incomplete 项描述成通过；审计状态只是独立检查点，不是业务或发布验收结论。
- 矩阵运行只覆盖实际 `passed / failed` 目标；`blocked`（例如 `BROWSER_NOT_INSTALLED`）、`timed_out` 和 `stopped` 必须单独报告，不能算通过或普通脚本失败。不要自动下载浏览器；把 `npx playwright install <browser>` 交给用户显式执行。`targetSpecificFailures` 表示目标差异，不能脱离日志直接归因于产品缺陷；跨轮比较必须区分配置变化、回归、新增失败、恢复、移除失败和持续失败。
