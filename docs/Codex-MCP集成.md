# Codex MCP 集成

`lantern mcp` 将当前 Lantern 空间的能力以 stdio MCP 工具暴露给 MCP 客户端。Codex 是现成接入示例，其他客户端或编排器直接调用同一组结构化工具即可，不需要打开 Lantern 页面点击按钮。

协议本身不限定 Codex。任何支持 stdio MCP 的客户端、模型或编排器都可以调用同一组工具；下文的 Codex 配置、审批和示例是当前最常见的接入方式。

当前传输策略以本地 `stdio` 为一等入口。远程 Codex / CI 若直接连接 HTTP，还缺少服务认证、执行器租约、跨机证据下载和撤销机制，因此暂不开放 Streamable HTTP；已经提交的 Lantern 任务不依赖 stdio 连接持续存活。

## 能做什么

- 发现并调用当前空间已连接的外接 MCP（包括腾讯文档），复用 Lantern 连接、凭据和远端权限
- 查询 MCP 版本、稳定能力域、功能开关以及自动化、观测、截图和 Job 契约版本
- 读取当前模型提供商的脱敏能力与配置状态，以及本机 Ollama 版本、已安装模型和健康状态
- 查看当前数据空间与可用技能
- 加载需求分析、原文结构和测试点技能
- 将 Codex 收到的需求文档导入 `需求文档库`
- 读取需求源文并返回拆解所需上下文
- 保存、单条修改和删除用户故事
- 保存故事审查结果和测试点
- 读取业务地图系统、目录、功能和流程，并通过 revision 保护进行增删改
- 启动、停止、恢复和等待业务地图 AI 目录 / 流程识别，并应用等待确认的草案
- 逐条启动、等待、停止和确认 AI 浏览器用例执行，并把结果同步到执行统计
- 读取场景补全结果，预览选中条目的真实行和插入位置，再原子写回并返回逐项回执
- 从真实用例、测试统计和执行统计整理测试报告，校验草稿后原子保存
- 批量审阅 Lantern 自有记忆建议，预览目标轨和重复项后采纳或拒绝
- 按功能、接口、性能、自动化类型生成并分类保存测试用例
- 挂载或生成 UI 自动化项目、安装项目环境
- 将功能用例评估和拆分为自动化用例，绑定 iteration 并生成 UI Plan
- 通过受控浏览器探索定位器、预览和试跑脚本，再合并到项目 iteration 文件
- 分片运行自动化批次，读取汇总与分页历史，仅重跑失败子集，比较前后批次并保留原始结果
- 配置手动、API/CI 和定时触发器，按专属令牌与幂等键调度批次并读取调用回执
- 通过统一 Job 提交、观察、等待、暂停恢复或取消自动化批次、目标驱动 Agent、单条 AI 用例和多用例执行计划
- 为目标驱动 Agent 设置轮次、工具、时间、Token、费用和重复失败预算，并支持检查点恢复、人工接管和恢复建议
- 将人工确认通过的目标 Agent 轨迹预览为 Playwright TypeScript 或 pytest 脚本
- 按任务索引真实存在的截图、报告、日志、trace 和运行记录，生成可校验的 Run Bundle 清单
- 配置脱敏的文件 / HTTP / SQLite 连接器，采集可持久化、可校验证据并执行确定性 Oracle 判定
- 登记个人本机凭据引用、配置 Executor Policy，并在执行前检查缺失、过期、轮换、用途与环境边界
- 为 Agent 设置带 `simulated` 标记的网络 Mock / Block，预览并应用 SQLite、HTTP 白名单请求或白名单新建文件夹具，按账本清理并保留高风险写审批与审计
- 导出带版本清单、用量、失败诊断和脱敏资源的离线 Run Bundle v2，比较运行、汇总趋势并生成受控重放
- 通过持久队列 Store、HTTP 控制面、Worker 与统一 `queue_task` Job 管理可恢复的后台任务基础设施
- 返回 `analysisId`、产物路径和 Lantern 页面链接

首版采用“Codex 推理、Lantern 持久化”的委托分析模式：Codex 读取 Lantern 技能正文和需求内容后生成结构化结果，再由 Lantern 校验、编号和落盘。

导入同名文件时默认保留原文件，并在新文件名后追加导入时间和递增序号；只有显式设置 `overwrite=true` 才会覆盖。

## 工具清单

| 工具                                                                         | 用途                                        | 写入        |
| ---------------------------------------------------------------------------- | ------------------------------------------- | ----------- |
| `lantern_mcp_tools` / `lantern_mcp_call`                                     | 发现并复用当前空间外接 MCP 工具             | 调用可写    |
| `lantern_capabilities`                                                       | 查询版本、能力域、功能开关和契约版本        | 否          |
| `lantern_model_status`                                                       | 查询脱敏模型能力与本机 Ollama 健康状态      | 否          |
| `lantern_api_import_openapi` / `lantern_api_run_preview`                     | 导入 OpenAPI / Swagger 或校验 API 场景      | 否          |
| `lantern_api_run_submit` / `list` / `get` / `cancel`                         | 提交、查询和停止 HTTP API 场景运行          | 是          |
| `lantern_perf_import_script` / `lantern_perf_run_preview`                    | 静态导入 k6 / JMeter / Locust 或校验场景    | 否          |
| `lantern_perf_run_submit` / `list` / `get` / `cancel`                        | 显式确认、提交、查询和停止 HTTP 性能运行    | 是          |
| `lantern_quality_plan_preview`                                               | 校验质量门禁计划，不保存、不评估            | 否          |
| `lantern_quality_plan_create` / `update` / `list` / `get`                    | 创建、更新和读取测试计划                    | 创建/更新是 |
| `lantern_quality_manual_check`                                               | 更新手工核对项并增加计划 revision           | 是          |
| `lantern_quality_evaluate`                                                   | 确定性评估并归档门禁快照                    | 归档是      |
| `lantern_quality_signoff`                                                    | 绑定当前摘要提交发布签核                    | 是          |
| `lantern_quality_trend`                                                      | 查询质量趋势和发布建议分布                  | 否          |
| `lantern_credential_preview`                                                 | 校验凭据引用和治理属性，不保存              | 否          |
| `lantern_credential_register` / `update` / `rotate` / `delete`               | 登记、修改、记录轮换或删除引用              | 是          |
| `lantern_credential_list` / `get`                                            | 查询引用、健康、用途、环境与脱敏位置        | 否          |
| `lantern_executor_policy_list` / `save` / `delete`                           | 读取、维护或删除 Executor Policy            | 写入是      |
| `lantern_credential_preflight` / `audit`                                     | 执行确定性与个人确认预检，读取本机审计      | 预检留痕是  |
| `lantern_asset_version_publish` / `list` / `get` / `file`                    | 发布、查询不可变跨空间资产版本              | 发布是      |
| `lantern_asset_version_diff` / `preview` / `installations`                   | 比较版本、生成安装预览、读取安装历史        | 否          |
| `lantern_asset_version_apply`                                                | 带预览 revision 显式安装或回滚              | 是          |
| `lantern_asset_version_drift` / `lantern_asset_sync_policy_list`             | 检查本地漂移、读取同步策略与到期时间        | 否          |
| `lantern_asset_sync_policy_save` / `run`                                     | 保存策略、立即同步并返回冲突预览            | 是          |
| `lantern_asset_retention_preview` / `prune`                                  | 预览或显式确认清理旧版本                    | 清理是      |
| `lantern_knowledge_*`                                                        | 检索、读写、分类、生成上下文 / 校验 / 入库  | 写入是      |
| `lantern_todos` / `lantern_tasks` / `lantern_report_*`                       | 待办任务 CRUD、汇报选材 / 预览 / 归档       | 写入是      |
| `lantern_pm_records` / `lantern_life_records` / `lantern_life_plan_review`   | 本地项目 / 人生 CRUD、关系调整与 OKR 审阅   | 写入是      |
| `lantern_workflow_batch_preview` / `apply`                                   | 技能 / 模板批量差异、冲突与确认应用         | apply 是    |
| `lantern_uiauto_platform_*`                                                  | 探测、受控原生 App / 小程序会话、动作与脚本 | 会话是      |
| `lantern_uiauto_platform_run_*` / `platform_batch_*`                         | 持久运行、统一 Job、批次、平台证据与取消    | 运行/批次是 |
| `lantern_job_submit` / `get` / `events` / `wait` / `cancel`                  | 提交、观察和取消统一异步 Job                | 提交/取消是 |
| `lantern_job_pause` / `handoff` / `resume`                                   | 暂停、人工接管和从检查点恢复 Job            | 是          |
| `lantern_agent_trajectory_export`                                            | 将人工确认通过的 Agent 轨迹预览为脚本       | 否          |
| `lantern_job_evidence` / `lantern_job_evidence_read`                         | 索引并读取任务截图、报告、日志和运行记录    | 否          |
| `lantern_job_bundle`                                                         | 汇总 Job、事件和证据引用为 Run Bundle       | 否          |
| `lantern_case_automation_run_list` / `summary`                               | 分页列出批次，读取四维汇总和资源用量        | 否          |
| `lantern_case_automation_run_retry` / `compare`                              | 仅重跑失败子集，比较两个批次的恢复或回归    | 重跑是      |
| `lantern_case_automation_flaky_list` / `flaky_get`                           | 查询 Flaky、耗时、定位器与隔离证据          | 否          |
| `lantern_case_automation_case_isolate` / `case_release`                      | 隔离或恢复自动化用例并记录 revision 证据    | 是          |
| `lantern_case_automation_review_create` / `review_list` / `review_get`       | 创建和读取人工复核任务                      | 创建是      |
| `lantern_case_automation_review_rerun` / `review_decide`                     | 受控证据重跑并提交人工复核结论              | 是          |
| `lantern_case_automation_governance_suggestions`                             | 查询频繁自愈步骤与稳定标识建议              | 否          |
| `lantern_case_automation_reexplore_create` / `list` / `get`                  | 从失败或隔离证据创建和读取重新探索请求      | 创建是      |
| `lantern_case_automation_repair_preview` / `list` / `get`                    | 预览脚本修复候选、哈希与行级 diff           | 本地草稿    |
| `lantern_case_automation_repair_apply` / `reject`                            | 显式确认应用或拒绝脚本修复候选              | 是          |
| `lantern_case_automation_trigger_list` / `runs`                              | 分页查看触发器和调用回执                    | 否          |
| `lantern_case_automation_trigger_save` / `delete` / `run`                    | 管理触发器并本地手动执行                    | 是          |
| `lantern_run_bundle_export` / `list` / `get`                                 | 导出、列出或读取离线 Run Bundle v2          | 导出为是    |
| `lantern_run_bundle_diff` / `trend`                                          | 比较两次运行或汇总跨运行质量趋势            | 否          |
| `lantern_run_bundle_resources` / `resource_read`                             | 分页读取 Bundle 资源索引与脱敏文本          | 否          |
| `lantern_run_bundle_replay_preview` / `replay_start`                         | 预览失败步骤重放，或启动全新的受控重放 Run  | 启动为是    |
| `lantern_oracle_providers`                                                   | 查看脱敏后的连接器能力与配置 revision       | 否          |
| `lantern_oracle_provider_preview` / `provider_apply`                         | 校验、预览并按 revision 保存连接器配置      | 保存为是    |
| `lantern_oracle_query`                                                       | 通过只读连接器采集证据引用                  | 否          |
| `lantern_oracle_evidence_list` / `evidence_read`                             | 分页列出持久化的脱敏证据摘要、正文与摘要值  | 否          |
| `lantern_oracle_evaluate`                                                    | 按结构化断言返回确定性通过 / 失败 / 待确认  | 否          |
| `lantern_oracle_fixture_preview`                                             | 校验 SQLite / HTTP / 文件夹具计划与审批     | 本地草稿    |
| `lantern_oracle_fixture_apply`                                               | 按 revision 执行受控写入并持久化账本        | 是          |
| `lantern_oracle_approval_get`                                                | 读取高风险写入的人工审批状态与有效期        | 否          |
| `lantern_oracle_audit_list`                                                  | 读取审批、授权消费、写入和清理审计事件      | 否          |
| `lantern_oracle_fixture_cleanup`                                             | 按账本逆序清理精确主键、HTTP 资源与文件     | 是          |
| `lantern_oracle_fixtures` / `fixture_get`                                    | 列出或读取持久化夹具账本和清理告警          | 否          |
| `lantern_status` / `lantern_space_list`                                      | 检查服务和活动空间                          | 否          |
| `lantern_requirement_prepare`                                                | 启用需求链路插件、补种并迁移技能            | 是          |
| `lantern_skill_list` / `lantern_skill_load` / `lantern_skill_validate`       | 查看启用技能、加载规则、校验输出            | 否          |
| `lantern_requirement_list` / `lantern_requirement_sources`                   | 浏览需求文档和可分析来源                    | 否          |
| `lantern_requirement_import`                                                 | 将本地需求文档导入 Lantern                  | 是          |
| `lantern_requirement_context`                                                | 读取来源正文、分析规则和输出契约            | 否          |
| `lantern_requirement_analysis_list`                                          | 列出已有分析、来源、状态和版本              | 否          |
| `lantern_requirement_analysis_get`                                           | 读取最新分析及 `revision`                   | 否          |
| `lantern_requirement_analysis_save`                                          | 新建分析或完整保存拆解结果                  | 是          |
| `lantern_requirement_analysis_delete`                                        | 批量删除需求分析记录                        | 是          |
| `lantern_requirement_story_patch`                                            | 增量修改一条用户故事                        | 是          |
| `lantern_requirement_story_delete`                                           | 删除一条故事并清理关联测试点                | 是          |
| `lantern_requirement_review_context`                                         | 读取故事、来源正文和审查规则                | 否          |
| `lantern_requirement_review_save`                                            | 保存故事审查结果                            | 是          |
| `lantern_testpoints_context`                                                 | 读取故事、测试点规则和输出契约              | 否          |
| `lantern_testpoints_save`                                                    | 保存测试点报告                              | 是          |
| `lantern_requirement_breakdown_list`                                         | 浏览和过滤本地需求拆解 XMind                | 否          |
| `lantern_requirement_breakdown_get`                                          | 读取拆解条目和最新 XMind 内容               | 否          |
| `lantern_requirement_breakdown_import`                                       | 导入 Codex 可访问的本地 XMind               | 是          |
| `lantern_requirement_breakdown_backfill_candidates`                          | 查找可补录且未入库的历史分析                | 否          |
| `lantern_requirement_breakdown_record_analysis`                              | 从历史需求分析生成并补录 XMind              | 是          |
| `lantern_requirement_breakdown_retry`                                        | 重新生成缺失的自动 XMind                    | 是          |
| `lantern_requirement_breakdown_update`                                       | 修改显示标题或备注并同步文件名              | 是          |
| `lantern_requirement_breakdown_open`                                         | 用系统默认程序打开本地 XMind                | 否          |
| `lantern_requirement_breakdown_delete`                                       | 删除条目并把文件移入系统废纸篓              | 是          |
| `lantern_business_map_list` / `lantern_business_map_get`                     | 查看业务系统、目录、功能和流程              | 否          |
| `lantern_business_login_status`                                              | 查看登录方式、密码和登录态状态              | 否          |
| `lantern_business_login_start` / `complete` / `cancel`                       | 使用已保存配置验证、完成或取消登录          | 是          |
| `lantern_business_material_list` / `upload` / `delete`                       | 管理业务地图本地识别资料                    | 是          |
| `lantern_business_system_save` / `lantern_business_system_delete`            | 新建、修改、删除业务系统                    | 是          |
| `lantern_business_directory_save` / `lantern_business_directory_delete`      | 新建、修改、删除功能目录                    | 是          |
| `lantern_business_tree_move`                                                 | 移动目录或功能并调整同级顺序                | 是          |
| `lantern_business_function_save` / `lantern_business_function_delete`        | 新建、修改、删除业务功能                    | 是          |
| `lantern_business_flow_save` / `lantern_business_flow_delete`                | 新建、修改、删除业务流程                    | 是          |
| `lantern_business_assistant_get` / `wait` / `context`                        | 查看会话、等待结果或读取调用方兜底上下文    | 否          |
| `lantern_business_assistant_send`                                            | 启动目录或流程识别                          | 是          |
| `lantern_business_assistant_stop` / `lantern_business_assistant_reset`       | 停止或重置 AI 会话                          | 是          |
| `lantern_business_assistant_apply`                                           | 应用等待确认的目录 / 流程草案               | 是          |
| `lantern_case_execution_files` / `lantern_case_execution_cases`              | 列出用例文件、执行列和单条明细              | 否          |
| `lantern_case_execution_login_start` / `complete`                            | 打开登录页并由用户完成手动登录              | 是          |
| `lantern_case_execution_start`                                               | 启动单条用例 AI 浏览器执行                  | 是          |
| `lantern_case_execution_get` / `wait`                                        | 读取进度、日志和待确认结果                  | 否          |
| `lantern_case_execution_stop`                                                | 停止当前单条执行并保留证据                  | 是          |
| `lantern_case_execution_apply`                                               | 人工确认后写回已有执行列                    | 是          |
| `lantern_case_execution_sync_stats`                                          | 预览或明确同步到用例执行统计                | 是          |
| `lantern_case_blindspot_context`                                             | 读取场景补全条目、文件哈希和补全状态        | 否          |
| `lantern_case_blindspot_save`                                                | 按文件哈希保存模型探测到的补全候选          | 是          |
| `lantern_case_blindspot_draft` / `apply`                                     | 预览并确认写回场景补全                      | 是          |
| `lantern_test_report_context`                                                | 读取真实用例、统计、执行记录与报告缺口      | 否          |
| `lantern_test_report_draft` / `apply`                                        | 校验报告草稿并原子写入目标报告              | 是          |
| `lantern_memory_suggestion_context`                                          | 读取 Lantern 记忆建议和 revision            | 否          |
| `lantern_memory_suggestion_draft` / `apply`                                  | 预览并批量采纳或拒绝 Lantern 记忆建议       | 是          |
| `lantern_case_generation_setup`                                              | 显示类型、需求、故事、测试点和上下文配置    | 否          |
| `lantern_case_generation_context` / `validate` / `save`                      | 按类型生成、校验并保存用例文件              | 保存为是    |
| `lantern_uiauto_projects` / `project_mount` / `project_update`               | 查看、挂载或配置现有 UI 自动化项目          | 写为是      |
| `lantern_uiauto_project_scaffold_preview` / `scaffold_create`                | 预览或生成 UI 自动化项目骨架                | 创建为是    |
| `lantern_uiauto_project_setup_start` / `get` / `stop`                        | 安装项目依赖并读取安装进度                  | 是          |
| `lantern_case_automation_cases` / `iterations` / `status`                    | 读取功能用例、iteration 和自动化状态        | 否          |
| `lantern_case_automation_assess` / `apply`                                   | 评估功能用例并应用自动化用例与 UI Plan      | 是          |
| `lantern_case_automation_flows` / `flow_preview`                             | 读取或预览冒烟 / 回归流程、检查点和地图补丁 | 否          |
| `lantern_case_automation_flow_create`                                        | 写入流程、iteration 脚本和业务地图补充      | 是          |
| `lantern_case_automation_run` / `run_get` / `run_wait` / `run_stop`          | 正式运行、等待和停止自动化批次              | 运行写为是  |
| `lantern_uiauto_agent_session_get` / `open` / `snapshot` / `action` / `wait` | 读取会话并探索目标系统                      | 操作为是    |
| `lantern_uiauto_agent_screenshot`                                            | 截图并在明确授权时向视觉模型返回 PNG 证据   | 否          |
| `lantern_uiauto_visual_capture`                                              | 捕获确定性视觉观察，不自动设置基线          | 本地证据    |
| `lantern_uiauto_visual_anchor_capture`                                       | 保存元素裁剪图、视觉签名和既有语义定位器    | 本地证据    |
| `lantern_uiauto_visual_anchor_resolve`                                       | 在同视口 / 区域用视觉辅助解析语义定位器     | 否          |
| `lantern_uiauto_visual_anchors`                                              | 读取锚点详情或分页列表                      | 否          |
| `lantern_uiauto_visual_anchor_prune`                                         | 确认清理过期视觉锚点及图片                  | 是          |
| `lantern_uiauto_visual_object_capture`                                       | 保存 Canvas / 图表 / 地图 / 上传预览证据    | 本地证据    |
| `lantern_uiauto_visual_object_compare`                                       | 比较两次同类型视觉对象                      | 否          |
| `lantern_uiauto_visual_objects`                                              | 读取对象详情或分页列表                      | 否          |
| `lantern_uiauto_visual_object_prune`                                         | 确认清理过期视觉对象证据                    | 是          |
| `lantern_uiauto_visual_baselines` / `baseline_get`                           | 读取视觉基线与当前 revision                 | 否          |
| `lantern_uiauto_visual_baseline_set` / `baseline_delete`                     | 按 revision 设置、替换或删除视觉基线        | 是          |
| `lantern_uiauto_visual_compare` / `comparisons`                              | 比较截图并读取内容 / 布局 / 噪声区域        | 本地证据    |
| `lantern_uiauto_visual_image` / `lantern_uiauto_visual_prune`                | 按需读取视觉图片或清理过期无引用证据        | 清理是      |
| `lantern_uiauto_accessibility_scan`                                          | 扫描 WCAG、对比度和键盘焦点                 | 本地证据    |
| `lantern_uiauto_accessibility_audits`                                        | 读取审计详情或分页历史                      | 否          |
| `lantern_uiauto_accessibility_prune`                                         | 确认清理过期无障碍审计                      | 是          |
| `lantern_uiauto_matrix_profiles`                                             | 读取浏览器、响应式视口和设备矩阵预设        | 否          |
| `lantern_uiauto_matrix_run`                                                  | 启动独立目标串行矩阵运行                    | 是          |
| `lantern_uiauto_matrix_runs` / `matrix_get`                                  | 分页读取矩阵摘要或逐目标测试详情            | 否          |
| `lantern_uiauto_matrix_stop`                                                 | 停止当前矩阵目标并保留已完成证据            | 是          |
| `lantern_uiauto_matrix_compare`                                              | 比较两轮矩阵的目标配置和测试结果变化        | 否          |
| `lantern_uiauto_matrix_prune`                                                | 确认清理过期且非活动的矩阵运行              | 是          |
| `lantern_uiauto_platforms`                                                   | 查询四类平台适配器的真实能力与依赖边界      | 否          |
| `lantern_uiauto_agent_observations` / `observation` / `observation_diff`     | 按 ID、运行、步骤读取或比较落盘页面观测     | 否          |
| `lantern_uiauto_agent_observation_delete`                                    | 删除明确点名的历史观测                      | 是          |
| `lantern_uiauto_agent_probe` / `save` / `emit` / `verify` / `write`          | 绑定定位器、预览、试跑并写入项目            | 写为是      |
| `lantern_uiauto_agent_close`                                                 | 关闭探索浏览器并保留会话                    | 是          |

