---
name: lantern-workflow
description: Use Lantern Harness MCP tools for requirement import, requirement breakdown, story review, test points, functional/API/performance/automation test cases, UI automation projects and scripts, automation runs, defects and business-map updates. Use when an MCP-capable client or orchestrator needs to analyze, generate, automate, execute or update Lantern test assets.
---

# Lantern Workflow

Lantern is the source of truth for business execution, validation and persistence. The calling MCP client, model or orchestrator owns conversation and may perform pre-processing, post-processing or fallback reasoning. Codex is one supported client, not a protocol requirement.

## Routing

- “拆解这个需求” means: import or select the source, run requirement breakdown, save stories, then return a summary. Do not generate test points or test cases unless asked.
- “完整需求分析” means: breakdown, save stories, review stories, generate test points, then return the combined summary.
- “生成测试点” means: use existing saved stories and a Lantern test-point skill. Do not silently replace stories.
- “继续生成用例” or “完整测试设计” continues from the saved requirement analysis.
- “生成测试用例” means: resolve the requested case type, gather the matching requirement analysis, requirement breakdown XMind, template and every related business-map system, then generate, validate and save the case file.
- “生成功能测试用例 / 接口测试用例 / 性能测试用例 / 自动化测试用例” means: use the corresponding case type instead of always defaulting to functional.
- If the user asks to generate cases without supplying a complete configuration, first call `lantern_case_generation_setup` with `presentation="chat"` and show numbered choices in the conversation. Use `presentation="form"` only when the user explicitly asks for a structured window.
- If native form elicitation is unavailable, show the returned `configurationUrl` rather than repeatedly asking the user to restart. `presentation="browser"` directly creates a Lantern browser configuration window. After the user confirms there, call `lantern_case_generation_setup` with its `setupId`; only `action="accept"` returns a confirmed `config`. Never click confirmation on the user’s behalf or generate from a pending/cancelled window. Browser windows expire after 30 minutes or a server restart and belong to the current space.
- “补自动化 / 转 UI 自动化 / 生成自动化脚本” means: inspect or prepare the UI project, split automatic vs manual cases, assess selected functional cases, bind roles and iteration, explore atomic cases, then optionally compose and verify a smoke/regression flow.
- “自动执行 / 运行自动化” means: run only explicit automationCaseIds or an explicit execution scope, then return the batch/report status.
- “补场景 / 找漏测 / 修用例盲区” means: read the current blindspot report, select explicit items, preview the row mapping and placement, then apply only after user confirmation.
- “整理测试报告 / 生成测试报告” means: read real case and test-stat sources, show gaps and statistics, save a reviewed draft, then apply it only after explicit confirmation.
- “审阅记忆建议 / 采纳还是拒绝这些记忆” means: review only Lantern's own suggestion queue, preview scope and duplicates, then apply the selected approve/reject choices.
- “更新业务地图” means: read the latest map first, then create or update only the systems, directories, functions and flows required by the request.
- If multiple documents could be “这个需求”, ask which source before writing.

## Orchestration patterns

- **Pre-processing**: the client normalizes requirements, plans pages or prepares structured inputs; Lantern validates, executes and persists the approved result.
- **Lantern-first**: Lantern collects pages, runs its configured model or executes automation; the client reviews, enriches or reconciles the output afterwards; Lantern performs the final save.
- **Interleaved**: alternate client reasoning and Lantern tools, for example plan → collect → review → save → verify.
- **Fallback**: Lantern-owned AI runs first; if it fails but preserves usable evidence, the client reads the fallback context and continues through the same Lantern save/validation boundary.
- **Multi-agent**: a coordinator or subagents may divide discovery and review work, but only current revisions and real Lantern tool outputs count as persisted state.

Do not assume a specific client name. Any MCP-capable model or orchestrator may use the same tools. Never bypass Lantern by editing JSON directly or treating an intermediate draft as saved.

