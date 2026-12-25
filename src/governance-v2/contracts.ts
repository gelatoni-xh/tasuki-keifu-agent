import { z } from "zod";

export const CONTRACT_VERSION = "event-governance/1";
export const RULE_VERSION = "2026-11-24.1";
// CONTRACT_VERSION 描述数据形状；RULE_VERSION 描述治理判断规则，二者变更含义不同。
const text = z.string().trim().min(1);
export const orgTypes = [
  "unknown",
  "junior_high_school",
  "high_school",
  "university",
  "prefecture_representative",
  "student_union_select",
  "corporate_team",
  "company",
  "club",
  "organizer",
] as const;
export const dateBasis = z.enum(["unknown", "source", "inferred"]);
// Reject PDF font CJK Radicals Supplement / Kangxi Radicals (U+2E80-U+2FDF),
// Private Use Area gaiji (U+E000-U+F8FF), and replacement char (U+FFFD).
const CORRUPTED_CJK_CHAR_RE = /[\u2E80-\u2FDF\uE000-\uF8FF\uFFFD]/;
export function isCleanSourceOrgName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && !CORRUPTED_CJK_CHAR_RE.test(trimmed);
}
export const orgSchema = z
  .object({
    key: text,
    name: text.refine(isCleanSourceOrgName, {
      message:
        "Invalid organization name: contains CJK radical codepoints (U+2E80-U+2FDF), PUA gaiji, or replacement characters (normalize PDF text before submitting)",
    }),
    slug: text.optional(),
    type: z.enum(orgTypes).default("unknown"),
    sourceKey: text.optional(),
  })
  .strict();
export const membershipHintSchema = z
  .object({
    organizationKey: text,
    type: z.enum(["origin", "enrolled", "affiliated", "graduated", "staff"]),
    exclusivityGroup: z.enum(["employment", "team_registration"]).optional(),
    grade: z.number().int().min(1).max(10).optional(),
    startDate: z.iso.date().optional(),
    startYear: z.number().int().min(1800).max(2200).optional(),
    endYear: z.number().int().min(1800).max(2200).optional(),
    endDate: z.iso.date().optional(),
    endState: z.enum(["unknown", "ongoing", "ended"]).default("unknown"),
  })
  .strict();