## 能力发现与异步 Job

`lantern_capabilities` 返回服务版本、stdio 传输、兼容策略、19 个能力域（其中数据 Oracle 为 beta）、当前功能开关以及自动化 / 观测 / 截图 / 视觉差异 / 视觉锚点 / 视觉对象 / 无障碍 / 浏览器矩阵 / 跨平台适配 / 模型 / 接口测试 / 性能测试 / 质量门禁 / 凭据治理 / 跨空间资产版本 / 外部缺陷适配 / Job / 队列 / 证据 / Oracle / 运行追踪契约版本。当前启用持久化 Oracle 证据、SQLite / HTTP / 文件受控夹具、Agent 网络模拟、高风险审批、写审计、Run Manifest、离线 Bundle v2、用量追踪、失败诊断、步骤关联、Run Diff、趋势、分页资源、受控重放、持久任务队列、批次分片、失败子集重跑、批次汇总、比较、分页、手动 / API/CI / 定时触发、定位器受控自愈、Flaky 指标、用例隔离与复核重跑、频繁自愈治理建议、重新探索、脚本修复候选、受控视觉差异、视觉锚点、视觉对象证据、WCAG / 键盘无障碍审计、浏览器 / 设备矩阵、跨平台适配与持久运行 / 批次 / 证据、本机模型、HTTP API 深度执行、多步骤性能执行、质量门禁、凭据治理、本机跨空间资产版本、知识库服务、个人工作 CRUD、项目关系批量预览、OKR 审阅、工作汇报选材、技能 / 模板批量预览和无头领域档；`modes.managedJobKinds` 为 `automation_batch / agent_run / queue_batch / queue_task`，其中 `queue_task` 支持 `api_run / perf_run / platform_run`。`contracts.api` 返回请求体类型、条件 / 循环 / 并行、脚本限额与安全边界，`contracts.performance` 返回多步骤 VU、时间序列、监控、导入、指标与负载确认边界，`contracts.externalDefectAdapters` 明确凭据引用、只读识别与显式提交边界。客户端应先读取真实能力状态，不要把未知工具或未启用的能力当成可用。

`lantern_model_status` 只返回提供商 ID / 名称 / 类型、模型、脱敏主机、配置状态、声明的上下文窗口与工具 / 视觉能力，以及本机 Ollama 健康摘要；不会返回 API Key、Cookie、密码或原始私有配置。默认 `probe=true` 时会只读探测 Ollama 版本和已安装模型，传 `probe=false` 可关闭探测。原生探测只允许 loopback，不跟随重定向；远程 Ollama 按 OpenAI-compatible 提供商接入。

统一 Job 契约定义 `queued / running / paused / waiting_user / succeeded / failed / blocked / cancelled` 八种状态及合法转换。`lantern_job_submit` 接受四类任务，并强制要求稳定 `idempotencyKey`；相同键重复提交会返回原任务，不会重复启动：

- `automation_batch`：传入 `automationCaseIds`、可选环境和 `shardPolicy`；分片参数同时影响直接运行与统一 Job 提交。
- `agent_run`：传入 `goal`、`url` 和可选 `acceptanceCriteria` 启动目标驱动 Agent；也可传入 `casePath`、`rowIndex`、`url` 执行单条已有用例。两种入口都可设置登录态、允许来源、网络模拟规则、关联夹具和预算。
- `queue_batch`：传入 `casePath`、`expectedFileHash`、`caseIds`、`environment`，以及可选引擎、项目、测试任务、准备 / 清理任务和目标文件。
- `queue_task`：传入 `queueKind / payload / requirements / resources / priority / maxAttempts` 等队列参数，映射为 `job_task_*`；`queueKind` 支持 `agent_run / automation_batch / case_item / case_execution_plan / custom`。MCP 支持 `get / events / wait / cancel`，当前不支持 `pause / resume`；通用任务需要显式启动与类型 / 能力匹配的 Worker。

`lantern_job_get` 返回统一状态、序号、预算和资源绑定；`lantern_job_events` 按 `afterSeq` 增量读取事件；`lantern_job_wait` 只做本轮便捷轮询，不代表任务生命周期依赖 MCP 连接。`lantern_job_cancel` 会请求对应执行器停止。Agent 预算可限制 `maxRounds / maxTools / maxElapsedMs / maxRepeatedActions / maxTokens / maxToolErrors / maxEstimatedCost`，费用估算可配置 `inputCostPerMillion / outputCostPerMillion`；达到限制会记录 `run.budget` 事件并返回阻塞结果，不会继续尝试。

`queue_batch` 和 `agent_run` 支持暂停后从检查点恢复；普通暂停会关闭浏览器，恢复时沿用已用预算并重新打开会话，要求 Agent 重新观察，不能继续假定旧 `ref` 有效。`lantern_job_handoff` 用于运行中的人工接管：模型停止推进，但有头浏览器保持打开；用户处理后调用 `lantern_job_resume` 并传入 `note`，Agent 在保留剩余预算的前提下从当前页面继续。自动化批次不支持中途暂停。等待人工确认或人工接管的 Agent 都映射为 `waiting_user`，确认结果后映射为成功、失败或阻塞；不支持的操作会明确返回 `409`，不能把冲突报告成暂停成功。

目标驱动 `agent_run` 不要求测试用例文件，也不回写业务表格。Agent 围绕业务目标反复执行“观察页面 → 决策 → 工具 → 再观察”，只有真实页面证据支持时才允许返回“通过”，证据不足或触及安全边界时返回“阻塞”，最终由人工确认结果；其 `resource.type` 为 `goal_run`。

工具失败、弹窗、登录失效、慢加载、旧引用、空页面和 URL 流程分支变化会产生有界的恢复建议事件 `run.recovery`：Agent 被要求先重新观察，登录失效时不得反复点击登录而应请求人工接管或阻塞，进入新流程分支后按当前页面重新规划。恢复建议只影响下一步动作，不会把失败自动改写成通过。固定回归脚本 `tests/benchmarks/agent-recovery-benchmark.mjs` 在真实 Chromium 中验证登录失效、意外对话框、慢加载和流程分支变化。

目标 Agent 运行记录定位器探测和断言工具。只有 `status=confirmed` 且人工确认结果为“通过”的运行，才允许调用 `lantern_agent_trajectory_export` 生成步骤 IR 与 Playwright TypeScript / pytest 代码预览。字面量输入会转换成 `${LANTERN_INPUT_n}` / `${LANTERN_SELECT_n}` 环境变量占位；缺少唯一定位器或显式断言的动作会被跳过并在 `warnings / skipped` 中说明，不会臆造 CSS 或自动写入项目。

`lantern_job_evidence` 返回统一证据引用：`agent_run` 可列出执行截图、真实存在的 trace 和运行记录，`automation_batch` 可列出逐用例报告、日志、trace 和批次记录，`queue_batch` 可列出已完成用例的运行记录及计划报告 / 日志，`platform_run` 可列出平台 screenshot、UI hierarchy / component tree 和运行记录。`lantern_job_evidence_read` 对文本支持 `offset / maxBytes`，截图以 MCP 图片内容返回并限制 8MB；只允许读取当前 Lantern 服务 `/__tb_*` 范围内的资源。`lantern_job_bundle` 汇总当前 Job、增量事件和证据引用，生成带 SHA-256 的版本化 Run Bundle；它不内嵌大文件，具体内容仍按需读取。没有真实 URI 的 trace 不会凭空出现在清单中。

## 持久队列与本地 Worker

`/__tb_queue` 提供持久化任务控制面：Worker 注册与心跳、幂等入队、按状态 / 类型 / 项目 / 环境 / Worker 查询、事件增量读取、原子领取、进度上报、租约续期、完成、取消与取消确认、释放和过期租约回收。任务、Worker、租约和事件保存在当前空间 `.lantern/local/queue/` 的 SQLite 数据库中。

Store 与 HTTP 两种传输共用同一任务协议。Worker 支持最大并发、能力匹配、按任务类型领取、按显式资源键互斥、优先级、尝试次数、取消传播和失败收尾，并在启动时回收过期租约。Worker 只领取自己已注册执行器的任务类型，不会误领其他通用 `queue_task`；Worker 必须确认取消，运行中状态不会因“取消已请求”而提前报告为成功或取消完成。

写请求要求来自当前 Lantern 页面或本地 Worker 的同源调用。任务载荷拒绝看起来像密码、Token、Cookie 或私钥的明文字段；统一 Job 摘要只返回任务类型、项目、环境、角色、进度、阶段、尝试次数、Worker 和取消标记，不展开敏感载荷。

`queue_task` 使用 `job_task_*` 映射到统一 Job 生命周期；MCP 通过现有 `lantern_job_submit / get / events / wait / cancel` 管理。`cancelling` 在统一 Job 中映射为 `running`，并保留 `resource.status` 与 `cancelRequested`。当前 `queue_task` 不支持 `pause / resume` 或人工接管。