## Requirement breakdown

1. On first use, call `lantern_requirement_prepare` to enable the Lantern workflow capabilities and seed their skills. Repeat calls are safe.
2. If the user supplied a file reachable by the MCP client host, call `lantern_requirement_import` with its absolute path. Set `folder` only when the user specifies a destination folder in Lantern. Keep the returned `sourcePath`.
3. When resuming an existing analysis without a known path, call `lantern_requirement_analysis_list` and select by title, source or ID. Otherwise call `lantern_requirement_context` with `sourcePath`, or call `lantern_requirement_sources` first when the desired document is already in Lantern.
4. Follow the returned Lantern analysis and outline skill instructions. Produce the `outline` and `stories` objects from its `outputContract`.
5. Preserve every exact source reference in `sourceRefs`. Do not invent a source ID.
6. For a new analysis, call `lantern_requirement_analysis_save` once with the complete result. For an existing analysis, pass its latest `existingAnalysisRevision` as `expectedRevision`.
7. Return the `analysisId`, story count, coverage-relevant source count, unresolved questions and `artifactUrl`.

## Story review

1. Call `lantern_requirement_review_context` with the `analysisId`.
2. Follow the returned Lantern review skill and `outputContract`.
3. Report only actionable conflicts, ambiguity, missing scenarios and untestable acceptance criteria.
4. Call `lantern_requirement_review_save` with the result and the current `revision`. Do not rewrite stories in the same tool call.

## Test points

1. Call `lantern_testpoints_context` with the `analysisId`.
2. Follow the returned Lantern test-point skill and `outputContract`.
3. Use only `functional`, `boundary`, `exception`, `business`, `nonfunctional`, and P0–P3 priorities.
4. Call `lantern_testpoints_save` with the complete report and the current `revision`.

## Test case generation

1. Resolve the case type from the request: `functional`, `api`, `performance`, `automation`, or a matching custom type. If the user does not specify a type, use `functional`; do not silently change a requested type.
2. Call `lantern_case_generation_setup` with the original request, any already-known IDs, and `presentation="chat"` by default. Show the recommended requirement, case type, template, output format, XMind and all matched business systems, followed by grouped, numbered choices with actual names from `available.analyses`, `sources`, `caseTypes`, type-matching `templates`, `outputFormats`, `breakdowns`, and `businessSystems`. Do not invent options or display only field names. Offer accepting the recommendation or narrowing stories/test points, and preserve already-specified IDs and selection modes. Wait for the user. Use the returned `config` only from `action=accept`; for `action=chat`, construct the same config from `recommended` after the user confirms. A form window is optional and must not be the default.
3. Prefer the saved `analysisId`. Otherwise call `lantern_requirement_analysis_list` or `lantern_requirement_sources` to locate the source before calling generation. If several sources could be “这个需求”, ask which one.
4. Call `lantern_case_generation_context` with `caseType`, the selected `analysisId` or `sourcePath`, selected `storyIds` / `testPointIds`, and any explicit `templateId`, `requirementBreakdownId`, or `businessSystemIds`. Omit optional IDs only when automatic matching is intended.
5. Treat the returned `requirementBreakdownContext` and every item in `businessContexts` as one combined generation scope. All returned business systems belong to the current requirement; use cross-system flows and dependencies instead of generating only from the first system.
6. Follow the returned type skill and template. Use `template.headers` when present. Keep API cases focused on endpoints, auth, parameters, status codes and response contracts; keep performance cases focused on workload, concurrency, duration, thresholds, monitoring and recovery; keep automation cases focused on stable locators, assertions, data setup and cleanup.
7. Generate rows that use only the selected real RO / US / TP references. Generate API and performance cases in the same unified workflow; do not route them back through the functional skill.
8. Call `lantern_case_generation_validate`. Fix and revalidate until there are no deterministic issues.
9. Call `lantern_case_generation_save` with the context revision, source hash, rows, title, format, `caseType`, selected IDs, and the returned headers. Omit `folder` to let Lantern save into the resolved case-type folder unless the user explicitly requests another folder.
10. Report the actual saved path, case type, template, associated business systems, case count, executable status and coverage. Do not claim coverage from the model response.