// Reject manifest/parser formatting artifacts in person names at intake/submit time:
// leading/trailing punctuation (-, *, ※, etc.), brackets ()/（）/[]/【】, digits, or mojibake '?'.
// Legitimate separators (spaces, ・, ー, '.', "'", comma in "KIM, YONG SOO", internal hyphen in "Jean-Paul") remain allowed.
const DIRTY_PERSON_NAME_RE =
  /(^[\-\－\‐\―\—\*※◎○●★☆△▲□■†‡+/\\:,;!?・.'’_＿]|[\-\－\‐\―\—\*※◎○●★☆△▲□■†‡+/\\:,;!?_＿]$|[()（）\[\]【】<>《》「」0-9０-９\*※◎○●★☆△▲□■†‡+/\\:;!?=#@&%$_＿\u2E80-\u2FDF\uE000-\uF8FF\uFFFD])/;
export function isCleanSourcePersonName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && !DIRTY_PERSON_NAME_RE.test(trimmed);
}

function normalizeKatakanaForGaijiCheck(raw: string): string {
  const nfkc = raw.normalize("NFKC").trim();
  let out = "";
  for (const ch of nfkc) {
    const code = ch.charCodeAt(0);
    out += code >= 0x3041 && code <= 0x3096 ? String.fromCharCode(code + 0x60) : ch;
  }
  return out;
}

const GAIJI_DROP_RULES: ReadonlyArray<{
  code: string;
  mode: "prefix" | "suffix" | "contains";
  kanaRe: RegExp;
  requiredKanjiRe: RegExp;
}> = [
  {
    code: "taka_missing_kou",
    mode: "prefix",
    kanaRe: /^タカ(?:ハシ|ダ|ギ|シマ|ハタ|ノ|ミ|ヤマ|ハラ|オキ|マツ|イ|オカ|ツ|マ|ミヤ|ク|サ|クワ|シ|イシ|ツキ|ナシ|モリ|モト|サキ|セ|ト|ヌマ|ベ|ヤ|キ)/u,
    requiredKanjiRe: /[高髙隆孝貴崇昂喬鷹]/u,
  },
  {
    code: "saki_missing_saki",
    mode: "suffix",
    kanaRe: /(?:サキ|ザキ)$/u,
    requiredKanjiRe: /[崎﨑嵜咲先木㟢碕]/u,
  },
  {
    code: "hama_missing_hama",
    mode: "contains",
    kanaRe: /ハマ/u,
    requiredKanjiRe: /[浜濱濵]/u,
  },
  {
    code: "yanagi_missing_yanagi",
    mode: "contains",
    kanaRe: /ヤナギ/u,
    requiredKanjiRe: /[柳栁]/u,
  },
  {
    code: "kuwa_missing_kuwa",
    mode: "contains",
    kanaRe: /クワ/u,
    requiredKanjiRe: /[桑桒鍬和]/u,
  },
  {
    code: "matsu_missing_matsu",
    mode: "contains",
    kanaRe: /マツ/u,
    requiredKanjiRe: /[松枩末柗]/u,
  },
  {
    code: "se_missing_se",
    mode: "contains",
    kanaRe: /セ(?:コ|ガワ|グチ|ト|ザキ|シマ|ノ)/u,
    requiredKanjiRe: /[瀬瀨世勢妹芹早谷施]/u,
  },
];

/**
 * Detect likely upstream JIS X 0208 gaiji drop where kana is intact but the
 * corresponding kanji (髙/﨑/濵/栁/桒/枩/瀨 etc.) was silently stripped.
 */
export function detectSuspectedGaijiDrop(name: string, kana?: string | null): string | null {
  if (!kana) return null;
  const cleanJa = name.replace(/[\s　]+/gu, "");
  if (!/[\u4e00-\u9fff]/u.test(cleanJa)) return null;
  const nk = normalizeKatakanaForGaijiCheck(kana);
  if (!/[\u30a0-\u30ff]/u.test(nk)) return null;
  const surnameKana = nk.split(/[\s　]+/u).filter(Boolean)[0] ?? nk;
  for (const rule of GAIJI_DROP_RULES) {
    if (rule.kanaRe.test(surnameKana) && !rule.requiredKanjiRe.test(cleanJa)) {
      return `suspected_gaiji_drop:${rule.code}`;
    }
  }
  return null;
}

export const rowSchema = z
  .object({
    key: text,
    sourceKey: text.optional(),
    sourceUrl: z.url().optional(),
    name: text.refine(isCleanSourcePersonName, {
      message:
        "Invalid person name: contains leading/trailing symbols, brackets, digits, underscores, or corrupted characters (fix manifest parser before submitting)",
    }),
    slug: text.optional(),
    kana: text.optional(),
    roman: text.optional(),
    birthDate: z.iso.date().optional(),
    organizationKey: text.optional(),
    memberships: z.array(membershipHintSchema).default([]),
    // hometown 与 registeredPrefecture 是两个独立事实，禁止互相推断。
    hometown: text.optional(),
    registeredPrefecture: text.optional(),
    // 仅当赛事及对应组别已核实具备官方公认记录资格（如 JAAF / WA / WRk 公认，或大会要项明文认定）时
    // 才写入当日有效完赛成绩；非公认赛、商业赛、报名资格参考记录（資格記録）或未查实公认资格的比赛必须留空 []。
    // 注：marathon / ten_mile 项目默认（isDeclaredPb !== true）仅在库内已有 PB 且本次严格更快时更新，不从单场完赛凭空新建；
    // 仅当来源明确声明该成绩为选手自己ベスト/PB（如官方名册、Entry List PB 列、历代榜单）时设置 isDeclaredPb: true。
    pbs: z
      .array(
        z
          .object({
            discipline: text,
            mark: text,
            sourceId: text.optional(),
            competitionName: text.optional(),
            isDeclaredPb: z.boolean().optional(),
          })
          .strict(),
      )
      .default([]),
    mark: text.optional(),
    rank: z.number().int().positive().nullable().optional(),
    teamRank: z.number().int().positive().nullable().optional(),
    grade: z.number().int().positive().optional(),
    notes: z.string().optional(),
  })
  .strict()
  .superRefine((row, ctx) => {
    const gaijiIssue = detectSuspectedGaijiDrop(row.name, row.kana);
    if (gaijiIssue) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: `Invalid person name: ${gaijiIssue} (kana="${row.kana}", name="${row.name}")`,
      });
    }
  });