Case Execution Plan 与自动化批次已经接入同一队列。计划启动会创建 `case_execution_plan` 持久任务，批次按分片创建一个或多个 `automation_batch` 持久任务；停止排队任务时直接取消，执行中任务先确认运行进程停止再确认取消。计划项与批次项保留检查点，Worker 领取过期租约后可从未完成项继续，已经等待人工确认的结果不会因重启丢失。自动化项目使用 `project:<id>`，计划与批次使用 `environment:<name>`、`account:<role>` 等公开标识作为互斥资源，凭证值不进入任务载荷。

本地 Worker 默认随 `lantern web` 或 `pnpm dev` 自动启动，默认并发 2。设置 `LANTERN_QUEUE_WORKER_AUTOSTART=0` 可关闭自动启动，`LANTERN_QUEUE_WORKER_CONCURRENCY=4` 可调整初始并发。还可通过 `GET /__tb_queue/worker/local` 查询状态，通过 `POST /__tb_queue/worker/local/start` / `stop` 显式控制；启动请求可传 `maxConcurrency`，停止请求可传 `abortInFlight`。切换数据空间后，可对新空间再调用一次启动接口。面板直接触发的旧式自动化运行继续使用原有并发保护，队列托管运行则由 Worker 并发与资源键控制。

当前边界：定时触发当前为固定间隔并带可选首次时间，不解析 cron 表达式；本地 Worker 先行，远程 Worker 继续复用同一队列协议。

## HTTP API 测试执行

先开启「接口测试执行」插件，再用 `lantern_api_import_openapi` 静态导入 OpenAPI 3.x / Swagger 2.0 JSON 或 YAML，或用 `lantern_api_run_preview` 校验场景，或直接通过 `lantern_api_run_submit` / `lantern_job_submit(queueKind="api_run")` 提交。场景由 `baseURL`、可选 `allowedOrigins / variables`、`requests` 组成；每个请求必须包含至少一条 `assertions`。变量支持 `{{name}}`，凭据使用 `{{env:NAME}}`，从进程环境或空间 `.env` 读取且不返回。

提交返回 `runId` 和统一 `queue_task` Job。后续可用 `lantern_job_get / events / wait / cancel` 观察队列生命周期，用 `lantern_api_run_get` 读取逐步请求、状态码、耗时、断言和脱敏响应，用 `lantern_api_run_cancel` 停止；`lantern_job_evidence` 对 `api_run` 提供 `api-run-record`，可纳入 Run Bundle。

默认从 `baseURL` 自动授权一个 origin；绝对 URL 与重定向目标都必须显式列入 `allowedOrigins`。跨 origin 重定向会移除 Authorization，未授权跳转阻断运行。敏感请求头 / query / body 字段和变量只接受环境引用或敏感名称的响应提取变量，直接明文在预览或提交时拒绝。响应正文最多读取 2MB，运行证据裁剪为 64KB；Authorization、Cookie、Set-Cookie、API Key、Token、密码、敏感查询参数和敏感 JSON 字段均不返回。

请求支持 `bodyType=json / text / form / multipart / graphql`，单字段 multipart 上限 512KB；`when` 可条件跳过，`repeat.count / concurrency / forEach` 可在 50 次循环和 10 并发上限内重复或并行，`script.preRequest / postResponse` 最长 20,000 字符并限制危险宿主访问。OpenAPI 导入只返回待审阅场景，不执行文档中的脚本或请求。当前不提供 gRPC；性能负载由独立能力执行。

## HTTP 性能测试执行

先开启「性能测试执行」插件，可用 `lantern_perf_import_script` 静态导入 k6 / JMeter / Locust，再用 `lantern_perf_run_preview` 校验场景，或通过 `lantern_perf_run_submit` / `lantern_job_submit(queueKind="perf_run")` 提交。导入不保存来源脚本、不执行动态逻辑，无法映射的阈值、请求体或逻辑会明确警告。预览只规范化 JSON，不发出请求；真正提交必须独立传入 `confirmLoad=true`，该确认不能由预览成功或模型自然语言代替。

场景由 `baseURL`、可选 `allowedOrigins / variables / expectedStatuses`、`steps`（或兼容的单 `target`）、`load`、`monitoring` 和确定性 `thresholds` 组成。固定并发 VU 每轮按顺序执行完整步骤链并在步骤间传递提取变量，最多 50 步；`concurrency` 1–100、`durationSeconds` 1–3600、`maxRequests` 最多 200,000。HTTP 请求复用 API 测试的变量、`{{env:NAME}}`、敏感字段引用、受控脚本、origin 白名单和重定向逐跳校验。

提交返回 `runId` 与统一 `queue_task` Job，队列类型为 `perf_run`，同一 origin 使用 `api-origin:<origin>` 资源键，因此与 API 任务及同源性能任务互斥，`maxAttempts=1`，失败后不会自动重放真实负载。`lantern_perf_run_get` 读取进度、RPS、延迟 / 错误、`timeSeries`、`stepMetrics`、`monitoring` 与阈值；时间序列约每 500ms 采样、最多 7201 点。`monitoring` 最多 4 个 webhook，只接收脱敏计数摘要；投递失败返回 `monitoringErrors` 并把运行标为失败。

阈值类型为 `errorRate / successRate / requestsPerSecond / meanLatencyMs / p50LatencyMs / p90LatencyMs / p95LatencyMs / p99LatencyMs / maxLatencyMs / failedRequests / completedRequests`，操作符为 `less_than / less_than_or_equal / greater_than / greater_than_or_equal / equals / not_equals`。默认只有 2xx 成功，可用 `expectedStatuses` 显式声明；全部阈值通过且没有未受错误率 / 成功率阈值管理的失败或收尾中止才是 `passed`。响应最多消费 64KB，流量口径为实际读取字节；持续时长到达后，在途请求最多再等待 2 秒，仍未完成则计入 `abortedRequests` 并使结果失败。

场景、时间序列与结果保存在 `.lantern/local/perf-runner/runs/`。`lantern_job_evidence` 对 `perf_run` 提供 `perf-run-record`，可纳入 Run Bundle。仍不支持分布式压测机、远程 Worker 或内置 APM 厂商 SDK；导入器不执行任意来源脚本。

## 质量门禁

先开启「质量门禁」插件。该能力适用于个人使用，模式为 `personal-single-user`，`teamMode=false`，不创建团队成员、角色权限、多人审批或组织视图。`lantern_quality_plan_preview` 只校验计划；`lantern_quality_plan_create` 使用幂等键保存，`update` 必须匹配 `expectedRevision`。计划项可引用当前空间真实的 `api_run / perf_run / case_execution_plan / automation_batch / case_execution_run / platform_run / platform_batch`，或用 `manual_check` 加入发布说明、风险和回滚核对。

门禁由 `minimumPassRate / maxFailed / maxBlocked / maxPending / maxSkipped / requireEvidence` 确定性计算。阻塞和缺失合并计入阻塞上限；模型已经产出结果但单条执行仍处于 `awaiting_confirmation` 时只算 pending，不能直接通过。`lantern_quality_manual_check` 更新手工核对并增加 revision；失败或阻塞必须填写说明。`lantern_quality_evaluate` 重新读取真实源、保存归档快照并返回 `passed / failed / blocked / pending` 与 `go / no_go / hold`。

发布签核通过 `lantern_quality_signoff` 完成：必须显式传 `confirmRelease=true`、`expectedRevision` 和当前 `expectedEvaluationDigest`，并明确选择 `approved / rejected`。`approved` 只允许确定性门禁 `passed`。计划、手工项或真实源变化导致摘要变化后，旧签核会变为 `stale`，必须重新评估。`lantern_quality_plan_get` 返回逐项真实状态、六条规则、证据摘要与签核有效性；`lantern_quality_plan_list / trend` 汇总计划和显式归档的评估趋势。

计划、评估归档和趋势保存在 `.lantern/local/quality-gates/`。单条执行若需离线完整证据，应同时导出对应 Run Bundle；质量计划只保存引用、聚合摘要与发布结论，不复制完整证据正文。当前不支持团队成员、角色权限、多人审批、远程评论或企业目录。

## 凭据治理

先开启「凭据治理」插件。该能力固定为个人模式 `personal-single-user / teamMode=false`，不创建团队成员、角色权限、组织视图或多人审批。`lantern_credential_preview` 只校验并返回脱敏提示；`lantern_credential_register` 用幂等键登记引用；`update / rotate / delete` 必须匹配 `expectedRevision`。可登记 `env` 环境变量名、`secret_file`、`storage_state` 或 `provider_ref`（`env:NAME / secret:名称`），并声明用途、环境、风险、轮换周期和到期日期。请求顶层包含 `secret / value / password / token / apiKey / authorization / cookie` 等明文字段会被拒绝；返回不包含秘密值，本地文件仅显示 `<local-file>/文件名`。

`lantern_executor_policy_save` 为 `api_run / perf_run / ui_automation / case_execution / oracle / model` 保存允许环境、绑定引用、启用状态、确认要求和 `enforcementMode=off / warn / enforce`。默认 `off` 不改写或拦截旧执行；`warn` 只记录真实执行观察；`enforce` 在 API、性能、UI 自动化 / 自动化批次、用例执行 / 目标 Agent / 执行计划、Oracle 与可受控服务端模型入口强制判定，并返回 `CREDENTIAL_EXECUTION_BLOCKED` 或 `CREDENTIAL_CONFIRMATION_REQUIRED`。`lantern_credential_preflight` 确定性返回 `allow / warn / confirm / block`：策略缺失或停用、环境不允许、引用用途或环境不匹配、引用不存在或过期会阻断；轮换到期在高风险与生产环境阻断；生产环境、高风险凭据或策略要求确认时先返回 `confirm`，传 `confirmHighRisk=true` 后得到允许并生成 10 分钟、绑定执行器 / 环境 / 策略 revision 的一次性本机授权，enforce 真实执行成功时自动消费。也可在本地 HTTP 执行请求中传 `confirmCredentialUse=true`。审计记录登记、修改、轮换、删除、策略保存、预检与真实门禁结果，不保存秘密值或本机绝对路径。

治理 registry、短期授权与审计保存在 `.lantern/local/credential-governance/`。模型入口现统一经过本机 `/__tb_model_gateway`：浏览器聊天、设置页模型发现、服务端会话与无头调用都解析当前空间 Provider 引用并执行 `model` 门禁；真实 Key 不进入 `models.json`、页面响应或运行记录。`secret:name` 只在本机受限目录解析，模型秘密不自动轮换；通用凭据登记中的外部 `secret:名称` 仍由调用端解析并保持 `unverified`。

## 跨空间版本治理

先开启「跨空间版本治理」插件。该能力只在本机共享模板、技能、业务地图、脱敏证据包、需求文档、功能用例、测试报告、自动化项目和脚本，版本仓库位于用户配置目录 `asset-versions/`，不提供远程同步、远程 HTTP MCP 服务端或团队权限。自动化项目 / 脚本发布会排除密钥、登录态、依赖和运行缓存，恢复到 `自动化项目/版本资产/` 后不会自动执行。

- `lantern_asset_version_publish` 从当前或已登记的本机来源空间发布不可变版本，要求幂等键；`list / get / file` 只读版本元数据与文件。
- `lantern_asset_version_diff` 按文件 SHA-256 比较同类型的两个历史版本。
- `lantern_asset_version_preview` 只生成 30 分钟有效的安装或回滚预览，返回目标空间、目标资产和逐文件新增 / 修改 / 删除 / 未变化摘要。
- `lantern_asset_version_apply` 必须带用户确认过的预览 revision、`confirm=true` 和幂等键。目标在预览后变化会拒绝；覆盖模板、技能或业务地图前自动发布原资产备份版本。证据包只归档到目标空间 `证据包归档/<versionId>/`，不会创建新运行记录。
- `lantern_asset_version_installations` 读取目标空间安装、回滚、前一版本和自动备份版本记录。技能安装保留目标空间插件绑定与启停，业务地图安装保留目标 revision 递增。
- `lantern_asset_version_drift` 比较指定空间当前内容与最近安装哈希。`lantern_asset_sync_policy_save / list / run` 保存和运行定时同步策略：无漂移时可按策略自动升级，本地已改则返回 `conflict` 与预览，不覆盖人工修改。
- `lantern_asset_retention_preview / prune` 按每组最近数量、保留天数和固定版本生成清理候选；安装记录与备份版本受保护，`prune` 必须显式 `confirm=true`。

## 知识库、个人工作与批量工作流

- **知识库**：`lantern_knowledge_search / read / documents` 读取当前空间真实文档；写入、改名和删除都要带最近内容 revision，删除移动到本机可恢复废纸篓。分类维护使用 `lantern_knowledge_categories / category_update`。生成链路为 `generation_context → generation_validate → generation_save`：质量校验通过后仍需 `confirm=true`，保存使用唯一文件名和幂等回执。分类只写 frontmatter，不创建子目录。
- **待办与任务**：`lantern_todos / lantern_tasks` 以 list / create / update / delete 调用现有领域 HTTP 校验，保留日期推导、状态手动锁定、任务关联和完成态语义。
- **项目四类记录**：`lantern_pm_records` 支持项目、迭代、需求、缺陷 CRUD。`batch_preview` 会模拟更新 / 删除并返回引用清理、级联对象和前后数量；`batch_apply` 必须带预览 revision 与 `confirm=true`，状态变化后拒绝。外部缺陷提交工具与本地区块缺陷看板相互独立。
- **人生管理**：`lantern_life_records` 管理六张表；`lantern_life_plan_review` 只读对照年度计划、Objective、KR 任务 / 待办与复盘，返回年度不一致、孤立关联和复盘缺失。
- **工作汇报**：`lantern_report_context` 按日报 / 周报 / 月报或自定义区间读取待办、任务、测试统计和用例执行，每个来源明确为 `ok / empty / missing`；`report_preview` 固化内容与缺口并返回 previewRevision；`report_archive` 必须确认并带目标文件 revision 与幂等键。
- **技能与模板批量变更**：`lantern_workflow_batch_preview` 对技能创建 / 更新和模板文本 / 二进制写入、改名、可恢复删除计算差异与冲突；技能更新要求当前 hash，模板要求当前 revision。`apply` 前重新计算预览，变化或冲突即拒绝；中途失败返回已完成回执，不宣称整批成功。
- **无头工具档**：`lantern-readonly` 只开放领域读取；`lantern` 在非只读权限下开放经领域 API 校验的写入。只读权限自动降档，不允许模型通过提示词绕过。

## 自动化批次分片、重跑与汇总

`lantern_case_automation_run` 默认把批次快照按 `project / role / environment / version` 四个维度确定分组，`maxShardSize` 默认 20、范围 1–100；同组超过上限时顺序切块。可用 `shardPolicy.dimensions` 只选需要隔离的维度。分片身份、用例范围、项目、角色、迭代文件和在批次创建时的元数据快照会固化；运行中修改关联不会改变本次分组的比较口径。每个分片在 `.lantern/local/case-automation/batch-shards/<batchId>/` 保存独立结果，结束后按 `automationCaseId` 合并到批次视图。

多分片任务的资源键按分片内真实项目与角色生成，因此不同项目可在 Worker 并发内同时执行；同项目或同账号仍互斥。单分片批次保留 `environment:<name>` 键。服务重启、租约回收和重复投递都不会重复写入已完成分片；分片内的 `running / interrupted` 项可从断点继续。

读取汇总使用 `lantern_case_automation_run_summary`，返回通过 / 失败 / 跳过 / 未运行数量、四维分布、逐用例状态、分片完成情况，以及 Worker ID、领取次数、排队耗时、执行耗时和 wall time。`lantern_case_automation_run_compare` 只对两个完整批次给出比较结论，列出恢复、回归、仍失败和资源差值；未完成批次返回 `comparable=false`，不会把未运行项当成失败或通过。