## Long-running MCP jobs

1. After upgrading Lantern or starting a new Codex session, call `lantern_capabilities` before guessing tool availability. Treat `false` features and unsupported managed job kinds as unavailable.
2. Use direct granular tools for short interactive exploration. Use `lantern_job_submit` when the task must survive Codex disconnects, tool timeouts or multiple poll rounds.
3. Reuse a stable `idempotencyKey` when retrying the same submission. On an uncertain response, call `lantern_job_get` with the known `jobId` before creating another job.
4. `automation_batch`, `agent_run` and `queue_batch` are Lantern-managed job kinds. For a goal-driven task, submit `agent_run` with `goal`, `url` and optional `acceptanceCriteria`; this mode does not need a case file. `get` returns unified state; `events` uses `afterSeq`; `wait` is only a convenience poll and does not own job lifetime. Give `agent_run` explicit `maxRounds / maxTools / maxElapsedMs / maxRepeatedActions / maxTokens / maxToolErrors / maxEstimatedCost` budgets when needed, with cost-per-million pricing when enforcing monetary limits; a budget stop is a blocked result, not success.
5. Pause and resume are supported for `queue_batch` and `agent_run`. Ordinary Agent pause closes the browser; resume restores remaining budget from the persisted checkpoint and reopens a fresh session, so re-open and re-snapshot. For live human takeover, call `lantern_job_handoff`: the headed browser stays open while the model stops. After the user acts, call `resume` with a factual note; the model continues from that page without assuming old refs. A 409 for pause/handoff/resume is a real unsupported operation; do not report it as paused.
6. List job evidence with `lantern_job_evidence`, then read only the needed screenshot, report, log, trace or run record with `lantern_job_evidence_read`. Use `lantern_job_bundle` for a SHA-256 Run Bundle manifest plus resource references; do not expect it to inline large files or invent a trace absent from the resource list.
7. Treat a test result as evidence-backed only after reading the returned result and relevant evidence. Job `succeeded` means the mapped execution workflow completed; preserve any separate test result status when reporting. `run.recovery` is an instruction to re-observe and adapt, not evidence of success; login/security blockers require handoff or a blocked conclusion.
8. After a user confirms a successful `agent_run`, `lantern_agent_trajectory_export` may produce a TypeScript or pytest preview. Do not call it for failed/unconfirmed runs and do not write generated files automatically: show warnings, skipped actions and environment placeholders first, then require explicit confirmation for any project write.
9. For diagnosis and regression evidence, export an offline v2 Bundle and read only the required paginated resource. Default export excludes screenshots; report whether the bundle is redacted and never request credentials or raw login state. Use Bundle diff and trend to compare the same stage and scope, not unrelated environments.
10. Before controlled replay, generate and show the failed-step preview. A replay starts a new Agent Run and must re-observe; never reuse old refs. If the source run used fixtures, prepare new fixture IDs under the new `idempotencyKey`; do not bypass the controlled fixture check.
11. Case Execution Plans and automation batches enter the durable task queue and require a compatible local or remote Worker. Automation batches snapshot and shard by `project / role / environment / version`, isolate results per shard, and merge after completion. Use the summary and compare tools before claiming a retry improved results; `retry` creates a linked child batch for failed cases and never rewrites the parent. Use `run_list` with `rootBatchId`, `parentBatchId`, `triggerId` or `triggerKind` for pagination. Automation triggers support local manual runs, scoped API/CI tokens, fixed-interval schedules and `queue / skip / replace` policies. MCP must never ask for or return a plaintext API/CI token; direct local HTTP creation or rotation returns it once for a CI secret. External dispatch requires the scoped bearer token and an idempotency key; do not assume cron syntax or remote scheduler ownership. The local Worker and trigger scheduler auto-start by default and can be disabled with `LANTERN_QUEUE_WORKER_AUTOSTART=0` and `LANTERN_TRIGGER_SCHEDULER_AUTOSTART=0`; direct panel runs keep legacy limits. Use `queue_task` only for a generic durable task with an explicit matching Worker; `pause / resume` remain unsupported.