export const teamSchema = z
  .object({
    organizationKey: text,
    squadLabel: z.string().trim().max(16).optional(),
    finalRank: z.number().int().positive().nullable().optional(),
    finalMark: text.optional(),
    leg: z.number().int().positive().optional(),
    cumulativeRank: z.number().int().positive().nullable().optional(),
    cumulativeMark: text.optional(),
    gapFromLeader: text.optional(),
    notes: z.string().optional(),
  })
  .strict()
  .superRefine((team, ctx) => {
    if (team.leg === undefined && [team.cumulativeRank, team.cumulativeMark, team.gapFromLeader].some(value => value !== undefined))
      ctx.addIssue({ code: "custom", message: "Cumulative snapshots require a leg" });
  });
export const batchInputSchema = z
  .object({
    unitType: z.enum(["leg", "heat", "group"]),
    unitKey: text,
    sequence: z.number().int().nonnegative(),
    sourcePayload: z.unknown().optional(),
    sourceId: text,
    raceSlug: text,
    organizations: z.array(orgSchema),
    rows: z.array(rowSchema).min(1),
    teams: z.array(teamSchema).default([]),
  })
  .strict()
  .superRefine((batch, ctx) => {
    // 在进入 worker 前拒绝结构性损坏，避免运行中静默丢行或错连组织。
    for (const [field, values] of [
      ["rows", batch.rows],
      ["organizations", batch.organizations],
    ] as const) {
      const keys = values.map((v) => v.key);
      if (new Set(keys).size !== keys.length)
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "duplicate source row/entity key",
        });
    }
    const orgs = new Set(batch.organizations.map((o) => o.key));
    for (const row of batch.rows)
      for (const k of [
        row.organizationKey,
        ...row.memberships.map((m) => m.organizationKey),
      ]) {
        if (k && !orgs.has(k))
          ctx.addIssue({
            code: "custom",
            message: `Unknown organization key: ${k}`,
          });
      }
    for (const team of batch.teams)
      if (!orgs.has(team.organizationKey))
        ctx.addIssue({
          code: "custom",
          message: `Unknown team: ${team.organizationKey}`,
        });

    // Reject duplicate (organizationKey, squadLabel, leg) entries and enforce explicit squadLabels for multi-squad teams.
    const teamEntryKeys = new Set<string>();
    const teamsByOrgLeg = new Map<string, Array<{ squadLabel: string }>>();
    for (const team of batch.teams) {
      const label = team.squadLabel?.trim() ?? "";
      const legKey = team.leg ?? "overall";
      const entryKey = `${team.organizationKey}::${label}::${legKey}`;
      if (teamEntryKeys.has(entryKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["teams"],
          message: `Duplicate team entry for organizationKey="${team.organizationKey}" squadLabel="${label}" leg="${legKey}"`,
        });
      }
      teamEntryKeys.add(entryKey);
      const groupKey = `${team.organizationKey}::${legKey}`;
      const list = teamsByOrgLeg.get(groupKey) ?? [];
      list.push({ squadLabel: label });
      teamsByOrgLeg.set(groupKey, list);
    }
    for (const [groupKey, list] of teamsByOrgLeg) {
      if (list.length > 1 && list.some((item) => !item.squadLabel)) {
        ctx.addIssue({
          code: "custom",
          path: ["teams"],
          message: `Multi-squad team entries require non-empty squadLabel for every squad (${groupKey})`,
        });
      }
    }

    // For ekiden leg batches that carry team standings, enforce 1:1 parity between rows and teams (including DNF/OP/multi-squad).
    if (batch.unitType === "leg" && batch.teams.length > 0) {
      if (batch.rows.length !== batch.teams.length) {
        ctx.addIssue({
          code: "custom",
          path: ["teams"],
          message: `Ekiden leg batch must have equal rows (${batch.rows.length}) and teams (${batch.teams.length}) counts; include DNF/OP rows and teams`,
        });
      }
      const rowOrgCounts = new Map<string, number>();
      for (const row of batch.rows) {
        if (row.organizationKey) {
          rowOrgCounts.set(row.organizationKey, (rowOrgCounts.get(row.organizationKey) ?? 0) + 1);
        }
      }
      const teamOrgCounts = new Map<string, number>();
      for (const team of batch.teams) {
        teamOrgCounts.set(team.organizationKey, (teamOrgCounts.get(team.organizationKey) ?? 0) + 1);
      }
      for (const [orgKey, rowCount] of rowOrgCounts) {
        const teamCount = teamOrgCounts.get(orgKey) ?? 0;
        if (rowCount !== teamCount) {
          ctx.addIssue({
            code: "custom",
            path: ["teams"],
            message: `Ekiden leg org count mismatch for "${orgKey}": rows=${rowCount}, teams=${teamCount} (use squadLabel for A/B teams)`,
          });
        }
      }
    }

    // Reject formal school/corporate organization names that embed an A/B/C squad suffix instead of using team.squadLabel.
    const formalOrgTypes = new Set(["university", "high_school", "junior_high_school", "corporate_team"]);
    for (const org of batch.organizations) {
      if (!formalOrgTypes.has(org.type)) continue;
      if (
        /(?:大学|高校|高等学校|中学校|中学)[\s・]?[A-EＡ-Ｅ]$/u.test(org.name) ||
        /[ぁ-んァ-ヶ一-龯](?:[\s・]+[A-EＡ-Ｅ]|[A-EＡ-Ｅ]チーム)$/u.test(org.name)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["organizations"],
          message: `Organization name "${org.name}" embeds a squad suffix; normalize the base organization name and set team.squadLabel instead`,
        });
      }
    }
  });