`lantern_case_automation_run_retry` 从原批次只选择实际失败项创建新子批次，并记录 `parentBatchId / retryOfBatchId / rootBatchId / generation`。原批次条目和报告不被改写，只追加 `retryBatchIds`；相同幂等键重复重试返回同一子批次。`lantern_case_automation_run_list` 按创建时间倒序分页，可按 `status / rootBatchId / parentBatchId` 查询重试链。HTTP 对应 `/__tb_case_automation/runs`、`/runs/:id/summary`、`/runs/compare` 和 `/runs/:id/retry`。

## 自动化 Flaky、隔离与复核

`lantern_case_automation_flaky_list` / `flaky_get` 直接汇总 `.lantern/local/case-automation/runs/` 中已完成的普通批次和失败重跑，再按 `runId` 关联自动化项目运行记录。`runKind=review` 的复核批次只保留为独立证据，不进入 Flaky 样本。默认窗口为最近 20 次执行，分类使用 `no_history / insufficient / stable / broken / flaky`：至少两次可执行样本且同时有通过和失败才标记 `flaky`。`flakeScore` 由通过 / 失败少数比例与相邻结果切换率各占一半计算，范围为 0–1；同时返回平均 / P95 / 最大耗时和失败分类。

定位器统计来自 `lantern-locator-v2` 运行事件：每个 `lanternAct` 写一条 `locator.resolved`、`locator.self_healed` 或 `locator.unresolved`。正式运行记录将其归并为 `run.locator.measured / resolvedHits / primaryHits / fallbackHits / unresolved`；旧运行没有完整事件时 `measured=false`，只展示已知自愈次数，不把缺失数据算成首选命中。

隔离状态保存在 `.lantern/local/case-automation/stability.json` 并携带整数 `revision`。`case_isolate` 必须填写原因并可以从真实执行历史选择 `evidenceBatchIds`；普通 `run`、失败重试和触发器遇到隔离项会返回 `409 AUTOMATION_CASES_ISOLATED`。只有显式 `includeIsolated=true`，或由复核任务创建的专用批次可以绕过；`case_release` 同样需要最新 `expectedRevision` 和原因。隔离只控制运行资格，不修改原批次、执行记录或来源用例。

`review_create` 只接受存在失败历史的自动化用例，固化最新失败批次 / 运行与当时指标，并设置 1–5 次重跑上限（默认 2）。`review_rerun` 先占用一次额度，再创建一个 `runKind=review` 的证据专用子批次；相同 `idempotencyKey` 返回原批次，次数耗尽返回 `REVIEW_RERUN_LIMIT`。该批次即使通过也只把任务变为 `needs_manual_review`，不会更新自动化关联、流程检查点、自动化用例文件或来源功能用例。`review_decide` 必须由人工提交 `flaky / defect / environment / inconclusive` 和依据，关闭任务但不改写原始失败。HTTP 对应 `/stability/cases`、`/stability/cases/:id/isolate|release`、`/stability/reviews`、`/:id/rerun` 与 `/:id/decision`。

## 频繁自愈、重新探索与修复候选

`governance_suggestions` 按 `automationCaseId + stepId + 首选定位器` 聚合自愈事件，默认至少出现 2 次才提示，5 次以上标为高优先级，并返回稳定 `data-testid`、role、可访问名称与治理说明。建议只读，不修改项目脚本或业务用例。

`reexplore_create` 只接受存在失败历史或隔离状态的自动化用例。它固化最新失败记录、Flaky 指标、隔离状态、频繁自愈建议和聚焦步骤，并创建或复用绑定 `automationCaseId` 的草稿生成会话；不会清空已有 IR，也不会自动写项目。`reexplore_list / get` 返回请求及当前会话状态，后续使用现有 `lantern_uiauto_agent_*` 工具重新探索和写盘。

`repair_preview` 只接受真实成功自愈事件，要求当前生成会话首选定位器仍等于事件中的原首选，并把已验证备选切换为新首选。候选返回项目文件前后哈希、逐文件行级 diff、来源运行和生成会话 IR / Plan 快照；它只保存候选，不写入项目。`repair_apply` 必须显式传 `confirm=true` 和最新 `expectedRevision`，服务端再次校验候选状态、项目文件哈希及生成会话 IR 哈希；任一变化都拒绝整批写入，写入异常会回滚已改文件与会话。应用成功后不自动解除隔离，也不自动运行测试；调用方必须另行复核和运行。`repair_reject` 只更新拒绝状态与原因。完整候选内容保存在 `.lantern/local/case-automation/repairs/`，状态仍统一保存在 `stability.json` 的 revision 中。HTTP 对应 `/stability/suggestions`、`/stability/reexplores`、`/stability/reexplores/:id`、`/stability/repairs`、`/stability/repairs/preview` 与 `/:id/apply|reject`。

## 受控视觉观察与截图差异

`lantern_uiauto_visual_capture` 对当前已打开的探索页面捕获 PNG。捕获会等待字体稳定、禁用动画、隐藏光标、按 CSS 像素缩放，并支持 `fullPage` 或单个 `clip` 区域；未打开浏览器时返回 `409 VISUAL_BROWSER_NOT_OPEN`，不会静默启动空白页。观察保存到当前空间 `.lantern/local/uiauto/visual/observations/`，记录不可变 PNG、SHA-256、宽高、会话语义、脱敏 URL、标题、视口和捕获选项；原始会话截图仍是临时证据。

视觉基线保存在 `visual/baselines.json`，以逻辑 `key` 指向一个观察。`visual_baselines` 返回全局 `revision`；`visual_baseline_set` 必须携带最新 `expectedRevision`，同一 key 已存在时必须显式传 `replaceExisting=true`，重复指向同一观察则为幂等成功。`visual_baseline_delete` 只删除基线引用，不删除历史观察和比较证据。基线图像不受生成会话 7 天清理影响。

`visual_compare` 可以直接用 `sessionId` 捕获新截图，也可以用 `actualVisualId` 比较已有观察。`ignoreRegions` 在比较前按坐标清除动态区域，最多 32 个；返回 `identical / noise / content / layout / mixed` 分类与 `passed / different` 状态，并给出每个变化区域的 bbox、像素数、变化密度和边缘结构相似度。相同尺寸下边缘结构保持一致而颜色 / 内容变化归为 `content`；页面尺寸改变、元素位移或边缘结构消失归为 `layout`；小于 `minRegionPixels` 的少量差异归为 `noise`。这些是确定性启发式，用于证据分流，不替代人工判断。

每次比较保存 `comparison.json` 与 `diff.png`，并引用不可变的 baseline / actual 观察图。结果中的图片地址只用于回查；MCP 不自动内嵌三张图片，需要调用 `lantern_uiauto_visual_image` 明确选择 `baseline / actual / diff` 或视觉锚点 `anchor`，服务端复核 SHA-256 并限制单张模型读取为 8MB。`visual_prune` 必须传 `confirm=true` 和保留天数，只删除过期比较及不再被基线和保留比较引用的观察；当前基线原图始终保留。

HTTP 对应 `/agent/visual/capture`、`/agent/visual/compare`、`/visual/baselines*`、`/visual/comparisons*`、`/visual/observations/:id/image`、`/visual/image` 与 `/visual/prune`。视觉证据最大 16MB / 1200 万像素；模型可见读取上限 8MB。本能力不提供坐标点击；视觉定位只能按下一节的锚点契约辅助语义定位。

## 受控视觉锚点与语义定位

`lantern_uiauto_visual_anchor_capture` 对已打开探索页面中通过唯一语义探测的临时 `ref` 保存元素裁剪 PNG。当前只支持完整位于主文档当前视口内的元素；锚点记录视口、元素区域、脱敏 URL / 标题、既有定位器与备选、强语义指纹、PNG SHA-256 和固定 16×16 RGB 视觉签名，保存在 `.lantern/local/uiauto/visual/anchors/`。采集不会执行动作，也不会自动把图片送入模型。

`lantern_uiauto_visual_anchor_resolve` 要求当前视口与捕获时完全一致。默认 `scope=region`，只搜索锚点区域向四周扩展 `regionPadding` 的范围；显式 `scope=viewport` 才覆盖整个视口。候选必须位于搜索区域内、完整可见且 tag 与锚点一致，并满足 role / testid 兼容。解析按颜色 45%、归一化灰度结构 40%、宽高比 15% 计算视觉分数，默认门槛 0.86、领先边际 0.04；阈值和边际都不足时返回未匹配原因，不猜测。可访问名称变化会以 `nameChanged=true` 报告。

视觉分数只负责筛选候选。匹配后仍复用 `buildCandidateLocators` 与 `verifyCandidates`，要求唯一且指向同一元素，并跳过带 `nth` 的顺序依赖候选和脆弱 CSS；最终返回 `recommended`、可选 `alternatives` 与语义指纹。返回对象和脚本中都不会出现坐标点击参数；参考图只在显式调用 `visual_image(kind=anchor, anchorId=...)` 时返回。`visual_anchors` 支持详情及按会话 / key 分页，`visual_anchor_prune` 必须传 `confirm=true` 与保留天数。HTTP 对应 `/agent/visual/anchor/capture`、`/agent/visual/anchor/resolve`、`/visual/anchors*`、`/visual/anchors/:id/image`、`/visual/image` 与 `/visual/anchors/prune`。

## 视觉对象证据与对比

`lantern_uiauto_visual_object_capture` 为 Canvas、图表、地图、上传预览等对象保存裁剪 PNG、视口、区域、16×16 签名、SHA-256 和内容指标。当前只支持完整位于 Playwright 主文档当前视口内的对象；`ref` 可指向 canvas / svg / img / video / object，或包含这些视觉子节点的元素。`kindHint` 可显式选择 `canvas / chart / map / upload-preview / generic`；省略时只按对象和近邻祖先的有限关键词推断，并保留 `kindSource / kindReason`。对象被视为证据，不返回 `recommended` 定位器、点击动作或坐标参数。

对象分析从 16×16 RGB 网格计算 `blank`、熵、量化颜色数、边缘密度、内容覆盖、平均亮度和对比度；不接 OCR，也不调用模型。空白、加载失败、内容缺失或变化仍需结合截图和业务背景判断，非空白或外观一致不等于业务正确。`visual_object_compare` 先要求两次对象类型一致，类型不同返回 `incomparable / kind_mismatch`；同类型再返回 `exact`、`dimensionsChanged`、配色 / 结构 / 宽高比分数以及 `identical / changed`。默认一致门槛为 0.98，尺寸变化不会被报告成精确一致。

对象图片与 `store.json` 保存在 `.lantern/local/uiauto/visual/objects/`，不随 7 天会话缓存删除。`visual_objects` 支持详情和按会话 / key / 类型分页；`visual_object_prune` 必须传 `confirm=true` 和保留天数。图片仅在显式调用 `visual_image(kind=object, objectId=...)` 时返回，模型读取限制 8MB。HTTP 对应 `/agent/visual/object/capture`、`/visual/objects/compare`、`/visual/objects*`、`/visual/objects/:id/image`、`/visual/image` 与 `/visual/objects/prune`。能力清单报告 `features.visualObjects=true` 与版本化 `contracts.visual.object`。

## 无障碍与键盘焦点审计

`lantern_uiauto_accessibility_scan` 对已打开的探索页面执行 `axe-core 4.14.1`。默认扫描 `wcag2a / wcag2aa / wcag21a / wcag21aa / wcag22aa`，可显式加入 best-practice；`failOnImpact` 默认 `serious`，只决定审计状态 `passed / issues`，不会丢失低于门槛的违规证据。返回按 impact 排序的规则、帮助链接、DOM target、脱敏后的 HTML / failureSummary，以及对比度规则和 `incomplete` 数量。结果数量由 `maxViolations / maxNodesPerViolation` 限制并标记截断。

严格 CSP 页面会拒绝普通 inline script；服务端在 `page.addScriptTag` 失败后通过 Playwright 页面上下文加载 axe，并在扫描结束后恢复页面原有 `window.axe`。`iframes=false` 只扫描主文档，结果明确记录 `totalFrames / scannedFrames=1 / skippedFrames`，不能把未扫描 frame 当成通过。

键盘审计只按 Tab，不发送 Enter / Space，也不填写或提交表单。它记录可聚焦数量、实际 Tab 顺序、正 `tabindex`、循环检测、可能焦点陷阱、焦点丢失和缺少焦点指示。`cycleDetected=true` 且访问数量小于可 Tab 控件数时标记 `keyboard-focus-trap`；无法把焦点带到全部候选或浏览器焦点跳出页面时记录 `keyboard-focus-lost`；获得 `:focus-visible` 但没有有效 outline、阴影或可见样式变化时记录 `focus-indicator-missing`。这些是确定性可访问性检查点，不是业务通过结论。

审计保存到 `.lantern/local/uiauto/accessibility/audits/`，不随 7 天会话清理。`accessibility_audits` 支持详情和按状态 / 会话分页；`accessibility_prune` 必须传 `confirm=true` 和保留天数。HTTP 对应 `/agent/accessibility/scan`、`/accessibility/audits`、`/accessibility/audits/:id` 与 `/accessibility/prune`。视觉差异通过不会覆盖独立无障碍结果，二者必须分别报告。

## 跨浏览器与响应式设备矩阵

`lantern_uiauto_matrix_profiles` 返回三类内置预设：桌面三浏览器、Chromium 响应式视口和 Pixel 7 / iPhone 13 / iPad Pro 11 典型设备；显式 targets 可覆盖 browser、device、viewport、locale、timezoneId、colorScheme、reducedMotion、isMobile、hasTouch、deviceScaleFactor。`matrix_run` 接受 `projectId`、可选项目内 `file` / `grep`、预设或 targets 与 10–600 秒的单目标超时。当前只支持 Playwright；同一项目同时只允许一条矩阵，默认最多 24 个目标并串行执行。

每个目标使用独立临时配置、进程、JSON 报告、日志和结果。临时配置继承项目顶层 `use`、单项目 `use`、`testDir`、`storageState`、全局 setup / teardown 和 webServer，再以矩阵目标覆盖浏览器与设备，并把 `projects` 重写为当前目标；项目正式配置不会被修改。缺失浏览器返回 `BROWSER_NOT_INSTALLED` 阻断和 `npx playwright install <browser>` 提示，不自动下载。某个目标阻断、失败、超时或停止不会覆盖其他目标证据。

`matrix_runs` 与 `matrix_get` 返回目标级 `passed / failed / blocked / timed_out / stopped` 和测试级结果；`analysis` 将至少一个目标通过、至少一个目标失败的用例列为 `targetSpecificFailures`，把全部已执行目标均失败的用例列为 `consistentFailures`。`matrix_compare` 比较两轮矩阵的 target fingerprint 与测试结果，区分目标新增、移除、配置变化、状态变化，以及用例回归、新失败、恢复、移除失败和持续失败。`matrix_stop` 终止当前目标并保留已完成结果；`matrix_prune` 必须显式传 `confirm=true` 和保留天数，只删除非活动、已过期且结构有效的运行目录。

运行记录和产物位于 `.lantern/local/uiauto/matrices/runs/<runId>/`，每个目标报告与日志位于其 `targets/<targetId>/` 下。HTTP 对应 `/matrix/profiles`、`/matrix/runs`、`/matrix/runs/:id`、`/matrix/runs/:id/stop`、`/matrix/compare?baseline=...&candidate=...` 与 `/matrix/prune`。能力清单报告 `features.browserMatrix=true` 和版本化 `contracts.matrix`。

## 跨平台适配能力边界

`lantern_uiauto_platforms` 返回 `browser / mobile-web / native-app / mini-program` 四类平台族的版本化适配器 Manifest。每个 Manifest 包含实现器、`status`、`available`、真假机 / 模拟标志、运行时、依赖、能力、证据类型、脚本目标、不可用原因和限制。契约只接受已知平台族、能力与证据名，并拒绝 `status=planned` 却声明 `available=true`。

当前真实状态：