## Deterministic Oracle and test data

1. Check `lantern_capabilities` before using Oracle tools. Treat an unavailable feature or beta capability as disabled unless the current service reports it available.
2. Preview Provider configuration with `lantern_oracle_provider_preview`, then apply only the reviewed list with `lantern_oracle_provider_apply` and the current `expectedRevision`. Never place plaintext credentials in connection, metadata, tool arguments or responses; use only `env:` or `secret:` references.
3. Collect evidence through a read-only Provider query, then read only the evidence needed. Use `lantern_oracle_evaluate` with explicit evidence references and ordinary business expectations. Do not treat model narration as a verdict and do not submit executable custom rules. Missing, mismatched or disallowed simulated evidence requires manual review, while any failed assertion fails the result.
4. Use `networkRules` only for an intentional mock or block scenario. Report `simulated=true` and matched rule IDs whenever present; mock responses are not real upstream evidence and must still obey allowed origins.
5. Preview fixtures before applying them. Production writes require user action on the local approval page; never try to approve on the user's behalf. Clean up by fixture ID and report unresolved resources instead of claiming success. For a managed Agent, fixture namespace must match the Job `idempotencyKey`, and automatic cleanup runs only at a terminal result, not on pause or human takeover.

## UI automation closure

1. Call `lantern_uiauto_projects` and select a UI project by the user's project name. A UI case conversion requires a project whose detected kind is UI and, for generated scripts, Playwright.
2. If a suitable project directory already exists, call `lantern_uiauto_project_mount`. Configure the tested base URL, storageState path and environment with `lantern_uiauto_project_update` when needed.
3. If it does not exist and the user asked to create it, call `lantern_uiauto_project_scaffold_preview` first. If the preview is valid, call `lantern_uiauto_project_scaffold_create` with the explicit parent directory, then `lantern_uiauto_project_setup_start`.
4. Poll `lantern_uiauto_project_setup_get` until installation finishes. Do not invent a different environment check when setup is blocked.
5. Call `lantern_case_automation_cases` to get stable source case IDs and `lantern_case_automation_iterations` to select or create the iteration name.
6. Call `lantern_case_automation_assess` with only the user-requested caseIds, the project and iteration. Review automatic/manual execution, scope action, flow requirement, stability, gate eligibility, roles and UI Plans. Batch large selections; do not assume the operation is one request.
7. When the user asked for the complete conversion, bind missing roles with `lantern_uiauto_project_update`, then call `lantern_case_automation_apply` with explicit `selectedAutomationCaseIds`. Keep returned automationCaseIds and uiSessionIds. Manual cases remain in the functional list and must not create fake automation rows.
8. For each returned atomic session, use `lantern_uiauto_agent_session_get`. Open the target page, inspect snapshots, wait for asynchronous conditions, perform authorized actions and bind locators with probe. Probe responses may include verified alternatives, stability sources and a semantic fingerprint; copy the recommended locator in the submitted step and let Lantern hydrate hidden metadata by `planStepId` instead of inventing alternatives. Controlled self-heal only tries non-order-dependent, non-fragile candidates and requires uniqueness and semantic identity at runtime; report `locator.self_healed` or `LOCATOR_UNRESOLVED` evidence and never describe a healed locator as a product fix. Set `actorRoleId`, checkpoint IDs/titles and `captureAs` / `valueFrom` when the case participates in a flow. For long flows, request `view=reference` to keep only `observationId / runId / generation` and reread selected history with `lantern_uiauto_agent_observation`; use `observations` and `observation_diff` instead of resending whole snapshots. New snapshots advance the generation, so never reuse an older `ref` in strict mode. New browser windows appear as `pages/pageId`; switch deliberately and re-snapshot before using refs. For iframe content, choose a `frames/frameId` handle with `frameRef` and re-snapshot; refs are page-, frame- and generation-scoped. Browser dialogs are dismissed unless `dialogPolicy=accept` is explicitly appropriate; never auto-accept financial or destructive confirmations. Upload only approved project files and treat download filenames and locations as controlled artifacts.
9. Save the Plan/IR with `lantern_uiauto_agent_save`, preview files with `lantern_uiauto_agent_emit`, run the isolated draft with `lantern_uiauto_agent_verify`, then merge with `lantern_uiauto_agent_write` only after the preview and verification are understood.
10. If the user needs smoke/regression coverage or the business chain crosses roles/pages, call `lantern_case_automation_flow_preview` first. Show ordered checkpoints, missing roles, generated Playwright code and the business-map append-only patch. After explicit confirmation, call `lantern_case_automation_flow_create`.
11. Close exploration with `lantern_uiauto_agent_close`.
12. Start formal runs with `lantern_case_automation_run`, then use `run_wait` / `run_get`. Use `run_stop` only when requested or when the run is no longer useful.
13. Report per-automationCaseId status, flow checkpoint status, failure categories, self-heal count / step evidence and report paths. A formal atomic pass may update the source case only when all linked atomic cases pass and no manual result takes precedence. A flow pass must not bulk-update source functional cases.
14. When outcomes are intermittent or a case needs quarantine, call `lantern_case_automation_flaky_list` / `flaky_get` before proposing isolation or review. Isolation and release require an explicit reason and the latest governance `expectedRevision`; ordinary runs are blocked for isolated cases unless `includeIsolated=true` is explicitly justified. Create review tasks with a bounded 1–5 rerun limit; each rerun creates a review-only evidence batch. A passing rerun only reaches `needs_manual_review` and must not change the original failed link, automation row or source case. Submit `flaky / defect / environment / inconclusive` only after reviewing the original failure and rerun evidence; report the evidence and never claim a defect was fixed by rerunning.
15. When self-healing repeats, call `lantern_case_automation_governance_suggestions` and present the aggregated steps plus stable `data-testid` / accessibility recommendations; do not edit scripts from the suggestion alone. For a failed or isolated case, `lantern_case_automation_reexplore_create` may prepare a draft session with fixed evidence and focus steps; continue only through the existing exploration tools. `lantern_case_automation_repair_preview` can create a deterministic candidate only from real successful self-heal evidence, and its response must remain read-only until the user reviews the source, changed steps, hashes and line diff. Apply only after explicit confirmation with `confirm=true` and the latest revision, and never report a passing test, released quarantine or fixed business defect unless the separate verification and release steps actually occur. Use `repair_reject` for rejected candidates and report the unchanged-script boundary.
16. For a visual regression request, use `lantern_uiauto_visual_capture` only against an already-open explorer page and show the observation metadata before any baseline write. Set a baseline with `lantern_uiauto_visual_baseline_set` only for the user-selected observation and latest `expectedRevision`; replacing an existing key requires an explicit decision. Compare with `lantern_uiauto_visual_compare`, exclude dynamic regions only when the user supplies or approves their coordinates, and treat `identical / noise / content / layout / mixed` as evidence classification rather than business verdict. Read `baseline / actual / diff` only through `lantern_uiauto_visual_image` when visual inspection is needed; never infer pixels from an image URL. Use `visual_prune` only with explicit confirmation and retention days. This capability does not authorize visual-coordinate clicking or bypass semantic locator validation.
17. For an accessibility checkpoint, call `lantern_uiauto_accessibility_scan` only on an already-open explorer page. Report the configured WCAG tags and `failOnImpact`, the `passed / issues` decision, blocking and non-blocking violations, contrast and incomplete items, keyboard order / traps / focus indicators, and `skippedFrames`. Never treat an unscanned cross-origin frame or a passing visual diff as accessibility coverage. Keyboard audit only presses Tab and must not be described as submitting or operating the business flow. Use `lantern_uiauto_accessibility_audits` to recheck history and `lantern_uiauto_accessibility_prune` only with explicit confirmation; a passing scan is only this checkpoint, not a business or release verdict.
18. For browser or responsive coverage, call `lantern_uiauto_matrix_profiles` first, then start a Playwright matrix with named presets or explicit targets through `lantern_uiauto_matrix_run`. Poll `lantern_uiauto_matrix_get` and report every target separately: only `passed` and `failed` are executed outcomes, while `blocked`, `timed_out`, and `stopped` must remain explicit coverage gaps. A `BROWSER_NOT_INSTALLED` diagnostic includes the install command; never auto-download the browser or describe that target as tested. Use `matrix_compare` to distinguish target configuration changes and regressed / new / recovered / removed / continuing failures. Stop a long run with `matrix_stop` only when requested or no longer useful, and never report a partial target pass as the whole matrix passing. Use `matrix_prune` only with explicit confirmation and retention days; it must not delete active or unexpired runs.
19. When a visible main-document element still has a strong semantic identity but its semantic locator needs visual support, capture an anchor for the current verified `ref` with `lantern_uiauto_visual_anchor_capture`, then call `lantern_uiauto_visual_anchor_resolve` in the same viewport. Report the scope, region, visual score, margin, semantic compatibility and `nameChanged`; a `matched=false`, viewport mismatch, weak/ambiguous score or incompatible tag / role / testid is not authorization to click coordinates. Continue only with the returned unique, non-order-dependent, non-fragile `recommended` semantic locator. Never persist bbox, region or screenshot coordinates as actions; read the reference image only with `visual_image(kind=anchor)` and prune anchors only with explicit confirmation and retention days.
20. For Canvas, chart, map or upload-preview evidence, capture the visible main-document visual node or its container with `lantern_uiauto_visual_object_capture`. Use an explicit `kindHint` only when the type is known; otherwise report `kindSource`, `kindReason` and `generic` truthfully. Interpret analysis as blank/content signals, not a business verdict. Use `visual_object_compare` and report exact, changed or incomparable plus dimensionsChanged and metrics; never convert object evidence into a semantic locator or click. Read images only with `visual_image(kind=object)` and prune only after explicit confirmation and retention days.
21. Before planning mobile-native, mini-program or true-device coverage, call `lantern_uiauto_platforms`. Treat only `available=true` adapters as executable and check that the required capabilities and dependencies match. Report mobile-web device descriptors as emulation with `realDevice=false`; Appium and mini-program adapters are currently planned and unavailable with `ADAPTER_NOT_IMPLEMENTED`, so do not execute or synthesize results through Playwright, HTTP, screenshots or another platform adapter. The platform query is capability discovery only and does not authorize writes.

