/**
 * S1-T05-B 逻辑层 · 共享契约类型（对齐 A worker v11 schema）
 * =====================================================
 * 本文件只声明引擎消费/产出的数据形状，不建表、不迁移。
 * 表结构由 A worker 的 v11 迁移落库（source_registry / raw_revision /
 * clean_revision / conflict / source_check_log）；本 worker 交付时附
 * 「契约核对清单」（见 scratch/s1-t05b-report.md），主管核对 A/B 清单一致性。
 *
 * 单测用内存夹具（tests/t05b-quality.test.ts 内联 schema）按同名列建表，
 * 引擎经 db 句柄以 SQL 读写这些表——集成时无需改动即可切到 A 的真迁移。
 */

/** 四级检查类型（05 第 2 条：可访问/可解析/新鲜/质量） */
export type CheckType = "accessible" | "parseable" | "fresh" | "quality";

/** 检查结果三态：pass / fail / unknown（不能以 HTTP 200 代替后三级） */
export type CheckResult = "pass" | "fail" | "unknown";

/** accessible 级显式失败分类（权限失败不重试，由恢复流程依赖此分类） */
export type AccessFailureKind =
  | "network"      // 网络错误（可重试：退避后试探）
  | "entitlement"  // 权限失败（不重试）
  | "quota";       // 配额耗尽（不重试，等配额窗口）

/** source_check_log 一行的引擎输出（写入由 engine 完成，routes/汇总只读） */
export interface CheckLogRow {
  sourceId: number;
  checkedAt: string;   // ISO 8601 带偏移
  checkType: CheckType;
  result: CheckResult;
  detail: string;
  latencyMs: number | null;
}

/** source_registry 行的引擎视图（列名对齐契约） */
export interface SourceRegistryRow {
  id: number;
  provider: string;
  upstream_family: string;
  domain: string;
  asset_class: string | null;
  region: string | null;
  adapter_version: string;
  unit_mapping: string | null;
  timezone: string | null;
  expected_update_at: string | null;
  budget_ms: number | null;
  entitlement_id: string | null;
  /** active | expired | unknown（unknown=任一必要权限未知 → 该用途关闭） */
  entitlement_status: string | null;
  purpose: string | null;
  status: string | null;
}

/** 清洗后候选值（reconciliation 输入；来自 clean_revision 或夹具） */
export interface CleanCandidate {
  sourceId: number;
  /** 上游源族（同族一票；A 的登记保证识别，本引擎按值分组投票） */
  family: string;
  instrumentId: string;
  domain: string;
  /** 业务事件时间（行情=源时间戳；日K=交易日） */
  eventAt: string;
  /** 数值载荷（价格/量/额/因子…键名随 domain） */
  values: Record<string, number | null>;
  /** 展示时间戳（盘中报价对齐用；缺省=eventAt） */
  quotedAt?: string | null;
  /** 会话（盘中报价同会话才可比；如 A 股 continuous） */
  session?: string | null;
  /** 单位（量额对账前必须同单位，不同单位=不可比不冲突） */
  unit?: string | null;
  /** 复权基准（同基准才可比；adj=复权价 / raw=原始价） */
  adjust?: string | null;
  /** 披露精度（财务半单位容差用；缺省价格类按最小价位） */
  disclosedPrecision?: number | null;
}

/** 对账域（决定阈值与规则；常量表 RECON_THRESHOLDS 可调） */
export type ReconDomain =
  | "intraday_quote"   // 盘中报价
  | "close_ohlc"       // 收盘价/日 OHLC
  | "volume_amount"    // 量额
  | "adjust_factor"    // 复权因子/公司行动
  | "calendar_meta"    // 日历/元数据/行业（不同体系不对账）
  | "financial"        // 财务披露（半单位）
  | "valuation";       // 估值（≤0.01 倍）

/** conflict 表一行的引擎输出（写库；candidates 为 JSON 全集） */
export interface ConflictRow {
  id?: number;
  domain: string;
  instrumentId: string;
  eventAt: string;
  /** 候选全集（原值并列展示，不取均值不删改） */
  candidates: { sourceId: number; family: string; values: Record<string, number | null> }[];
  /** 阈值（冲突记录至少含容差，见 05） */
  tolerance: Record<string, number>;
  /** 实际差值 */
  delta: Record<string, number>;
  /** open | resolved | waived */
  status: "open" | "resolved" | "waived";
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** 对账单域结果 */
export interface ReconVerdict {
  domain: ReconDomain;
  instrumentId: string;
  eventAt: string;
  /** comparable=已对齐完成对账；not_comparable=前置不齐（不产生冲突） */
  comparable: boolean;
  notComparableReason?: string;
  /** 独立源族数（单源族一票后 ≥2 才有对账意义） */
  independentFamilies: number;
  /** 无冲突时的一致值（同值多源返回其一；单源返回原值） */
  consensus: Record<string, number | null> | null;
  /** 冲突落库行（有冲突时） */
  conflict?: ConflictRow;
  /** 冲突字段禁止研究（C05-2 断言用） */
  researchAllowed: boolean;
  /**
   * T05-D 主管裁定（选项 A，PM 观察项）：不可比=未知独立性实质情形 → fail-closed。
   * 不可比/无候选 verdict 标 researchPending=true（禁止研究但非冲突——等齐/补候选
   * 重对账后恢复）；冲突禁研（:284）不带此标注（冲突须走 issue/仲裁处置）。
   */
  researchPending?: boolean;
}

/** 健康汇总（给 A05 GET /quality 的 data 域粒度） */
export interface DomainHealth {
  domain: string;
  /** 源族清单（如实标单源：families.length===1 时 UI 标「单源」） */
  family: string[];
  /** 四级各自最近一次结果（缺记录=unknown） */
  checks: { type: CheckType; result: CheckResult; detail: string }[];
  freshness: "fresh" | "stale" | "unknown";
  /** 未决 issues（conflict open 行 + 检查 fail 汇总） */
  issues: { id?: number; code: string; detail: string }[];
  coverage: { confirmed: number; expected: number } | null;
}

/** 可比性前置检查的注入输入（07：先对齐再对账） */
export interface ComparabilityInput {
  exchange?: string | null;
  instrument?: string | null;
  tradeDay?: string | null;
  currency?: string | null;
  session?: string | null;
  adjust?: string | null;
  scope?: string | null;
}