- `playwright-browser=available`，产生 DOM / 无障碍树 / 截图 / network / console / trace 等 Web 证据。
- `playwright-mobile-emulation=available`，但 `realDevice=false / emulation=true`，只覆盖视口、UA、触控和缩放模拟。
- `appium-native` 默认 `available=false / APPIUM_RUNTIME_NOT_PROBED`；依赖回环 Appium Server、UiAutomator2、XCUITest 与模拟器 / 真机，显式探测通过后可创建受控 W3C WebDriver 会话。
- `wechat-miniprogram-automator` 默认 `available=false / MINIPROGRAM_RUNTIME_NOT_PROBED`；依赖微信开发者工具、`miniprogram-automator`、项目和回环自动化端口，显式探测通过后可创建受控组件会话。

矩阵查询响应中的 `executionWriteEnabled=false` 只表示查询接口本身不写文件或创建会话。真正的原生 App / 小程序执行必须显式调用 `/__tb_uiauto/platforms/probe`、`/platforms/sessions*` 和 `/platforms/scripts/preview`，或对应的 `lantern_uiauto_platform_*` MCP 工具；动作受 `allowedActions` 限制，会话只在内存中保留 30 分钟。它们不会把移动模拟当作真机证据，也不会生成 Playwright 脚本。HTTP 对应 `GET /__tb_uiauto/platforms`，可按 `family` 或 `adapterId` 过滤；完整设计、证据映射和安全要求见《跨平台自动化适配层设计》。能力清单报告 `features.platformAdapters=true` 和 `contracts.platform`。

### 原生平台持久运行、批次与证据

交互会话之外，Appium 与小程序计划可通过 `lantern_uiauto_platform_run_preview / submit / list / get / cancel` 管理，也可用 `lantern_job_submit(queueKind="platform_run")` 提交；HTTP 对应 `/__tb_uiauto/platform-runs*`。每个运行持久化为 `platform_run` 队列任务，并映射为统一 `queue_task` Job；只有本地 Worker 领取后才会探测并打开外部运行时。计划步骤支持 `snapshot`、`screenshot` 和受 `allowedActions` 约束的 `action`，最多 50 步；明文 `input.text` 会被拒绝，必须使用 `textRef: "env:变量名"` 或 `secret:名称`，秘密值只在执行行内解析，不进入计划、运行记录或日志。

`lantern_uiauto_platform_batch_preview / submit / list / get / cancel` 为多个用例创建父批次和独立运行；HTTP 对应 `/__tb_uiauto/platform-batches*`。相同 Appium Server / capabilities 或小程序项目的运行共享 `uiauto-platform:<targetKey>` 互斥键，由持久队列保证同一目标串行；批次汇总 passed / failed / blocked / cancelled / interrupted / queued / running。取消或超时会尝试关闭 Appium 会话或开发者工具连接，并把 `cleanup.closed / status / errorCode` 写入运行记录。

运行、步骤、平台证据和清理回执保存在 `.lantern/local/uiauto/platform-runs/`。截图、UI hierarchy / component tree 以独立文件保存，不内嵌模型上下文；统一 Job Evidence 会列出 screenshot、snapshot 和 `platform-run-record`，`lantern_job_bundle` 可将其纳入带 SHA-256 的 Run Bundle 清单。`lantern_job_evidence_read` 可显式读取单张截图，文本层级通过平台证据接口读取。

平台运行使用稳定 `platform:<implementation>:<caseKey>` 标识进入现有 Flaky、隔离和复核体系：同一用例多次运行可形成稳定 / Flaky / broken 分类，隔离会阻止普通批次在打开外部会话前执行；人工复核重跑复用原目标与计划并标记 `runKind=review`。平台证据不测量浏览器 `locator.self_healed`，因此 `locator.measured=false / selfHeal=0`，不会伪造网页定位器自愈次数。Appium 与小程序仍不自动安装外部运行时，也不提供设备云多机调度。

## 触发策略、CI 与定时入口

触发器在 `.lantern/local/case-automation/triggers.json` 保存名称、类型、用例范围、环境、分片策略、启停状态和 `queue / skip / replace` 策略。`queue` 直接创建新批次并由资源键排队；`skip` 在已有同触发器活动批次时记录 `skipped` 回执；`replace` 先停止旧批次再创建新批次。默认策略是 `queue`。

API / CI 触发器在创建或轮换时返回一次 `ltr_...` 明文令牌，服务端只保存 SHA-256 和短前缀；令牌只可调用绑定触发器，不能调用其他触发器。轮换立即废止旧令牌，停用触发器返回 409。MCP 的 `trigger_save` 固定使用 `includeToken=0`，不会把明文令牌放进模型响应；需要令牌时从本地 HTTP 创建或轮换响应中保存到 CI Secret。调用示例：

```bash
curl -X POST http://127.0.0.1:4321/__tb_case_automation/triggers \
  -H 'Content-Type: application/json' \
  -d '{"name":"夜间回归","kind":"ci","automationCaseIds":["AUTO-1"],"concurrencyPolicy":"skip"}'

curl -X POST http://127.0.0.1:4321/__tb_case_automation/triggers/<triggerId>/dispatch \
  -H 'Authorization: Bearer <ltr-token>' \
  -H 'Idempotency-Key: pipeline-20261217-01' \
  -H 'Content-Type: application/json' \
  -d '{}'
```

外部调度强制要求幂等键，审计来源固定为触发器配置的 `api` 或 `ci`，不能由请求体改写；相同来源和幂等键的重复调用返回原批次或跳过回执。每次调用写入独立回执，包含 `accepted / skipped / rejected`、原因、批次 ID 和被 `replace` 停止的批次，`lantern_case_automation_trigger_runs` 可分页查询。触发器读取、创建、修改、删除、手动执行和令牌轮换走 `/__tb_case_automation/triggers*`；本地手动执行不需要外部令牌，跨域请求仍需当前 Lantern 同源。

定时触发器使用 `schedule: { everyMinutes, startAt? }`，间隔 1–10080 分钟，首次时间缺省为保存时加一个间隔。调度器默认每 15 秒检查；`LANTERN_TRIGGER_SCHEDULER_AUTOSTART=0` 可关闭随服务启动，`LANTERN_TRIGGER_SCHEDULER_POLL_MS` 可调整轮询间隔。服务恢复或停机跨过多个周期时只补一次到期调用，然后推进到当前时间之后；批次幂等键绑定目标运行时间，重复 tick 不会重复创建。切换数据空间后，新空间的触发器需要在对应空间执行；远程 Worker 不承接调度器职责。

## Run Manifest 与离线证据包

Agent 启动时会固化 Run Manifest，包含包版本、Agent 运行时与提示词版本、技能正文哈希、模型名 / 推理强度 / API 来源 origin、环境、脱敏目标 URL、输入用例文件哈希、网络规则哈希和夹具 ID。API Key、登录态和原始 URL 查询参数不会进入清单。`lantern_capabilities` 报告 `trace.manifestVersion=1` 和 `trace.failureDiagnosticsVersion=1`。

执行过程中记录：

- 每轮模型的 `latencyMs`、累计 `inputTokens / outputTokens / estimatedCost` 和工具调用数量。
- 每个工具调用的 `callId`、成功 / 失败状态和 `durationMs`；控制台和网络检查只记录计数、模拟标记与规则 ID，不记录原始敏感响应。
- 每次工具调用生成稳定 `stepId`；浏览器动作和快照写入独立 `observationId`，定位器、断言、网络、控制台、截图和恢复事件都引用同一 `stepId`。
- 截图、定位器、恢复、预算、人工接管、夹具清理等事件继续进入同一时间线。

调用 `lantern_run_bundle_export` 会生成离线 Bundle v2，写入当前空间 `.lantern/local/case-execution/bundles/<runId>/<bundleId>/`：

- `bundle.json`：Bundle 清单、资源索引、脱敏时间线、用量摘要、失败分类、checksum 和下载地址。
- `manifest.json`、`index.json`、`timeline.json`、`steps.json`：便于 CI 工具单独读取；`steps.json` 汇总每步动作、状态、耗时、观测 ID、截图 / 定位器 / 网络 / 控制台 / 断言 / 恢复事件序号。
- `bundle.zip`：可直接上传 CI 的标准压缩包，包含以上文件、脱敏运行记录和按策略纳入的资源。
- 默认不打包截图，资源索引会标记 `included=false / visual_redaction_policy`。只有显式传 `includeScreenshots=true` 才复制截图，并记录大小与 SHA-256。
- 页面快照以独立 redacted observation JSON 写到 `resources/observations/<observationId>.json`，默认纳入 Bundle；步骤索引通过 `observationIds / resourceIds` 回指，不把完整快照重复塞进时间线。
- 登录态 `authPath`、API Key、凭据字段和 URL 中 `token / key / secret` 查询参数会被移除或替换；`bundle.json` 不内嵌大二进制，ZIP 才包含获准纳入的文件。

失败分类只用于诊断，不改变用例状态。当前可区分 `product_defect`、`script_locator`、`data`、`environment`、`model` 和 `unknown`，并返回原因与关联事件序号。`lantern_run_bundle_list` / `get` 可按 `runId` 查询离线包，下载地址由 Case Execution API 提供。

`lantern_run_bundle_diff` 比较两个 v2 Bundle 的包 / Prompt / 模型 / 环境 / 文件哈希、运行状态、失败分类、Token / 费用 / 耗时和步骤级增删改，返回首个差异。步骤只按 `stepId` 对齐；时长变化记录为 delta，不单独制造结构差异。

Bundle 资源通过 `lantern_run_bundle_resources` 按 kind / offset / limit 分页；`lantern_run_bundle_resource_read` 按字节 offset / maxBytes 增量读取 JSON 文本。截图和 trace 只返回二进制标记与 ZIP 内路径，不把图片或大文件注入模型。所有资源路径都来自当前空间 Bundle，不允许任意本机路径。

`lantern_run_bundle_replay_preview` 会选择显式指定的失败步骤，或首个错误 / 失败断言 / 定位器 / 恢复步骤，生成前置环境、关联夹具、观测 ID、断言和警告。预览始终 `executable=false`、`requiresUserConfirmation=true`，不会复用旧 ref，也不会自动执行写入动作。预览同时返回 `/case-execution/`、`/pm/bugs/` 和人工接管链接，安全参数只包含 runId / stepId。

`lantern_run_bundle_replay_start` 不直接重放旧动作，而是创建全新的 `agent_run`：继承目标 URL、允许来源、环境和网络模拟规则，要求重新观察、重新采集证据并禁止复用旧 ref。原运行有关联夹具时，必须为新 `idempotencyKey` 重新准备 `fixtureIds`，否则返回 `428`。新运行的 Manifest 和执行事件记录来源 runId / bundleId / stepId，`reusedOldRefs=false`。

`lantern_run_bundle_trend` 聚合当前空间离线 Bundle，可按 `projectId / casePath / packageVersion / environment / model` 过滤和分组，返回运行数、通过 / 失败 / 阻塞率、失败分类、Token、费用、模型与工具耗时、重试次数。重试只统计“同参数工具上一次失败后再次调用”，正常重复点击不会算作重试。

当前边界：`lantern_job_bundle` 仍是轻量 Job 引用清单，v1 契约保持兼容；新的离线 v2 Bundle 面向 Agent Run。重放通过新 Agent Run 重新决策，不是携带旧 ref 的确定性动作回放。

## 数据 Oracle 与独立证据

当前基础 Oracle 把“模型解释”和“是否通过”分开：模型可读取证据、建议断言和补充说明，但只有 `lantern_oracle_evaluate` 的结构化断言可以产生 `passed / failed / needs_manual`。任一断言失败即整体失败；缺少证据、必需来源未覆盖、证据摘要不一致，或使用模拟证据但断言未显式允许时，结果都是 `needs_manual`。不要把模型自述“应该通过”当成判定依据。

推荐流程：

1. 调用 `lantern_oracle_providers` 读取 `revision` 和现有脱敏连接器。
2. 用 `lantern_oracle_provider_preview` 校验文件、HTTP 或 SQLite Provider；它不保存配置。确认后把同一组 `providers` 和 `revision` 传给 `lantern_oracle_provider_apply`。配置写入当前空间 `.lantern/local/oracle/providers.json`，并发更新会返回 `409`。
3. 凭证只在 `credentials` 中使用 `env:变量名` 或 `secret:名称` 引用。HTTP 认证绑定与引用名分开保存；连接、元数据、MCP 参数和返回值中都不能出现明文凭证。`env:` 从空间 `.env` / 进程环境解析，`secret:` 从本机受限秘密目录解析；缺失或名称不合法时按不可用处理，不回退为明文。
4. 调用 `lantern_oracle_query` 采集证据：HTTP 仅允许 `GET / HEAD / OPTIONS` 且限制在 Provider 的允许源内；SQLite 读取连接固定以只读模式打开，服务端还会拒绝多语句和写 SQL；文件读取限制在 Provider 根目录内，并检查符号链接逃逸；环境 Provider 只能读取显式 `allowKeys`。
5. 查询返回 `evidenceRef` 和摘要，不把真实请求头写入证据。用 `lantern_oracle_evidence_read` 读取脱敏正文；凭证、Cookie、Authorization 和类似密钥字段会替换为 `[REDACTED]`。
6. 用 `lantern_oracle_evaluate` 显式列出 UI、接口、数据库或文件来源的断言。每项必须引用真实 `evidenceRef` 和对应 Provider；`expected` 只表示业务预期值。接口不接受模型提交自定义规则代码，自定义规则只能由应用代码注册。

### 浏览器 Mock 与 Block

- 托管 `agent_run` 可通过 `lantern_job_submit` 的 `networkRules` 传入规则；直接交互探索可通过 `lantern_uiauto_agent_open` 的 `networkRules` 设置。规则按声明顺序首个命中，支持 `mock / block / passthrough`，单次最多 50 条。
- `mock` 直接在 Playwright 路由中返回响应，不访问真实上游；`block` 以 `blockedbyclient` 中止请求。每条决策都带 `simulated=true`、`matchedRuleId`、动作、方法、脱敏 URL 和资源类型。
- UI 生成会话会保存规范化规则，关闭浏览器后再次打开仍继续生效；已运行会话也可通过后续 `agent/open` 传入新规则进行替换。托管 Agent 从检查点恢复时使用同一份已保存规则。
- `lantern_uiauto_agent_network` 返回最近失败请求、导航拦截、模拟决策和规则清单。`simulated=true` 或 `simulationManifest.simulated=true` 时必须标记为模拟场景，不能冒充真实接口证据。
- 文档导航即使命中 Mock，仍先受 `allowedOrigins` 约束，不能用模拟规则绕过导航边界。网络模拟当前接入 Agent / 交互探索运行时，不会自动改写确定性生成的 Playwright 测试脚本或 CI 配置。

### 受控测试数据夹具与清理账本

夹具写入支持三类单 Provider 计划：SQLite 结构化 insert、HTTP 白名单请求和新文件白名单创建，不接受任意 SQL、任意 HTTP 请求或覆盖已有文件。Provider 必须同时声明 `capabilities.write=true` 和 `policy.allowWrite=true`。SQLite 继续要求 `readOnly=false` 与 `allowWriteTables`；HTTP 要求 `allowWriteRequests` 显式列出方法、请求路径、清理方法和清理路径，只允许 POST / PUT / PATCH，清理只允许 DELETE / POST；文件要求 `allowWriteFiles` 显式列出 Provider 根目录内的相对文件路径，只新建 0600 普通文件并拒绝符号链接和已有文件。