## Blindspot completion

1. Call `lantern_case_blindspot_context` with the case path.
2. Show the actual blindspot title, category, severity, reason and current added state. Do not turn all items into a bulk default.
3. Select only items the user names or clearly approves. Call `lantern_case_blindspot_draft`.
4. Show the returned case numbers, target requirement grouping and warnings. A draft must not change the case file.
5. Call `lantern_case_blindspot_apply` only after explicit confirmation. If the file or draft revision changed, re-read and preview again.
6. Report the returned receipt and per-item case numbers. Do not mark other items as completed.

## Test report review

1. Call `lantern_test_report_context` with the report type and, when known, the target report path, selected case files and date range.
2. Use only the returned cases, test statistics, execution statistics and explicit gaps. Never estimate missing results.
3. Produce Markdown that follows the type-specific report skill. Pass the same declared statistics to `lantern_test_report_draft`.
4. Show the draft preview, report path, statistics, missing sources and warnings before applying.
5. Call `lantern_test_report_apply` only after explicit confirmation. A source or target hash conflict requires a fresh context and draft.
6. Report the saved report path, gaps that remain, and that human review is still required for release conclusions.

## Lantern memory suggestions

1. Call `lantern_memory_suggestion_context`. This reads only Lantern's suggestion queue and not the host agent's memory.
2. Present selected suggestions with target track, content, reason and duplicate warnings. Do not approve or reject unselected items.
3. Call `lantern_memory_suggestion_draft` with `action="approve"` or `action="reject"`.
4. Show scope and duplicate warnings. Call `lantern_memory_suggestion_apply` only after explicit confirmation.
5. Report the per-item receipt. Never claim that host Codex memory or approval policy was changed.

