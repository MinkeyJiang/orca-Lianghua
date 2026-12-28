/**
 * 同花顺 iFind 数据源契约（期1A · hithink-source-1a）
 * ================================
 * 纯描述性契约/描述模块：供期1B（真实取数适配器）按此实现。本模块不接运行时、
 * 不发请求、不导入任何 db/gateway/fetch 依赖——只导出类型、常量与登记口径。
 *
 * 登记面（v19 迁移，provider=ifind / upstream_family=ifind）：
 * - entitlement_status=unknown（不虚造授权；期1B 接通前须补授权核实记录）；
 * - purpose=explore / status=active（单源仅探索，权威单源白名单另行决策）；
 * - adapter_version 共享前缀 v1-api；三行 domain/asset_class 见 IFIND_REGISTRY_ROWS。
 *
 * 量纲（unit_mapping，与 v19 登记 + v20 修正逐字一致；期1B 实测 CLI 0.2.12）：
 * - 价格 元（按最小跳动 tick 对账，tick 由证券主档注入）；
 * - 成交量 股（A股一手=100 股换算基线）；
 * - 成交额 元（v19 曾登记万元×10000；期1B 实测 turnover 返回原始货币元——
 *   600519 单日样本 2.88e9 元≈28.8 亿元，×10000 会虚化量级；v20 修正为元直通）；
 * - 涨跌幅 pct-乘百（已乘百口径，对账前 ÷100 归一）。
 */

/** iFind 登记的 domain 取值（期1A 口径） */
export const IFIND_PROVIDER = "ifind" as const;
export const IFIND_UPSTREAM_FAMILY = "ifind" as const;
/** adapter_version 共享前缀（期1A 三行登记口径） */
export const IFIND_ADAPTER_VERSION_PREFIX = "v1-api" as const;

/** adapter_version 三行各不同（UNIQUE (provider, domain, adapter_version)） */
export const IFIND_ADAPTER_VERSIONS = {
  quote: "v1-api",
  dailyKlineStock: "v1-api-stock",
  dailyKlineEtf: "v1-api-etf",
} as const;

/** 期1A 登记的 domain 集合 */
export const IFIND_DOMAINS = ["quote", "daily-kline"] as const;
export type IfindDomain = (typeof IFIND_DOMAINS)[number];

/** 期1A 登记的 asset_class 集合（daily-kline 两行按标的类型分登记） */
export type IfindAssetClass = "stock" | "etf";

/** 期1A 登记的 entitlement/purpose/status 口径（不虚造授权） */
export const IFIND_ENTITLEMENT_STATUS = "unknown" as const;
export const IFIND_PURPOSE = "explore" as const;
export const IFIND_STATUS = "active" as const;

/** 量纲词表（与 T05-D D-1b 词表一致；万元保留词表位，v20 起 ifind 无缩放单位） */
export type IfindUnit = "元" | "股" | "pct-乘百" | "万元";

/** unit_mapping（源单位→标准单位；与 v19+v20 修正后 source_registry.unit_mapping 逐字一致） */
export const IFIND_UNIT_MAPPING = {
  quote: { price: "元", pct: "pct-乘百" },
  dailyKline: { price: "元", volume: "股", amount: "元" },
} as const satisfies Record<string, Record<string, IfindUnit>>;

/**
 * 成交额口径：元直通（v20 修正；期1B 实测 CLI 0.2.12 turnover=原始货币元）。
 * v19 曾登记万元×10000——实测 600519 单日 2.88e9 元，×10000 会虚化成 2.88 万亿；
 * 常量保留名称供历史引用，值改为 1（直通，不换算）。
 */
export const IFIND_AMOUNT_WAN_TO_YUAN = 1 as const;

/** 涨跌幅已乘百口径（对账前 ÷100 归一） */
export const IFIND_PCT_SCALED_BY_100 = 100 as const;

/** v19 source_registry 登记行的最小只读视图（字段名与表列一致） */
export interface IfindRegistryRow {
  provider: typeof IFIND_PROVIDER;
  upstream_family: typeof IFIND_UPSTREAM_FAMILY;
  domain: IfindDomain;
  asset_class: IfindAssetClass;
  region: "CN";
  adapter_version: (typeof IFIND_ADAPTER_VERSIONS)[keyof typeof IFIND_ADAPTER_VERSIONS];
  unit_mapping: string;
  timezone: "Asia/Shanghai";
  entitlement_status: typeof IFIND_ENTITLEMENT_STATUS;
  purpose: typeof IFIND_PURPOSE;
  status: typeof IFIND_STATUS;
}

/** 期1A 三行登记精确口径（期望值；迁移测试以逐字段断言锁定） */
export const IFIND_REGISTRY_ROWS: readonly {
  domain: IfindDomain;
  asset_class: IfindAssetClass;
  adapter_version: IfindRegistryRow["adapter_version"];
  unit_mapping: Record<string, IfindUnit>;
}[] = [
  {
    domain: "quote",
    asset_class: "stock",
    adapter_version: "v1-api",
    unit_mapping: { price: "元", pct: "pct-乘百" },
  },
  {
    domain: "daily-kline",
    asset_class: "stock",
    adapter_version: "v1-api-stock",
    unit_mapping: { price: "元", volume: "股", amount: "元" },
  },
  {
    domain: "daily-kline",
    asset_class: "etf",
    adapter_version: "v1-api-etf",
    unit_mapping: { price: "元", volume: "股", amount: "元" },
  },
] as const;

/** 期1B 取数请求（适配器入参契约；期1B 实现前不接运行时） */
export interface IfindFetchRequest {
  /** 三行登记之一（quote / daily-kline stock / daily-kline etf） */
  domain: IfindDomain;
  assetClass: IfindAssetClass;
  /** 市场前缀代码（如 SH600519 / SH510300） */
  instrumentId: string;
  /** quote 用当日；daily-kline 用窗口起止（含端点） */
  asOf?: string;
  from?: string;
  to?: string;
  /** 期望最大返回根数（daily-kline；合同默认 1600 与 KLINE_MAX_COUNT 对齐） */
  count?: number;
}

/** 期1B 取数响应载荷的最小契约（字段名以适配器实测为准，期1B 落地时修订） */
export interface IfindKlinePayload {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** 源原始单位（元；v20 修正口径——直通不换算） */
  amount?: number;
}

/** 期1B 适配器返回信封（对齐网关 GatewayResponse 语义；本模块不实现适配器） */
export interface IfindFetchResult {
  ok: boolean;
  degraded: boolean;
  /** 源单位原始载荷（未换算） */
  raw?: IfindKlinePayload[];
  /** 降级/失败原因（ok=false 时必填；不虚造数据） */
  reason?: string;
}