1. 调用 `lantern_oracle_fixture_preview`，传入 `idempotencyKey`、`runId`、`providerId` 和 `operations`。SQLite 从 schema 推导完整主键；HTTP 操作包含白名单 `method / path / resourceId` 与可选 `query / body`，路径模板支持 `{resourceId}`；文件操作为白名单 `path` 与 `content`。三类计划都拒绝 token、password、cookie 等敏感字段。
2. 预览结果包含隔离命名空间、Provider 类型、目标、`approvalRequirement` 和 `revision`。计划默认 10 分钟过期；它不会写入测试数据。
3. 调用 `lantern_oracle_fixture_apply`，必须携带 `planId` 与 `expectedRevision`。Provider 配置变更、计划过期或重复幂等键都会按结构化规则处理；相同幂等键不会再次写入已登记的数据。production 计划还必须携带经本机审批页批准的一次性 `approvalId`。
4. 写入前先持久化账本意图。SQLite 以事务执行，任一操作失败会回滚；HTTP 与文件按顺序执行，失败时逆序清理已经成功的资源，账本保留 `rolled_back` 或 `rollback_failed` 状态和原始错误。
5. 测试完成后调用 `lantern_oracle_fixture_cleanup`。SQLite 只删除账本中完整主键并复核 `allowWriteTables`；HTTP 只调用白名单清理路径；文件只删除本次新建的普通文件。资源已不存在视为成功；Provider 被移除、权限撤回或目标已不再是普通文件会留下告警供恢复配置后重试。
6. 账本保存在当前空间 `.lantern/local/oracle/fixtures/`，`lantern_oracle_fixtures` / `fixture_get` 可随时查看。不要把清理失败误报为已完成。
7. 托管 `agent_run` 可在 `lantern_job_submit` 中传入 `fixtureIds`。夹具预览的 `runId` 必须与 Job 的 `idempotencyKey` 一致，服务端会校验账本命名空间和 `applied` 状态，避免把其他任务的数据挂到当前运行。
8. 运行正常完成、结果为不通过、预算 / 超时、执行停止、异常退出或服务重启发现 `running` 任务中断时，会自动清理关联账本。暂停和人工接管只保留任务，不提前清理；恢复后到终态再执行。Job 的 `resource.fixtureCleanup` 与 `run.fixture.cleanup` 事件给出 `cleaned / cleanup_failed`、未解决数量和告警码；清理失败不会伪造为成功，也不会覆盖业务结果。

高风险审批：

- `production` 可写 Provider 必须配置 `policy.approval=before_risky_write`。预览会创建一个本机审批页地址，默认 10 分钟内由用户勾选核对项并点击“批准一次”或“拒绝”。MCP 不提供代为批准工具，也不会返回页面确认凭证。
- 批准只绑定当前计划 revision、Provider、命名空间、操作表、主键和值摘要，有效期 15 分钟且最多消费一次。应用时传入与计划一致的 `approvalId`；拒绝、过期、作用域不一致或重复使用都会拒绝写入。
- `staging` 仍使用显式 `approvalConfirmed=true` 与至少 5 个字符的 `approvalNote`，不会生成 production 级别的一次性人工页面。
- `cross_system_write` 和 `irreversible` 已纳入同一策略分类与审批要求。夹具仍限定单个 Provider；SQLite 只插入，HTTP 只调用声明过的方法与路径，文件只新建，不做跨 Provider 事务、任意 update / delete 或文件覆盖。
- 审批请求、批准 / 拒绝、一次性授权消费、production 写入、失败回滚和清理结果写入 `.lantern/local/oracle/audit/events.jsonl`。`lantern_oracle_audit_list` 可读取最近审计；记录不包含审批页面凭证、SQLite 路径或字段值。

本地审批页是单用户本机人工确认边界，不是远程多用户认证或 RBAC 系统。HTTP Provider 默认不跟随重定向，避免把请求带到未批准的目标源。

每条 Oracle 证据按引用哈希原子保存到当前空间 `.lantern/local/oracle/evidence/`，服务重启后仍可按 `evidenceRef` 读取。`evidence_list` 返回 `total / limit / offset / nextOffset / revision`；读取和判定继续校验 SHA-256，损坏、缺失或被篡改的记录只能进入缺失或 `needs_manual`，不会被判为通过。

所有 MCP 工具都声明风险标注；只读工具不会修改任务，提交、取消和写工具需要调用方按授权边界确认。Codex 断开不会终止 Lantern 内的批次、Agent、队列计划或持久队列任务，重新连接后可用已知 `jobId` 继续读取状态与增量事件。

## 需求拆解库

需求拆解库面向实际本地文件：需求分析成功保存原文结构后，Lantern 会在 `需求拆解库/` 根目录生成平铺的 `..._需求拆解.xmind`；Codex 也能直接管理同一份文件，而不是操作浏览器下载或库内快照。列表元数据放在空间隐藏目录，不出现在用户内容目录中。

1. 调用 `lantern_requirement_breakdown_list` 获取库 `revision`，可按标题、文件名、来源、项目、迭代、备注、`generated` / `uploaded` 过滤。
2. 调用 `lantern_requirement_breakdown_get` 读取单条；`includeContent=true` 会解析磁盘上的最新 `content.json`，旧文件回退读取 `content.xml`，因此能看到用户在 XMind 客户端里手工修改后的内容。
3. 导入本地文件用 `lantern_requirement_breakdown_import`，传入 Codex 可访问的 `.xmind` 绝对路径；可选项目、迭代和备注。服务端会校验文件格式与 25MB 上限。
4. 历史分析需要显式补录：先调用 `lantern_requirement_breakdown_backfill_candidates` 查找已包含原文结构且尚未入库的分析，再确认当前 revision，调用 `lantern_requirement_breakdown_record_analysis` 和一组 `analysisIds`。插件首次开启不会自动搬全部历史。
5. `update` 只修改显示标题和备注；标题变化会同步重命名实际文件。`retry` 从原需求分析重新生成文件，`open` 用系统默认程序打开，`delete` 将文件移入系统废纸篓后移除记录。
6. 导入、补录、重新生成、修改、删除都必须携带读取到的最新 `expectedRevision`；冲突返回当前 revision，重新读取后再操作。

需求分析页不再提供一次性「原文 XMind」下载；开启需求拆解库后自动入库。需求拆解库关闭时不会自动生成，但已有文件仍可在开启需求分析之外单独管理。

## 复用 Lantern 外接 MCP

`lantern_mcp_tools` 和 `lantern_mcp_call` 将工作台已有的 `/__tb_mcp/tools`、`/__tb_mcp/call` 提供给 Codex，无需在 Codex 再配置腾讯文档 Token 或其他服务凭据。

1. 调用 `lantern_mcp_tools`，可传 `server: "tencent-docs"` 或 `query` 按工具名、说明过滤。返回真实 `name`、`remoteName`、`inputSchema`、远端 annotations，以及 `connected` 和 `errors`；部分服务连接失败不会隐藏其他可用工具。
2. 按返回的 `inputSchema` 构造参数，通过 `lantern_mcp_call` 传入完整 `name` 和 `arguments`。例如查询其他腾讯文档时，先发现列出子表、字段和记录的工具，再按真实定义传入目标文档 ID；不再局限于缺陷规则配置的目标表。
3. 工具执行时会重新核对当前活动空间的目录，移除的工具或其他空间独有的工具不能继续调用。更改空间或连接配置后重新发现即可，无需逐个注册远端工具。
4. 返回远端原始内容（包括图片、资源）和结构化结果，保留远端错误标志，不自动重试写入。已有 HTTP 服务尚未更新时兼容旧文本结果；要使用完整原始内容透传，需重启更新后的 Lantern 服务。

发现工具只读；通用调用同时支持读写，按可能产生外部写入标注审批，不能统一当作只读。权限仍由当前空间配置的远端服务决定，不支持绕过授权或在调用参数中替换凭据。业务写入还应符合用户授权；提交缺陷优先使用 `lantern_defect_*` 保留草稿校验和回执流程。

更新后重启 `lantern mcp` 并新建 Codex 会话，使两个新入口进入工具列表。已有会话的工具目录不会因为源码更新自动增加入口。

## 业务地图

业务地图 MCP 直接使用 `/__tb_business_map` 的现有 API，不直接修改 JSON：

1. 先调用 `lantern_business_map_list` 获取 `revision`。
2. 调用 `lantern_business_map_get` 读取指定系统；可用 `directoryId`、`functionId`、`flowId` 或 `query` 缩小范围，证据默认省略。
3. 页面识别前用 `lantern_business_login_status` 检查登录配置和登录态；需要验证时调用 `lantern_business_login_start`，用户在打开页面完成验证码 / 扫码后调用 `complete`，放弃时调用 `cancel`。工具不接收密码。
4. 用 `lantern_business_material_list` 查看已上传资料，用 `upload` 传本地绝对路径，用 `delete` 按文件名删除；单文件上限 25MB。
5. 所有写工具必须携带读取到的 `expectedRevision`；地图被页面或其他 Codex 会话修改后返回 `409`，当前 revision 从错误 details 中读取。
6. 目录删除遇到非空目录会返回 `impact`，确认后传 `cascade=true` 再执行。
7. 流程步骤中的 `functionId` 必须引用已有功能；未知或失效关联由 Lantern 服务端校验。

AI 识别工作流：

1. `lantern_business_assistant_send` 启动 `directory` 或 `flow` 阶段，调用后立即返回。
2. `lantern_business_assistant_wait` 轮询至回合结束，或用 `lantern_business_assistant_get` 配合 `afterSeq` 只取新增日志。
3. 草案进入 `awaiting_confirmation` 后，检查 `proposal`。
4. 读取最新地图 revision，再调用 `lantern_business_assistant_apply` 应用草案。
5. 需要中止时调用 `lantern_business_assistant_stop`；需要清空会话时调用 `lantern_business_assistant_reset`。

AI 发送工具从 Lantern 当前模型配置读取 `providerType/baseURL/model/apiKey`；Ollama 不发送 Authorization 且允许空 Key，远程提供商仍需要 API Key。密钥不接受、也不会在返回值或日志中暴露。目录未应用时，服务端拒绝开始流程识别。

生成与用户确认是两条独立链路：`send` / `wait` 只产生草案，不修改正式地图；只有 `apply` 才写入。应用不会整体清空或替换现有地图，未出现在草案中的目录、功能和流程会保留；同名目录 / 功能会合并草案字段，同名流程会更新草案步骤与结果。

调用方模型 / 编排器兜底：

1. 会话以 `error` 或 `interrupted` 结束时，先查看 `session.fallback` 的 `available`、`recommendedAction`、页面数、菜单数、证据数和失败原因。
2. `recommendedAction="client_fallback"`（兼容旧值 `codex_fallback`）时调用 `lantern_business_assistant_context`，读取页面检查点、当前目录/功能/流程和压缩后的页面证据。上下文默认不超过 50000 字符，可按页面限制正文长度。
3. 调用方模型或编排器只依据返回的菜单、页面或用户资料生成资产，再通过 system / directory / function / flow 保存工具写入最新 revision。失败会话没有可应用的草案，不能调用 `assistant_apply`。
4. `recommendedAction="retry_login"` 时必须先重新验证登录态；`fix_capture` 时必须检查入口、权限或采集范围。没有页面或菜单证据时不得生成业务地图内容。
5. 客户端兜底不会绕过 revision、校验或“低置信度/草稿”标记；接管由当前 MCP 会话显式完成，Lantern 服务不需要知道调用方是哪一个模型。

## 串联编排

MCP 工具可以按以下方式组合，不要求固定先后：

- **前置**：调用方准备需求结构、页面计划、字段映射或候选内容，再让 Lantern 校验、执行自动化或保存。
- **后置**：Lantern 先采集页面、运行 AI 或自动化，调用方再复核、去重、补全或归纳，最后由 Lantern 正式写回。
- **往返**：调用方规划 → Lantern 执行 → 调用方复核 → Lantern 再执行或保存，可多次交替。
- **失败接管**：Lantern 自有 AI 先运行；超时、中断或空结果时读取兜底上下文，由调用方继续。
- **多代理**：协调者或子代理可以拆分发现、审查和生成工作，但只能依据真实工具结果和最新 revision 判断已落库。

所有模式都以 Lantern 为执行和持久化边界。调用方不得直接编辑 Lantern JSON，也不得把中间草案、计划或对话内容当成已保存结果。

## 用例生成与 UI 自动化闭环

用例保存通过 `lantern_case_generation_save` 的 `caseType` 选择类型。省略 `folder` 时，功能 / 接口 / 性能 / 自动化分别落到 `用例管理/功能测试/`、`接口测试/`、`性能测试/`、`自动化测试/`；显式传 `folder` 才使用自定义目录。文件会实际落盘，不会只在数据库里生成一条记录。

UI 自动化闭环分为项目、原子评估、探索写盘、流程编排和正式运行五段：

1. `lantern_uiauto_projects` 查找项目。已有目录用 `lantern_uiauto_project_mount` 挂载；没有项目且用户要求自动创建时，先 `lantern_uiauto_project_scaffold_preview`，再 `lantern_uiauto_project_scaffold_create`。
2. `lantern_uiauto_project_setup_start` 安装依赖和浏览器运行时，使用 `setup_get` 轮询日志；失败或阻塞时保留现场。
3. `lantern_case_automation_cases` 读取稳定来源用例 ID，`lantern_case_automation_iterations` 读取项目现有 iteration 和自动建议。
4. `lantern_case_automation_assess` 评估明确选择的功能用例并生成自动 / 手动执行方式、是否需要流程、稳定性、门禁资格、角色和原子 UI Plan。每批最多 100 条，页面默认按 20 条分片；只有 `scopeAction=keep` 才生成原子 UI 自动化，转接口 / 转性能 / 退役项不产生 `automationCases`；使用 `valueFrom` 的原子块会标记 `flowOnly`，只能通过流程运行。评估记录写入本机缓存，正式用例文件和项目尚未修改。
5. 用户确认后 `lantern_case_automation_apply` 必须同时传 `selectedSourceCaseIds` 和 `selectedAutomationCaseIds`，只写入明确选择的可自动化用例，落到 `用例管理/自动化测试/`，并创建绑定 `automationCaseId`、目标 iteration 文件和脚本的生成会话。手动用例不生成伪自动化行；评估后技能或源文件变化会拒绝旧结果。
6. 对返回的 `uiSessionId` 使用 `lantern_uiauto_agent_session_get`；用 `open`、`snapshot`、`action`、`wait`、`probe` 在当前目标系统中探索并绑定定位器。步骤可带 `actorRoleId`、检查点字段和 `captureAs` / `valueFrom`；缺角色登录态时先让用户补充。打开、快照、动作和等待都可传 `view=reference` 只拿 `observationId/runId/generation`；后续用 `lantern_uiauto_agent_observation` 按 `ref` 子树、深度或文本读取，用 `observations` 按运行/步骤筛选，用 `observation_diff` 比较语义变化。历史观测只读，不会操作页面或改变当前 `ref`。复杂交互按下方动作注册表和安全边界执行。
   - `probe` 返回首选、通过「唯一 + 指向同一 ref 元素」校验的备选、稳定性来源和元素语义指纹。绑定到计划步骤后，模型提交 IR 只需复制 `recommended`；Lantern 会按 `planStepId` 或唯一相同的动作 + 首选自动回填隐藏元数据。首选 `nth`、脆弱长 CSS、无强语义指纹或没有安全备选的步骤不会启用自动回退。
   - 生成脚本运行时先试首选，再按保存顺序尝试稳定备选；每次尝试都要求当前唯一且标签 / 角色 / 可访问名称 / `testid` 语义一致。每个动作写 `locator.resolved / locator.self_healed / locator.unresolved` 之一，正式运行分别汇总到 `run.locator` 与 `run.selfHeal`；不会修改动作参数、填写值或断言。全部候选不可用时明确抛出 `LOCATOR_UNRESOLVED`，不能把同名但不同角色或 `testid` 冲突的元素当成自愈成功。