## Business-map updates

1. Call `lantern_business_map_list` for the latest revision and `lantern_business_map_get` for the target system.
2. If the target system does not exist and the user authorized creation, call `lantern_business_system_save` without a systemId.
3. Create missing directories, functions and flows with the corresponding save tools and the current `expectedRevision`.
4. Base functions and flows on the requirement, attached documents, page evidence or user statements. Use draft or lower-confidence content when evidence is incomplete; never present inferred behavior as verified without evidence.
5. Re-read the map after a revision conflict and reapply only the intended change.

### Client fallback for Lantern AI failures

1. After `lantern_business_assistant_send`, use `lantern_business_assistant_wait` or `get`.
2. If the session ends with `error` or `interrupted`, inspect `session.fallback`.
3. When `fallback.available=true` and `recommendedAction="client_fallback"` (or the legacy alias `codex_fallback`), call `lantern_business_assistant_context`, then let the calling model or orchestrator reason over the returned menu, page catalog, evidence and current map. Generate only evidence-backed assets.
4. Persist the result through `lantern_business_directory_save`, `lantern_business_function_save` and `lantern_business_flow_save` using the latest revision. Do not call `lantern_business_assistant_apply`: a failed model run has no proposal to apply.
5. When `recommendedAction="retry_login"`, refresh the login state before collecting again. When it is `fix_capture`, check the entry URL, permissions and capture scope. Never invent map content from zero evidence.
6. Keep revision checks and lower-confidence/draft markers. Report that client-side fallback was used and list the evidence gaps.