export const manifestSchema = z
  .object({
    version: z.literal(CONTRACT_VERSION),
    requestKey: text,
    eventEditionId: text,
    mode: z.enum(["dry_run", "apply"]).default("dry_run"),
    // 主体已存在时可只跑某个治理子图；person_facts_only 要求 sourceKey 已有映射。
    agentMode: z.enum(["full", "membership_only", "person_facts_only"]).default("full"),
    batches: z.array(batchInputSchema).min(1),
  })
  .strict()
  .superRefine((v, ctx) => {
    // 一个任务内的 sequence 和 batch key 必须唯一，保证顺序和幂等键稳定。
    if (new Set(v.batches.map((b) => b.sequence)).size !== v.batches.length)
      ctx.addIssue({ code: "custom", message: "Duplicate batch sequence" });
    if (
      new Set(v.batches.map((b) => `${b.unitType}:${b.unitKey}`)).size !==
      v.batches.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate batch key" });
  });
export type BatchInput = z.infer<typeof batchInputSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type OrgInput = z.infer<typeof orgSchema>;
export type PersonRow = z.infer<typeof rowSchema>;
export type MembershipHint = z.infer<typeof membershipHintSchema>;
export type Basis = z.infer<typeof dateBasis>;
export const evidenceSchema = z
  .object({
    sourceId: text.optional(),
    sourceKey: text.optional(),
    url: text.optional(),
    quote: text.optional(),
    fetchedAt: text.optional(),
    hash: text.optional(),
  })
  .strict();
export type Evidence = z.infer<typeof evidenceSchema>;
export type Finding = {
  key: string;
  code: string;
  subjectRef: string;
  severity: "info" | "warning" | "serious";
  status: "resolved" | "unresolved" | "informational";
  reason: string;
  evidence: Evidence[];
};
export type Window = {
  startYear?: number;
  endYear?: number;
  startDate?: string;
  endDate?: string;
  startBasis: Basis;
  endBasis: Basis;
  endState: "unknown" | "ongoing" | "ended";
  evidence?: Record<string, unknown>;
};
export type Org = {
  id: string;
  slug: string;
  nameJa: string;
  type: (typeof orgTypes)[number];
  prefecture?: string | null;
  updatedAt?: string;
  aliases?: string[];
};
export type Person = {
  id: string;
  slug: string;
  displayNameJa: string;
  displayNameKana?: string | null;
  displayNameRoman?: string | null;
  birthDate?: string | null;
  hometown?: string | null;
  registeredPrefecture?: string | null;
  registeredAssociationEvidence?: import("./registration.js").AssociationEvidence[];
  updatedAt?: string;
  aliases?: string[];
};
export type Membership = Window & {
  role?: string;
  faculty?: string;
  department?: string;
  cohort?: string;
  id: string;
  personId: string;
  organizationId: string;
  type: MembershipHint["type"];
  organizationType: Org["type"];
  exclusivityGroup?: string;
  updatedAt?: string;
};
export type PB = {
  id: string;
  personId: string;
  discipline: string;
  mark: string;
  markMillis: number | null;
  reliability: number;
  updatedAt: string;
};
export type Source = { id: string; reliability: number };
export type Context = {
  raceId: string;
  raceDate?: string;
  associationSourceDate?: string;
  editionId: string;
  competitionSlug?: string;
  competitionName?: string;
  expectedOrganizationTypes?: Org["type"][];
  source: Source;
  sources: Source[];
  organizations: Org[];
  people: Person[];
  memberships: Membership[];
  pbs: PB[];
  historicalReferences?: Array<{
    id: string; personId: string; sourceId: string; sourceKey: string; entityType: string; sourceUrl?: string;
  }>;
  historicalResults?: Array<{
    id: string; personId: string; organizationId?: string; organizationName?: string;
    raceId: string; raceSlug: string; raceName: string; raceDate?: string;
    mark?: string; notes?: string; isStarter?: boolean; sourceId?: string;
  }>;
  sourceMappings: {
    sourceId: string;
    entityType: string;
    sourceKey: string;
    personId?: string;
    organizationId?: string;
  }[];
};
export type Operation =
  | { kind: "create_organization"; entity: Org }
  | { kind: "create_person"; entity: Person }
  | {
      kind: "source_mapping";
      entityType: "person" | "organization" | "governance_person_observation";
      sourceKey: string;
      targetId: string;
      sourceUrl?: string;
    }
  | {
      kind: "name_variant";
      entityType: "person" | "organization";
      targetId: string;
      value: string;
    }
  | { kind: "membership"; membership: Membership }
  | { kind: "delete_membership"; membershipId: string; personId: string; organizationId: string; retainedId: string }
  | { kind: "person_fact"; personId: string; field: "birthDate" | "hometown"; value: string }
  | { kind: "person_fact"; personId: string; field: "registeredPrefecture"; value: string; asOf: string }
  | {
      kind: "personal_best";
      personId: string;
      discipline: string;
      mark: string;
      markMillis: number;
      sourceId: string;
      achievedOn?: string;
      competitionName?: string;
    }
  | {
      kind: "race_result";
      personId: string;
      organizationId?: string;
      organizationNameSnapshot?: string;
      row: Pick<
        PersonRow,
        "key" | "mark" | "rank" | "teamRank" | "grade" | "notes"
      >;
    }
  | {
      kind: "team_result";
      organizationId?: string | null;
      teamNameSnapshot?: string | null;
      team: z.infer<typeof teamSchema>;
    }
  | {
      kind: "merge_person" | "merge_organization";
      canonicalId: string;
      duplicateId: string;
      evidence: Evidence[];
    }
  | {
      kind: "split_person";
      fromPersonId: string;
      target: Person;
      raceResultIds: string[];
      membershipIds: string[];
      sourceReferenceIds: string[];
      evidence: Evidence[];
    };
export type Change = {
  key: string;
  idempotencyKey: string;
  operation: Operation;
  expectedVersions: Record<string, string>;
  reason: string;
  evidence: Evidence[];
  agentKey: string;
};
export type Metrics = {
  ruleDecisions: number;
  llmCalls: number;
  networkCalls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  costKnown?: boolean;
  llmModels: string[];
  durationMs: number;
  stoppedReasons: string[];
  accountedCallIds?: string[];
  normalizationStages?: Array<{ stage: string; inputCount: number; resolvedCount: number; remainingCount: number; durationMs: number }>;
  normalizationPolicyVersion?: string;
  normalizationDnsSkipped?: string[];
  personIdentityTriage?: Array<{ subjectRef: string; stage: string; verdict: string; assessments: Array<{
    candidateId: string; nameRelation: string; samePersonPlausibility: string; reason: string;
  }> }>;
  personResearchRouting?: Array<{ subjectRef: string; eligible: boolean; reason: string; candidateIds: string[] }>;
  organizationResearch?: Array<{ subjectRef: string; candidateCount: number; eligibility: "unresolved_light" | "cross_check_conflict"; result: string }>;
  normalizationSummary?: { crossCheckIssues: number; organizationCorrections: number; affectedPeople: number; reassessedPeople: number; affectedPeopleResolved: number };
  normalizationWarnings?: Array<{ itemKey: string; code: string; ignoredTargetId: string; evidenceRefs?: string[]; reason?: string }>;
  membershipOrganizations?: { considered: number; matched: number; created: number; unresolved: number };
  membershipResearchPeople?: number;
  membershipConflictFindings?: number;
  membershipRowsConsidered?: number;
  membershipImplicitHints?: number;
  membershipDnsRowsIncluded?: number;
  membershipChangesPlanned?: number;
  normalizationRuleMatches?: Array<{ subjectRef: string; targetId: string; rule: string; evidenceRefs: string[]; weakerCandidateIds: string[] }>;
  researchCalls?: Array<{
    callId?: string; stage?: string; itemCount?: number;
    attemptNo?: number; maxAttempts?: number; retryReason?: string; retryExhausted?: boolean;
    model: string;
    category: string;
    durationMs: number;
    webSearchCalls?: number;
    inputTokens: number;
    outputTokens: number;
    stoppedReason: string | null;
    providerRequestId?: string;
    clientRequestId?: string;
    startedAt?: string;
    endpoint?: string;
    requestBytes?: number;
    requestFingerprint?: string;
    networkEnabled?: boolean;
    timeoutMs?: number;
    httpStatus?: number;
    headersReceivedMs?: number;
    responseHeaders?: Record<string, string>;
    usageReported?: boolean;
    responseId?: string;
    responseStatus?: string;
    outputTypes?: string[];
    outputTextLength?: number;
    refusalCount?: number;
    diagnostic?: {
      phase: string;
      code: string;
      errorName?: string;
      parserPosition?: number;
      issueCount?: number;
      issues?: Array<{ code: string; path: string[] }>;
      upstream?: { code?: string; type?: string; param?: string; message?: string; incompleteReason?: string; requestId?: string };
      eventType?: string;
      sequenceNumber?: number;
      bodyFormat?: string;
      bodyBytesRead?: number;
      bodyTruncated?: boolean;
      bodyReadError?: string;
    };
  }>;
};
export type AgentResult = {
  agentKey: string;
  skipped: boolean;
  findings: Finding[];
  changes: Change[];
  metrics: Metrics;
};
export type Plan = {
  batchId: string;
  raceId: string;
  sourceId: string;
  editionId: string;
  mode: Manifest["mode"];
  changes: Change[];
  findings: Finding[];
  agents: AgentResult[];
  summary: Record<string, unknown>;
};
export type Resolution = {
  organizationMap: Record<string, string>;
  personMap: Record<string, string>;
  findings: Finding[];
  changes: Change[];
  metrics: Metrics;
};
export const emptyMetrics = (): Metrics => ({
  ruleDecisions: 0,
  llmCalls: 0,
  networkCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  estimatedCostUsd: 0,
  llmModels: [],
  durationMs: 0,
  stoppedReasons: [],
});