7. `lantern_uiauto_agent_save` 保存 Plan / IR，`lantern_uiauto_agent_emit` 预览 spec、page object、fixture 和按需生成的版本化定位器 helper。`lantern_uiauto_agent_verify` 在隔离草稿中试跑；通过后再用 `lantern_uiauto_agent_write` 合并到项目 iteration 文件。
8. 需要跨角色或完整业务链路时，先用 `lantern_case_automation_flow_preview` 预览检查点、Playwright 多 Context 脚本和业务地图只追加补丁。预览必须包含最新业务地图 revision；用户确认后调用 `flow_create` 写 iteration、流程、自动化用例文件中的「流程」行、必要的定位器 helper 和地图；中途失败时一起回滚。
9. `lantern_case_automation_run` 启动正式批次，使用 `run_wait` / `run_get` 读取逐 automationCaseId 结果。生成技能或流程编排技能变化会把旧关联标为过期。原子用例全部通过时才同步来源功能用例；流程只回写自身 `checkpointResults`，失败后的后续检查点标 `not_reached`，并返回 `environment / login / missing_role / role_permission_mismatch / role_session_expired / locator / test_data / assertion / dependency` 分类。正式运行会注入 `LANTERN_RUN_ID` 与专属 `LANTERN_SELF_HEAL_LOG`，运行记录用 `selfHeal.count / events / logRel` 保存自愈回执，不能把发生过自愈等同于业务缺陷已修复。
10. 需要判断 Flaky 或隔离时调用 `flaky_list / flaky_get`，根据真实批次历史、耗时、失败分类和定位器证据决定。隔离与恢复必须带原因和最新 revision；需要进一步确认时创建复核任务，最多重跑 1–5 次。复核批次只产生证据，不更新原关联或来源用例；即使重跑通过也必须由人工调用 `review_decide` 给出结论。
11. 需要视觉回归时，先 `visual_capture` 并核对观察元数据，再由用户明确选择观察并 `visual_baseline_set`（首次携带最新 revision；替换传 `replaceExisting=true`）。后续使用 `visual_compare` 比较当前页面或已有观察；动态时间、广告位等噪声用 `ignoreRegions` 排除。分类只作为证据分流：`layout` 或 `content` 不能自动判业务通过，`noise` 也要结合差异图确认。需要看图时调用 `visual_image`，不得把图片地址当成已读取内容；清理旧证据使用独立的 `visual_prune` 与显式确认。
12. 需要无障碍断言时，在已打开的页面上调用 `accessibility_scan`，先按 `failOnImpact` 报告状态，再列出具体规则、impact、帮助链接、对比度与键盘问题；`issues` 不能仅凭视觉通过忽略。检查 `skippedFrames`，不要把未扫描 frame 当成通过。键盘审计只做 Tab，不触发提交；若 `possibleTrap` 或 `focus-indicator-missing` 为真，应展示顺序与元素摘要，必要时人工复核。历史通过 `accessibility_audits` 回查，清理只使用显式确认的 `accessibility_prune`。
13. 需要浏览器或响应式覆盖时，先用 `matrix_profiles` 选择预设或构造明确 targets，再以 `matrix_run` 对项目内测试文件启动矩阵。分别报告 `passed / failed / blocked / timed_out / stopped`，把 `BROWSER_NOT_INSTALLED` 作为未覆盖原因而不是测试失败或通过；不得声称未安装浏览器已被覆盖，也不得静默下载浏览器。用 `matrix_get` 查看浏览器 / 设备专属失败与日志，需要跨轮判断时调用 `matrix_compare`；停止长任务使用 `matrix_stop`，清理旧记录只使用显式确认的 `matrix_prune`，不要把单个目标通过当成整个矩阵通过。
14. 只有既有语义定位需要一个可见、主文档、强语义元素的外观补充时，才先对当前 `ref` 调用 `visual_anchor_capture`。解析必须调用 `visual_anchor_resolve` 并检查同视口、搜索范围、视觉分数、领先边际、语义兼容和 `nameChanged`；`matched=false` 时不得用坐标兜底。只有返回的安全 `recommended` 语义定位器才能交给后续探测、计划或脚本流程；禁止把锚点区域、bbox 或截图坐标转换为点击动作。需要看图时显式调用 `visual_image(kind=anchor)`，清理只使用确认后的 `visual_anchor_prune`。
15. 需要对 Canvas、图表、地图或上传预览留证时，对当前视觉节点或其容器调用 `visual_object_capture`，显式提供能确定的 `kindHint`，否则报告真实 `kindSource` 与 `generic`。可用 `analysis.blank`、边缘密度和内容覆盖描述证据状态，但不能仅凭非空白判业务正确；用 `visual_object_compare` 区分 exact、外观变化和类型不可比。对象证据没有语义定位器，不得把 region / bbox 转成点击；看图只使用 `visual_image(kind=object)`，清理只使用确认后的 `visual_object_prune`。
16. 规划移动或原生自动化前先调用 `lantern_uiauto_platforms`；真实会话前再调用 `lantern_uiauto_platform_probe`。只有探测成功、`available=true` 且目标和所需能力匹配的适配器才可进入执行规划；移动 Web 模拟必须报告 `realDevice=false`，不能称作真机覆盖。Appium 默认 `APPIUM_RUNTIME_NOT_PROBED`，小程序默认 `MINIPROGRAM_RUNTIME_NOT_PROBED`，并展示所需外部依赖；它们只允许本机回环运行时，使用 `lantern_uiauto_platform_session_open / snapshot / action / screenshot / close` 时动作必须列入 `allowedActions`。不得用 Playwright、HTTP 或静态截图伪造执行结果，也不能把开发者工具模拟称作真机证据。

浏览器探索动作与边界：

- `action` 的可用动作来自版本化注册表，除原有点击、填写、选择、悬停、按键、勾选、滚动、后退和刷新外，还支持双击、右键、拖拽、多选、上传和下载；每个动作携带风险等级与参数 Schema。
- 上传只允许真实路径位于当前项目目录内的文件，越界路径和指向目录外的符号链接会被拒绝；下载只能写入当前会话的受控目录，文件名会清理目录穿越和危险字符。暂不支持或未生成脚本的动作会明确返回人工接管信息，不能反复盲目重试。
- 快照会返回当前 `pageId` 和全部 `pages` 句柄；新窗口自动登记并切为当前页，可用 `switchPage` / `closePage` 管理，最后一个页面禁止关闭。`ref` 带页面作用域，切换回旧页面后仍需重新获取快照才能继续操作。
- 快照还会返回当前 `frameId` 和全部 `frames` 句柄。对同源或跨域 iframe 传入 `frameRef` 获取该 frame 快照并切为当前执行 frame，后续动作、等待和定位器探测都在该 frame 中解析 `ref`；frame 不属于当前页面时会直接拒绝，需先切换页面。引用同时带页面、frame 和快照代次作用域。
- 浏览器对话框默认安全取消并记录到动作结果的 `dialogs`；只有动作显式传 `dialogPolicy=accept` 才确认，prompt 文本由 `dialogText` 提供。意外弹窗不会阻断整个探索，也不会被静默接受。

项目骨架创建不会接管任意非空目录；父目录和目标路径由调用方显式提供。`agent_verify` 可能运行较久，Codex 配置建议把 `tool_timeout_sec` 提高到 240。任一 revision、文件哈希或源指纹冲突都必须重新读取，不能重放旧 payload。

## 用例执行

用例执行通过 `/__tb_case_run` 使用同一套执行记录、登录态和写回保护。首版只做单条用例，不自动连续跑整份文件。Codex MCP 完成执行后保留待确认结果，只有用户确认后才调用 `apply`。Lantern 用例执行页面已不再展示 AI 浏览器执行和执行计划入口，该能力仅作为 MCP 兼容链路保留；页面继续支持手工记录、按文件或勾选用例自动化识别评估、已接入自动化运行和统计同步。

1. 调用 `lantern_case_execution_files` 找到 `用例管理/` 下的目标文件，确认 `executable=true`。文件必须已有状态和实际结果列；`.xls` 只可读取，需先另存为 `.xlsx`。
2. 调用 `lantern_case_execution_cases`，按用例编号或标题定位唯一行并取得 `rowIndex`（从 0 开始的用例索引，不是 Excel 工作表行号；必须使用工具返回值）。
3. 使用用户提供的 storageState 路径，或调用 `lantern_case_execution_login_start` 打开登录页，由用户在浏览器中完成登录后再调用 `lantern_case_execution_login_complete`。工具不接收账号密码。
4. 调用 `lantern_case_execution_start` 启动单条执行。随后用 `wait` 按 `afterSeq` 读取新增日志；需要中止时调用 `stop`。
5. 只有页面、截图、控制台或网络证据支持时才能建议「通过」。向用户展示建议状态、实际结果、判定依据、未验证项和证据，并允许改为「待验证 / 通过 / 不通过 / 阻塞 / 跳过」。
6. 用户确认后调用 `lantern_case_execution_apply`。服务端只更新文件已有执行列，不生成备份；文件被外部修改时返回冲突并拒绝旧结果覆盖。
7. 结果为不通过或阻塞时提供缺陷入口；用户要求提交时转入 `lantern-defect-*`，不要自动提交。同步统计先调用 `lantern_case_execution_sync_stats(mode="preview")`，已有同日手工记录时不自动覆盖。

运行记录、事件、日志和截图位于当前空间的 `.lantern/local/case-execution/`。浏览器只访问本次目标站点，模型 API Key 不进入执行记录。仓库标准 Skill 为 `skills/case-execution/SKILL.md`。

## 场景补全

1. `lantern_case_blindspot_context` 按用例文件路径读取当前盲区、`added` 状态、文件哈希和评审报告。
2. 探测或补全完成后调用 `lantern_case_blindspot_save`，携带 `casePath`、`expectedFileHash` 和完整 `blindspot` 报告。补全阶段只能更新 `precondition`、`steps`、`expected`；`id`、`category`、`title`、`why`、`severity`、`priority`、`reqAnchor` 必须保持原值，所有勾选 ID 都要返回。
3. 只把用户明确选择的条目 ID 传给 `lantern_case_blindspot_draft`。草稿返回编号、需求编号、模块、子模块、前置条件、步骤、预期、优先级、状态、引用需求点、插入位置和警告，不修改文件；任一必要字段缺失、归属需求找不到或模块层级无法确定时拒绝生成草稿。
4. 用户核对完整预览后调用 `lantern_case_blindspot_apply`。服务端复核草稿 revision、用例文件哈希和补全结果；任一变化返回 409。
5. 成功回执给出实际写入的条目和编号，随后才把这些条目标为已补全。不要自行更新 JSON 或把未返回的条目算作完成。

## 测试报告

1. `lantern_test_report_context` 读取功能 / 接口 / 性能报告的真实用例、测试统计、用例执行统计、目标报告和缺口，并返回 `sourceRevision`。
2. 调用方生成 Markdown 后，用 `lantern_test_report_draft` 传入相同的 casePaths、日期范围和 `declaredStats`。服务端重新读取来源并校验统计，不一致返回 422。
3. 草稿返回 `draftId`、`revision`、预览和剩余缺口；用户确认后调用 `lantern_test_report_apply`。
4. 应用时再次复核来源 `sourceRevision` 与目标报告哈希，然后原子写入 `.md` / `.txt`。缺失来源必须保留为缺口，不得估算。

## Lantern 记忆建议

`lantern_memory_suggestion_context` 只读取 Lantern 自己的 `SUGGESTIONS.jsonl`，不会访问宿主 Codex 的记忆文件。选择明确 ID 和 `approve` / `reject` 后调用 `draft`，预览目标轨和重复内容；用户确认后再调用 `apply`。默认禁止重复写入，只有调用方显式传 `allowDuplicates=true` 才能越过。写入或拒绝都返回逐项回执。

## 启动方式

如果已有 Lantern 本地服务，直接连接：

```bash
lantern mcp --url http://127.0.0.1:4321
```

通常不需要显式传入地址。Codex 启动 `lantern mcp` 时：

1. 优先连接已运行的本机 Lantern 服务；
2. 若服务未运行，则使用当前数据池根启动一个仅供 MCP 使用的内嵌服务；
3. MCP 进程退出时关闭内嵌服务。

需要指定内嵌服务端口时使用 `lantern mcp --port 54321`。`--url` 与 `--port` 可同时保留在 Codex 配置的 `args` 中。

## Codex 配置

在用户级 `~/.codex/config.toml` 或受信任项目的 `.codex/config.toml` 中增加：

```toml
[mcp_servers.lantern]
command = "lantern"
args = ["mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 240
default_tools_approval_mode = "writes"
```

源码环境尚未安装全局 `lantern` 命令时，可写绝对路径：

```toml
[mcp_servers.lantern]
command = "node"
args = ["/absolute/path/to/lantern-harness/cli/lantern.mjs", "mcp"]
cwd = "/absolute/path/to/lantern-harness"
startup_timeout_sec = 30
tool_timeout_sec = 240
default_tools_approval_mode = "writes"
```

修改配置后新建 Codex 会话，使 MCP 工具重新发现。

`startup_timeout_sec = 30` 给内嵌服务留出冷启动时间；`tool_timeout_sec = 240` 覆盖 UI 自动化草稿试跑、缺陷提交、外接 MCP 调用和业务地图登录等待内部可能使用的长超时。`default_tools_approval_mode = "writes"` 会让非只读工具按 Codex MCP 写入策略请求确认。只写 command / args 也可以启动，但会沿用 Codex 默认的 10 秒启动超时、60 秒工具超时和默认审批模式。

当前开发机的全局 `lantern` 命令可能与源码版本不同。源码联调优先使用上面的绝对路径配置；若使用 `lantern mcp`，先执行 `lantern version`，确认它不低于当前仓库版本。配置修改后只对新建 Codex 会话生效，已经打开且工具调用返回 `unsupported call` 的旧会话需要重开或重启 Codex。

默认生成流程不依赖任何 elicitation 配置，而是在聊天中展示推荐配置和编号选项。只有明确需要 MCP 表单窗口时，才在启动配置中额外加入：

```toml
approval_policy = { granular = { sandbox_approval = true, rules = true, mcp_elicitations = true, request_permissions = true, skill_approval = true } }
```

该配置只在 Codex 启动时读取；修改后必须重启 Codex 并新建会话。

也可以直接让 Codex CLI 写入用户配置：

```bash
codex mcp add lantern -- lantern mcp
```

源码环境对应：

```bash
codex mcp add lantern -- node /absolute/path/to/lantern-harness/cli/lantern.mjs mcp
```

## 安装 Codex Skill

仓库内置接入 Skill：

```text
skills/lantern-workflow/SKILL.md
```

将其复制到 Codex 用户技能目录：

```bash
mkdir -p ~/.agents/skills
cp -R skills/lantern-workflow ~/.agents/skills/
```

Skill 只负责意图路由，不复制 Lantern 的业务规则。真正的需求分析、结构提取和测试点规范仍通过 `lantern_skill_load` 或上下文工具从 Lantern 读取。

## 推荐工作流

### 拆解需求

用户在 Codex 上传需求文档并说“拆解一下这个需求”：

1. `lantern_requirement_prepare`（首次或能力未启用时；重复调用安全）
2. `lantern_requirement_import`
3. `lantern_requirement_context`
4. Codex 按返回的技能与输出契约生成 `outline` 和 `stories`
5. `lantern_requirement_analysis_save`
6. 返回 `analysisId`、故事数量和 Lantern 链接

“拆解需求”只执行到用户故事，不自动生成测试点。

再次拆解已有文档时，`lantern_requirement_context` 会返回 `existingAnalysisRevision`。保存时必须原样传回 `expectedRevision`。

### 完整需求分析

继续执行：

1. `lantern_requirement_review_context`
2. 生成 `check`
3. `lantern_requirement_review_save`
4. `lantern_testpoints_context`
5. 生成 `testPoints`
6. `lantern_testpoints_save`

### 修改已有结果

先调用 `lantern_requirement_analysis_get` 读取最新分析和 `revision`：

- 改一条故事：调用 `lantern_requirement_story_patch`，传 `analysisId`、`storyId`、`expectedRevision` 和只包含变化字段的 `patch`。
- 删除一条故事：调用 `lantern_requirement_story_delete`；引用该故事的测试点会同步移除。
- 修改审查或测试点：重新读取最新 revision 后，用 `lantern_requirement_review_save` 或 `lantern_testpoints_save` 保存完整结构。

不要直接编辑 Lantern JSON 文件。故事修改后如影响行为、验收条件、边界或来源覆盖，应重新审查相关测试点。

## 并发与冲突