## Editing existing results

- To change one story, read the analysis, then call `lantern_requirement_story_patch` with its `storyId`, `revision` and only the changed fields.
- To remove one story, call `lantern_requirement_story_delete` with its `storyId` and current `revision`. This also removes test points that referenced the story.
- If any write returns a revision conflict, call `lantern_requirement_analysis_get` again, inspect the newer Lantern content and reapply the intended change. Never retry the old payload blindly.
- After a story change leaves existing test points, state that they need review or regeneration when the change affects behavior, acceptance criteria, boundaries or source coverage.

## Data and safety

- Never edit Lantern JSON files directly.
- Never use browser automation to click Lantern UI for ordinary operations.
- Browser automation through `lantern_uiauto_agent_*` is for the target system under test, not for clicking Lantern itself.
- Use `analysisId`, `revision` and the latest saved content before modifying.
- Disabled Lantern skills are not valid workflow rules. Use `lantern_skill_list` to check status; include disabled skills only when the user asks to inspect the store.
- Previewing means not calling the save tool. Saving is a separate explicit action.
- Bulk deletion and replacing stories require an explicit user request. Delete whole analyses only with `lantern_requirement_analysis_delete`.
- Return Lantern artifact URLs and summaries to the user.
- Report only actual tool outputs. Do not say a project, script, test, regression or business flow was created unless the corresponding write/run tool returned success.
