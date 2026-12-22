# T05-D 先红后绿证据索引

> 全部用例先红（实现/修复前）后绿；日志在 `scratch/evidence/`（git add -f 入库）。
> Node 全量基线 405=400 pass+0 fail+5 skip → 终态 424=419+0+5（只增不减 +19，含裁定 A 修正 2 新用例）。

| 注入点 | 用例 | 红日志（失败断言） | 绿证据 |
| --- | --- | --- | --- |
| V11 种子量纲缺失（tushare notes 无 ×1000、sidecar calendar/meta notes 无「无数值载荷」依据、stock-api LICENSE 发现路径） | t05d-registry D-1c/D-1e/D-2b/D-4b | `t05d-red-registry.log`（4 fail：断言「notes 须含 ×1000」「notes 须含 无数值载荷」「ingested_at 须带 +HH:MM」「LICENSE 须可发现」） | `t05d-green-full.log`（417 pass） |
| 网关 fetchCached 熔断期照打源（文件头宣称「熔断期不打源」但无冷却短路） | t05d-c05-e2e C05-E2E-3 | `t05d-red-c05e2e.log`（打源计数 12≠9「熔断期 fetchCached 不得打源」） | `t05d-green-c05e2e.log`（4 pass） |
| 网关修订链行选取不含 asOf（跨历史时点互标 superseded / 缓存回退回昨日载荷） | t05d-c05-e2e C05-E2E-3 + G5d | `t05d-red-g5d-asof.log`（2 fail：「今日落修订不得标记昨日行为前版」superseded_at 非 NULL；「失败缓存回退按 asOf 取同日内容」得 9.9≠10.2） | `t05d-green-c05e2e.log`（4 pass） |
| 主管裁定选项 A：引擎不可比/无候选 researchAllowed true→false + researchPending（PM 观察项） | t05b C05-2c/2d 断言更新 + 裁定A-1/A-2 新增 | `t05d-red-ruling-a.log`（4 fail：C05-2c「不可比=未知独立性 → 禁止研究」、C05-2d 同、裁定A-1 无候选、裁定A-2 不可比+恢复） | `t05d-green-full.log`（419 pass 含 21/21 t05b） |

说明：
- E2E-1/E2E-2（C05 场景 ①②）为 B 引擎已验语义的网关全链验收用例，实现前引擎层已有红证据（T05-B `t05b-red-C05-1-.log`/`t05b-red-C05-2-.log`），本批红证据聚焦网关层缺口（E2E-3/G5d 两处真实缺陷）。
- D-1a/1b/1d/1f/D-2a/D-3/D-4a/D-5a/5b 为存量正确语义的锁定用例（写时即绿，非红灯转绿；破坏矩阵注入点见各用例注释）。