Lantern 对需求分析内容计算稳定的 `revision` 指纹。所有修改已有分析的工具都要求 `expectedRevision`，并在服务端写入前做原子比对：

- 页面或另一个 Codex 会话先修改了分析时，旧 revision 的写请求返回 `409`。
- 缺少 revision 时返回 `428`，并附带当前 revision。
- 来源需求文档在拆解后发生变化时，旧 `sourceHash` 的保存请求也会返回 `409`。
- Codex 应重新读取最新内容、复核差异后重新应用意图，不能盲目重发旧 payload。

这保证 Codex 可以直接修改底层业务数据，同时不会静默覆盖 Lantern 页面中的并发编辑，也不会把旧需求正文的拆解结果写进已更新的需求。

## 数据与权限

- 所有正式结果写入当前 Lantern 数据空间。
- 需求文档和测试资产不复制到 Codex 私有存储。
- 技能版本、原文引用、故事编号、测试点排序和字段白名单由 Lantern 处理。
- 已停用技能不会进入需求拆解和测试点上下文；`lantern_skill_list` 默认也只返回启用技能。
- 导入、保存等写入工具带 destructive annotation，Codex 可按 MCP 审批策略提示确认。
- 浏览器只在 Lantern 执行 Web UI 自动化或页面采集时启动；普通业务能力通过 MCP 调用。

## 当前范围

当前覆盖需求文档、需求分析、测试点、需求拆解 XMind、模型能力与本机 Ollama 健康、HTTP API 深度场景与 OpenAPI 导入、多步骤性能执行与脚本导入、质量门禁、凭据治理与 Executor Policy 预检、按功能 / 接口 / 性能 / 自动化类型分派的用例生成与审查、Playwright / pytest / Selenium 脚手架、受控 Appium / 小程序会话与持久运行 / 批次 / 平台证据、持久化 Oracle 证据与 SQLite / HTTP / 文件受控夹具、功能用例转 UI 自动化、受控页面探索与脚本写入、自动化正式运行、单条用例执行与写回、外部缺陷适配器、业务地图读写 / 登录 / 本地资料 / AI 识别、知识库、待办 / 任务、项目与人生管理、工作汇报真实材料、技能 / 模板批量预览，以及当前空间外接 MCP 的通用发现与调用。外接 MCP 与工作台使用同一份连接配置；这不等于将所有内置插件或所有 HTTP API 都当作稳定的 MCP 契约，后续能力仍通过同一 Bridge 模式扩展。

## 缺陷提交

先在 Lantern 的「插件仓库 → 测试技能」开启「缺陷规则」，进入侧栏同名页面，通过「新建规则」独立配置模板，再在提交页选择。腾讯文档适配复用已有 MCP 连接；JIRA / 禅道使用统一字段适配接口；`mcp://server/tool` 使用已连接 MCP 的字段识别、提交和回执工具。外部凭据只接受引用，字段识别只读，提交必须经过草稿确认。

仓库提供 `skills/lantern-defect-submit/SKILL.md`，可复制到 `~/.agents/skills/lantern-defect-submit/`。已有 Lantern MCP 配置继续使用，新会话重新发现以下工具。

- `lantern_defect_context` 获取当前空间目标、模板、规则当前迭代、字段、可选值、字段默认值和 revision。当前迭代会自动映射到目标「迭代版本」字段。
- `lantern_defect_draft_save` 传 contextRevision 和以字段 ID 为键的 values 保存草稿；未传字段自动套用规则默认值，返回预览、missing、id 和 revision。图片字段传已上传到目标平台后取得的 image ID 数组；附件字段只有在连接器支持上传和回写时填写，否则留空。
- `lantern_defect_submit` 在用户明确要求最终提交（如「提个缺陷」「提交缺陷」）或确认草稿后，传草稿 id 和 revision 提交；「生成缺陷」「先做草稿」「预览」不触发提交。
- `lantern_defect_receipt` 查询同一草稿回执，必要时回读远端记录。
- `lantern_defect_drafts` 列出当前空间的缺陷草稿和提交状态，防止重复生成或遗漏待核验记录。
- `lantern_defect_adapters` 返回当前外部适配器契约；`lantern_defect_rule_inspect / save` 的 `adapterOptions` 可为 JIRA / 禅道传入 `projectKey / issueTypeId / productId / tokenRef`，或为通用 MCP 传入 `server / inspectTool / submitTool / receiptTool`。明文 token / password 字段会拒绝。

选项和关联记录使用上下文中的 ID。只在 status 为 submitted 时报告成功，pending 继续核验。用户要求提缺陷时，保存草稿后直接提交同一版本；只有明确要求生成草稿或先预览时才停在保存与预览。

整理「重现步骤」时，账号密码、登录账号、权限和特定数据准备等前置内容统一放到末尾「前置条件：」小节，按 `1.`、`2.` 编号；没有前置条件时不添加，不能编造账号密码。

缺陷模板独立管理。用 `lantern_defect_templates` 列出模板，用 `lantern_defect_template_select` 按 id 选择模板并取得最新上下文。需要由 Codex 维护规则时，先用 `lantern_defect_rule_inspect` 读取目标子表和字段，再用 `lantern_defect_rule_save` 保存字段映射、规则、默认值和迭代；用 `lantern_defect_rule_delete` 删除规则。

缺陷提交页面仅展示所选模板信息。点击「提交」携带模板快照到我的工作台任务卡，输入缺陷描述或更新要求后，由 AI 根据 `platform` 选择与目标平台匹配的连接器，定位、新建或更新缺陷并回读核验。腾讯文档、JIRA、禅道等都只是入口，不能默认走腾讯文档。模板在独立页面管理。

缺陷规则现使用 `/defect-rules/` 卡片管理页，新建和编辑在右侧面板进行。支持链接识别与手动字段，每个字段保存 rule 填写口径、defaultValue 独立默认值、required 和 source 来源。rule 是必须执行的判断或生成口径，严重程度、优先级等字段只要规则提供标准，就应根据事实判断并说明依据；defaultValue 只作缺省兜底。通用规则引用其他文档、知识库页面或目标平台记录时，AI 先读取并核对其中的项目、测试分项目、经办人和迭代映射，再填写对应字段。`POST /rules/save` 保存规则，允许手动规则暂不配置链接。旧 /templates API 和历史模板数据继续兼容。

## 用例生成、执行计划与验收

1. 开启用例生成、用例管理与需要的执行 / 审查插件。用户只说“生成测试用例”时，先调用 `lantern_case_generation_setup`，默认 `presentation=chat`：Lantern 扫描需求分析、需求文档、模板、XMind、业务地图和已知故事 / 测试点，返回推荐配置与候选列表。Codex 在聊天中按组列出当前空间真实的需求名称、类型名称、对应模板名称、输出格式（Excel / CSV / Markdown）、XMind 和全部业务系统名称及编号，标明推荐值并等待用户确认。可以回复“需求选 1，类型选 2”或“按推荐配置生成”；客户端只使用返回的真实 ID，不编造候选。已明确提供的故事和测试点范围会保留，显式选择文档时不会自动绑定其他分析。
2. 用户确认推荐后，把 `recommended` 整理成配置传给 `lantern_case_generation_context`，包括 `caseType`、`analysisId`/`sourcePath`、故事与测试点范围、`templateId`、XMind 和 `businessSystemIds`。只有用户明确要求结构化窗口时才传 `presentation=form`；此时 `action=accept` 会直接返回 `config`，取消或降级则必须停止或改回聊天确认。
   - 窗口返回 `decline` / `cancel` 只表示配置未确认，不能推断用户手动取消；结果带 `requiresConfirmation=true`、候选、推荐配置与原因提示，不返回可执行的 `config`。检查客户端表单能力和 `mcp_elicitations` 审批设置（`never` 策略可能阻止窗口），重新打开或聊天确认后才能继续。窗口不支持或调用异常时的 `fallback` 同样不能自动确认推荐值。
   - 分析记录的旧来源路径不存在时，仅对唯一同名文档使用新路径并返回 `warnings`，不改写分析记录；找不到或存在多个同名文件时，setup 仍返回故事 / 测试点与警告，context 和 save 保留严格的来源及基线校验。显式选择的文档路径失效时直接报错，不替换为其他文档。
   - 支持 `presentation=browser`，直接返回 Lantern 浏览器配置窗口链接 `/cases/configure/`；原生表单不可用或未确认时也提供该链接。窗口以独立页面展示配置表单，不在页面上再叠加右侧抽屉或遮罩；需求文档与用户故事二选一，可选择故事、测试点、模板、格式、XMind 和多个业务系统。用户确认后，客户端携带返回的 `setupId` 再次调用 `lantern_case_generation_setup`，仅 `action=accept` 的 `config` 可用于生成，无需在聊天中重复确认相同配置；确认或取消后表单收起，已完成窗口仅显示完成状态。窗口只保存选择，不生成用例；配置绑定当前空间，30 分钟过期或服务重启后失效，可在页面重新创建。原生窗口的 `decline` / `cancel` 仍保留原动作，浏览器链接只是可选替代，不能推断用户已确认。
3. Codex 按返回的 `template.headers` / `headers` 生成 rows，使用 `lantern_case_generation_validate` 检查字段与所选 RO / US / TP 引用。`headers` 会按当前空间技能补齐独立的“引用需求点”列；`需求编号`填写需求文档根需求 `XQ-…`，没有根需求编号时写“无”；同一根需求下的多条测试点用例允许重复该编号。`引用需求点`保留真实 `RO-id 标题或摘录；TP-xxx`。`模块`取需求拆解 XMind 的一级系统章节，`子模块`取对应二级需求名称，不从标题关键词自造系统名；例如 `质检系统 → 投诉系统需求 → XQ-…` 必须写模块“质检系统”、子模块“投诉系统需求”。用例顺序按需求文档条目排列，同一条目内再按测试点清单顺序。功能测试先做范围准入：接口 / Mock / 报文 / 状态码 / 接口超时等转接口测试，压测 / 并发指标 / QPS / TPS / 大数据量等转性能测试；只有断网、空数据、权限不足、外部渠道不可用等用户可操作、可观察的降级场景才保留为功能用例。接口用例按端点、鉴权、参数、状态码和响应契约设计；性能用例按负载、并发、持续时间、阈值、监控和恢复设计；两者与功能用例共用同一套生成、校验和保存契约。
4. `lantern_case_generation_save` 传 rows、headers、title、format（xlsx/csv/md）、`caseType`、所选故事与测试点，同时携带 context 返回的 expectedRevision、expectedSourceFileHash。保存前会再次规范化需求编号、引用列和行顺序；省略 `folder` 时自动进入类型目录。需求变化返回冲突，新文件具备执行列与稳定用例 ID。Excel 输出冻结首行表头，为长文本启用自动换行，为“优先级”“用例状态”“实际结果”写入下拉校验；表头使用正常字色与较高行高，不使用黑底。“引用需求点”默认隐藏但保留真实 RO / TP；子模块列宽为 56、备注列宽为 48，行高按最终列宽、字号和显式换行计算，隐藏追溯列不参与撑高。覆盖率以真实引用计算，不采信模型自报。旧会话缺基线时应重新确认生成配置。
5. `lantern_case_review_context` 读取文件与当前空间审查技能；生成报告后 `lantern_case_review_save` 携带 expectedFileHash 保存到同一审查记录。
6. `lantern_case_execution_prepare_columns` 为旧文件预览缺列；`lantern_case_baseline_link` 为文件预览关联需求分析。两者均先 mode=preview，由用户确认后 mode=apply 携带返回哈希 / revision。关联新基线保留历史结果，但需人工复核才能计入通过。
7. 用户明确提供批量范围时，`lantern_case_execution_plan_create` 传真实 caseIds、expectedFileHash、engine、环境 name/build（可带 role/dataNote）。browser 使用目标 url、可选 storageStatePath 和 allowedOrigins；目标 origin 自动授权，allowedOrigins 只放明确需要的登录 origin。脚本跳转、弹窗和服务端重定向的每一跳都受同一授权边界约束，越界会在请求发出前失败并记录目标地址。automation 使用已有 projectId、指定 file、taskId，可带 setupTaskId/cleanupTaskId。不会创建即执行；使用 plan_start 显式启动，plan_get / plans 查看，plan_stop 停止。核验后用 plan_result 传 planId、caseId、最新 expectedFileHash、status、actualResult 写回，结果继承该计划环境。中断后仅继续未完成项；旧需求基线或用例变更需重建计划。
8. 单条 start 不自动写状态，AI 无有效页面观察或步骤证据时不得建议通过。用户验证后 apply，executor 默认「人工验证」；文件有其他手动字段修改时传最新 expectedFileHash，用例行为或需求基线变化仍拒绝旧结果。
9. `lantern_case_acceptance` 读取确定性设计、执行和通过覆盖与准出阻塞；多个环境应传报告提供的 environmentKey 隔离。报告不自动审批发布、不处理缺陷关闭，也不包含性能测试。

多缺陷链接由页面详情的多个输入框维护，以换行兼容存储到缺陷地址字段，不新增缺陷状态同步或自动关闭流程。

## 通用测试统计

1. `lantern_test_stats_list` 查询当前空间，可传 from、to（YYYY-MM-DD，含边界）、dimension、query、includeDrafts。返回真实记录 ID、维度列表、revision、按维度与日期汇总；默认不包含空占位草稿。
2. `lantern_test_stats_create` 传 expectedRevision 和 items，每条必须有明确 date、单元素 dimensions、count（0 到 9999999 的整数）；不会根据执行日志猜统计数量。
3. `lantern_test_stats_update` 传真实 id、expectedRevision 与需要修改的字段；缺省字段保持不变。`lantern_test_stats_delete` 只删除明确指定的 ids。
4. 维度管理使用 `lantern_test_stats_dimension_create(name)`、`rename(from,to)`、`delete(name)`，同样传 expectedRevision；新增不产生假记录，重命名同步关联数据，被引用维度拒绝删除。
5. 每次成功写入会返回新 revision。与页面或其他会话冲突、或在查询后切换空间，会返回 409；先重新读取再决定后续操作，避免覆盖或重复新增。统计合计保持页面口径，不代表需求覆盖率、执行通过率或发布准出结论。

新工具注册在更新后的 `lantern mcp` 中，已有 Codex 会话需重新发现工具（通常新建会话）。安装方式和依赖没有变化。

## 测试闭环与能力边界

Codex 可依次完成需求导入与分析、需求结构拆解、用户故事和故事审查、测试点、功能 / 接口 / 性能 / 自动化用例生成及用例评审、执行与结果确认、缺陷提交以及测试统计。各步骤需读取当前空间技能与最新数据版本，再校验并保存；对话中生成内容并不等于已入库。需求变更后应重新检查引用、用例覆盖、评审和执行基线，不能沿用旧通过记录作为新版本验收结论。

功能测试支持在页面手工选择执行结果，也可明确要求 Codex 使用浏览器执行并提供证据，确认后写回。页面缺陷信息由用户维护，支持一个用例填写多个链接；提交缺陷需明确指令，取得回执后再核对关联，不自动推进缺陷状态。

自动化闭环可创建或挂载 UI 项目，评估功能用例、生成 UI Plan 和脚本、草稿验证、写入 iteration、正式运行并读取报告。当前完整出码链路为 Playwright + TypeScript；API / App 执行需要对应项目、运行环境与工具，不能仅凭存在用例文件认定已经完成测试。性能执行本轮不纳入。

用例执行统计与通用测试统计各自维护数据：前者先预览再同步实际执行数量，后者按用户指定维度记录工作量。数量汇总不能代替需求覆盖率、执行通过率或验收结论。执行中发现平台能力缺口，可按明确需求补充功能，并在修复后回到原用例复测；外部业务系统的问题按缺陷处理。

原生平台计划可在最后一个动作之后使用 `{"type":"assert_text","expected":"订单完成"}` 验证层级文本。截断快照阻断判定；无断言的新旧运行显示 `pending_confirmation`，质量门禁计为待确认。取消、中断和阻塞不计入 Flaky 失败。
