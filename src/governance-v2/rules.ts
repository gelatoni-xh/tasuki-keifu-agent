// 修改被 Graph 使用的基础规则时，主动提醒用户核对观测页对应节点的三语规则说明。
// 阶段性调整可暂缓同步，待发布版本确定后再检查实际 diff。
import { createHash } from "node:crypto";
import type { Basis, Membership, Window } from "./contracts.js";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export const fingerprint = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
export const stableId = (...parts: string[]) =>
  `gov_${fingerprint(parts).slice(0, 28)}`;
export const KANJI_VARIANT_FROM =
  "髙﨑邊邉齋斎廣澤櫻濱濵嶋嶌眞國學實壽榮關龍條澁塚𠮷德惠萬圓會彌藏鐵藝體黑增寬橫步瀨瀧";
export const KANJI_VARIANT_TO =
  "高崎辺辺斉斉広沢桜浜浜島島真国学実寿栄関竜条渋塚吉徳恵万円会弥蔵鉄芸体黒増寛横歩瀬滝";
const kanjiVariantMap = new Map(
  [...KANJI_VARIANT_FROM].map((ch, i) => [ch, [...KANJI_VARIANT_TO][i]]),
);
export const normalizeName = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\s・･]/gu, "")
    .toLocaleLowerCase("ja");
// 仅用于候选召回，避免异体字漏查；不放宽确定性自动匹配条件。
export const normalizeSearchName = (s: string) =>
  [...normalizeName(s)].map((ch) => kanjiVariantMap.get(ch) ?? ch).join("");
export function normalizePersonDisplayNameJa(value: string) {
  const normalized = value.replace(/　/g, " ").replace(/\s+/gu, " ").trim();
  return /[\p{Script=Han}々]/u.test(normalized)
    ? normalized.replace(/ /g, "")
    : normalized;
}
export const normalizeOrganizationName = (s: string) =>
  normalizeName(s)
    .replace(/高等学校$/u, "高校")
    .replace(/大学$/u, "大")
    .replace(/付属/gu, "附属");

/**
 * Recall-only matcher for Japanese school abbreviations such as
 * 明大 -> 明治大学, 立大 -> 立教大学, 拓大 -> 拓殖大学, 東国大 -> 東京国際大学,
 * 市船橋 -> 市立船橋高校. Never loosens deterministic auto-matching.
 */
export function isOrganizationAbbreviationRecallMatch(
  inputName: string,
  candidateName: string,
  organizationType?: string,
): boolean {
  if (!["university", "high_school"].includes(organizationType ?? "")) return false;
  const needle = normalizeOrganizationName(inputName);
  const haystack = normalizeOrganizationName(candidateName);
  if (needle.length < 2 || haystack.length <= needle.length) return false;
  const nChars = [...needle];
  const hChars = [...haystack];
  if (nChars[0] !== hChars[0]) return false;
  let hi = 1;
  for (let ni = 1; ni < nChars.length; ni++) {
    const found = hChars.indexOf(nChars[ni], hi);
    if (found === -1) return false;
    hi = found + 1;
  }
  return true;
}

export function organizationAbbreviationLikePattern(
  inputName: string,
  organizationType?: string,
): string | undefined {
  if (!["university", "high_school"].includes(organizationType ?? "")) return undefined;
  const needle = normalizeOrganizationName(inputName);
  const chars = [...needle];
  if (chars.length < 2) return undefined;
  const escaped = chars.map((ch) => ch.replace(/[\\%_]/g, "\\$&"));
  return `${escaped.join("%")}%`;
}

// Only organizations with a stable school or corporate-team identity can
// create a Membership from a race representation. Clubs, companies,
// prefecture selections and unknown labels remain race-result metadata.
export function isMembershipOrganizationType(type: string | undefined) {
  return ["junior_high_school", "high_school", "university", "corporate_team"].includes(type ?? "");
}

// Formal organization types allowed for reuse when an input organization is
// tagged as unknown (matches main site publicOrganizationTypes).
export function isFormalOrganizationType(type: string | undefined) {
  return [
    "junior_high_school",
    "high_school",
    "university",
    "prefecture_representative",
    "student_union_select",
    "corporate_team",
  ].includes(type ?? "");
}

const KATAKANA_DIGRAPHS: Record<string, string> = {
  キャ: "kya", キュ: "kyu", キョ: "kyo",
  シャ: "sha", シュ: "shu", シェ: "she", ショ: "sho",
  チャ: "cha", チュ: "chu", チェ: "che", チョ: "cho",
  ニャ: "nya", ニュ: "nyu", ニョ: "nyo",
  ヒャ: "hya", ヒュ: "hyu", ヒョ: "hyo",
  ミャ: "mya", ミュ: "myu", ミョ: "myo",
  リャ: "rya", リュ: "ryu", リョ: "ryo",
  ギャ: "gya", ギュ: "gyu", ギョ: "gyo",
  ジャ: "ja", ジュ: "ju", ジェ: "je", ジョ: "jo",
  ビャ: "bya", ビュ: "byu", ビョ: "byo",
  ピャ: "pya", ピュ: "pyu", ピョ: "pyo",
  ファ: "fa", フィ: "fi", フェ: "fe", フォ: "fo", フュ: "fyu",
  ティ: "ti", トゥ: "tu", ディ: "di", ドゥ: "du", デュ: "dyu",
  ウィ: "wi", ウェ: "we", ウォ: "wo",
  ヴァ: "ba", ヴィ: "bi", ヴ: "bu", ヴェ: "be", ヴォ: "bo",
  ツァ: "tsa", ツィ: "tsi", ツェ: "tse", ツォ: "tso",
  イェ: "ie", クァ: "kwa", グァ: "gwa",
};

const KATAKANA_MONOGRAPHS: Record<string, string> = {
  ア: "a", イ: "i", ウ: "u", エ: "e", オ: "o",
  カ: "ka", キ: "ki", ク: "ku", ケ: "ke", コ: "ko",
  サ: "sa", シ: "shi", ス: "su", セ: "se", ソ: "so",
  タ: "ta", チ: "chi", ツ: "tsu", テ: "te", ト: "to",
  ナ: "na", ニ: "ni", ヌ: "nu", ネ: "ne", ノ: "no",
  ハ: "ha", ヒ: "hi", フ: "fu", ヘ: "he", ホ: "ho",
  マ: "ma", ミ: "mi", ム: "mu", メ: "me", モ: "mo",
  ヤ: "ya", ユ: "yu", ヨ: "yo",
  ラ: "ra", リ: "ri", ル: "ru", レ: "re", ロ: "ro",
  ワ: "wa", ヲ: "o", ン: "n",
  ガ: "ga", ギ: "gi", グ: "gu", ゲ: "ge", ゴ: "go",
  ザ: "za", ジ: "ji", ズ: "zu", ゼ: "ze", ゾ: "zo",
  ダ: "da", ヂ: "ji", ヅ: "zu", デ: "de", ド: "do",
  バ: "ba", ビ: "bi", ブ: "bu", ベ: "be", ボ: "bo",
  パ: "pa", ピ: "pi", プ: "pu", ペ: "pe", ポ: "po",
  ァ: "a", ィ: "i", ゥ: "u", ェ: "e", ォ: "o",
  ャ: "ya", ュ: "yu", ョ: "yo", ヴ: "bu",
};

export function hasForeignNameScript(value: string): boolean {
  const nfkc = value.normalize("NFKC");
  return /[A-Za-z]/u.test(nfkc) || /[\p{Script=Katakana}]/u.test(nfkc);
}

export function katakanaToLatin(raw: string): string {
  const s = raw.normalize("NFKC");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "ー") continue;
    if (ch === "ッ") continue;
    const pair = s.slice(i, i + 2);
    if (KATAKANA_DIGRAPHS[pair]) {
      out += KATAKANA_DIGRAPHS[pair];
      i++;
      continue;
    }
    if (KATAKANA_MONOGRAPHS[ch]) {
      out += KATAKANA_MONOGRAPHS[ch];
      continue;
    }
    out += ch;
  }
  return out;
}

function normalizeForeignToken(raw: string): string {
  const converted = /[\p{Script=Katakana}]/u.test(raw) ? katakanaToLatin(raw) : raw;
  return converted
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kw")
    .replace(/ye/g, "ie")
    .replace(/c(?=[aou]|$)/g, "k")
    .replace(/v/g, "b")
    .replace(/l/g, "r")
    .replace(/([a-z])\1+/g, "$1");
}

export function foreignNameTokens(value: string): string[] {
  const nfkc = value.normalize("NFKC");
  if (!hasForeignNameScript(nfkc) || /[\p{Script=Han}]/u.test(nfkc)) return [];
  return nfkc
    .split(/[\s・･,./_-]+/u)
    .map(normalizeForeignToken)
    .filter((t) => t.length >= 3);
}

export function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else {
      i++;
      j++;
    }
  }
  if (i < la || j < lb) edits++;
  return edits <= 1;
}

function editDistanceAtMost(a: string, b: string, maxDist: number): boolean {
  if (Math.abs(a.length - b.length) > maxDist) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return false;
    prev = curr;
  }
  return prev[b.length] <= maxDist;
}

function foreignTokenCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  if (Math.min(a.length, b.length) >= 5 && editDistanceAtMost(a, b, 2)) return true;
  return false;
}

// 仅用于候选召回：匹配外文名片假名↔拉丁文与倒序姓名（如 Alexander MUTISO ↔ アレクサンダー・ムティソ、ガユ・サミュエル ↔ サミュエル・ガユ）。
export function isForeignNameMatch(a: string, b: string): boolean {
  const ta = foreignNameTokens(a);
  const tb = foreignNameTokens(b);
  if (!ta.length || !tb.length) return false;
  const shorter = ta.length <= tb.length ? ta : tb;
  const longer = ta.length <= tb.length ? tb : ta;
  if (shorter.length >= 2) {
    const matched = shorter.filter((t) => longer.some((u) => foreignTokenCompatible(t, u)));
    if (matched.length === shorter.length) return true;
    // Allow matching on a distinctive exact surname (>=5 chars) plus a shared prefix on another token.
    const hasExactLong = shorter.some((t) => t.length >= 5 && longer.includes(t));
    const hasPrefixOther = shorter.some(
      (t) => t.length >= 3 && !longer.includes(t) && longer.some((u) => u.slice(0, 3) === t.slice(0, 3)),
    );
    if (hasExactLong && hasPrefixOther) return true;
    return false;
  }
  return shorter[0].length >= 5 && longer.includes(shorter[0]);
}

const PURE_KANJI_NAME = /^[\p{Script=Han}々ヶ]+$/u;

// 仅用于候选召回：容忍纯汉字姓名单字替换或漏字（如 吉田悠騎 ↔ 吉田悠基、佐藤大 ↔ 佐藤大樹），
// 要求较长侧 >= 4 字且较短侧 >= 3 字，避免常见 3 字同姓不同名（如 佐藤翔 ↔ 佐藤健）误召回。
export function isLightweightTypoRecallMatch(a: string, b: string): boolean {
  const na = normalizeSearchName(a);
  const nb = normalizeSearchName(b);
  if (!na || !nb || na === nb) return false;
  if (!PURE_KANJI_NAME.test(na) || !PURE_KANJI_NAME.test(nb)) return false;
  const ca = [...na], cb = [...nb];
  const minLen = Math.min(ca.length, cb.length);
  const maxLen = Math.max(ca.length, cb.length);
  if (minLen < 3 || maxLen < 4) return false;
  if (minLen === 3 && ca[0] !== cb[0]) return false;
  return editDistanceAtMostOne(na, nb);
}

export function isExactPersonDisplayNameMatch(
  row: { name: string },
  person: { displayNameJa: string; aliases?: string[] },
): boolean {
  const target = normalizeName(row.name);
  if (!target) return false;
  return [person.displayNameJa, ...(person.aliases ?? [])].some(
    (n) => normalizeName(n) === target,
  );
}

export function isStrictPersonNameMatch(
  row: { name: string; kana?: string; roman?: string },
  person: { displayNameJa: string; displayNameKana?: string | null; aliases?: string[] },
): boolean {
  const personNames = [person.displayNameJa, person.displayNameKana, ...(person.aliases ?? [])]
    .filter((n): n is string => !!n);
  const rowNames = [row.name, row.kana, row.roman].filter((v): v is string => !!v);
  return personNames.some((n) => rowNames.some((v) => normalizeName(n) === normalizeName(v)));
}

export function isPersonRecallMatch(
  row: { name: string; kana?: string; roman?: string },
  person: { displayNameJa: string; displayNameKana?: string | null; aliases?: string[] },
): boolean {
  const personNames = [person.displayNameJa, person.displayNameKana, ...(person.aliases ?? [])]
    .filter((n): n is string => !!n);
  const rowNames = [row.name, row.kana, row.roman].filter((v): v is string => !!v);
  for (const n of personNames) {
    const sn = normalizeSearchName(n);
    for (const v of rowNames) {
      if (sn === normalizeSearchName(v)) return true;
      if (isForeignNameMatch(v, n)) return true;
      if (isLightweightTypoRecallMatch(v, n)) return true;
    }
  }
  return false;
}
export function markMillis(raw: string): number | null {
  const s = raw.normalize("NFKC").trim();
  if (!/^\d+(?::[0-5]\d){0,2}(?:\.\d{1,3})?$/.test(s)) return null;
  const parts = s.split(":").map(Number);
  const seconds = parts.reduce((n, p) => n * 60 + p, 0);
  const millis = Math.round(seconds * 1000);
  return millis > 0 && millis <= 2147483647 ? millis : null;
}
export function academicWindow(
  kind: string,
  grade: number | undefined,
  raceDate: string | undefined,
): Window | null {
  const duration = (
    { junior_high_school: 3, high_school: 3, university: 4 } as Record<
      string,
      number
    >
  )[kind];
  if (!duration || !grade || grade > duration || !raceDate) return null;
  const d = new Date(raceDate);
  if (Number.isNaN(d.getTime())) return null;
  const academicYear = d.getUTCFullYear() - (d.getUTCMonth() < 3 ? 1 : 0);
  const startYear = academicYear - grade + 1;
  return inferredWindow(startYear, startYear + duration, {
    rule: "grade_to_academic_window",
    grade,
    raceDate,
    kind,
  });
}
export function inferredWindow(
  startYear: number,
  endYear: number,
  evidence: Record<string, unknown>,
): Window {
  return {
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
    startBasis: "inferred",
    endBasis: "inferred",
    endState: "unknown",
    evidence,
  };
}
// Legacy rows can retain a grade-derived window while their basis is still
// "unknown". Recheck the original evidence before using them as school anchors;
// a date alone, or a chain of adjacent-school estimates, is not enough.
export function reconcileAcademicDateBasis(m: Membership): Membership {
  if (m.evidence?.rule !== "grade_to_academic_window") return m;
  const { grade, raceDate, kind } = m.evidence;
  if (typeof grade !== "number" || typeof raceDate !== "string" ||
      (kind !== undefined && kind !== m.organizationType)) return m;
  const expected = academicWindow(m.organizationType, grade, raceDate);
  if (!expected) return m;
  const next = { ...m };
  for (const side of ["start", "end"] as const) {
    const dateKey = `${side}Date` as const, yearKey = `${side}Year` as const;
    const basisKey = `${side}Basis` as const;
    const expectedDate = expected[dateKey];
    if (m[basisKey] === "unknown" && m[dateKey] === expectedDate && expectedDate &&
        (m[yearKey] === undefined || m[yearKey] === Number(expectedDate.slice(0, 4)))) {
      next[basisKey] = "inferred";
    }
  }
  return next;
}
export function adjacentSchoolWindow(
  kind: string,
  memberships: Membership[],
): Window | null {
  if (kind === "high_school") {
    const anchors = memberships.filter(
      (m) =>
        m.organizationType === "university" &&
        m.startDate &&
        (m.startBasis === "source" ||
          (m.startBasis === "inferred" &&
            m.evidence?.rule === "grade_to_academic_window")),
    );
    const years = [
      ...new Set(anchors.map((m) => Number(m.startDate!.slice(0, 4)))),
    ];
    if (years.length === 1)
      return inferredWindow(years[0] - 3, years[0], {
        rule: "university_start_to_high_school",
        anchorIds: anchors.map((m) => m.id),
      });
  }
  if (kind === "university") {
    const anchors = memberships.filter(
      (m) =>
        m.organizationType === "high_school" &&
        m.endDate &&
        (m.endBasis === "source" ||
          (m.endBasis === "inferred" &&
            m.evidence?.rule === "grade_to_academic_window")),
    );
    const years = [
      ...new Set(anchors.map((m) => Number(m.endDate!.slice(0, 4)))),
    ];
    if (years.length === 1)
      return inferredWindow(years[0], years[0] + 4, {
        rule: "high_school_end_to_university",
        anchorIds: anchors.map((m) => m.id),
      });
  }
  return null;
}
export function fillUnknownDates(existing: Window, incoming: Window): Window {
  const replaceStart = (!!incoming.startDate || incoming.startYear !== undefined) && (
    (!existing.startDate && existing.startYear === undefined) ||
    (existing.startBasis === "inferred" && incoming.startBasis === "source") ||
    (!existing.startDate && !!incoming.startDate && incoming.startBasis === "source" &&
      existing.startYear === Number(incoming.startDate.slice(0, 4))));
  const replaceEnd = (!!incoming.endDate || incoming.endYear !== undefined) && (
    (!existing.endDate && existing.endYear === undefined) ||
    (existing.endBasis === "inferred" && incoming.endBasis === "source") ||
    (!existing.endDate && !!incoming.endDate && incoming.endBasis === "source" &&
      existing.endYear === Number(incoming.endDate.slice(0, 4))));
  return {
    startYear: replaceStart ? incoming.startYear ?? (incoming.startDate ? Number(incoming.startDate.slice(0, 4)) : existing.startYear) : existing.startYear,
    endYear: replaceEnd ? incoming.endYear ?? (incoming.endDate ? Number(incoming.endDate.slice(0, 4)) : existing.endYear) : existing.endYear,
    startDate: replaceStart ? incoming.startDate : existing.startDate,
    endDate: replaceEnd ? incoming.endDate : existing.endDate,
    startBasis: replaceStart ? incoming.startBasis : existing.startBasis,
    endBasis: replaceEnd ? incoming.endBasis : existing.endBasis,
    endState:
      incoming.endState !== "unknown" ? incoming.endState : existing.endState,
    evidence: {
      ...existing.evidence, ...incoming.evidence,
      ...((existing.evidence?.raceObservations || incoming.evidence?.raceObservations) ? {
        raceObservations: [...new Map([
          ...((existing.evidence?.raceObservations as unknown[]) ?? []),
          ...((incoming.evidence?.raceObservations as unknown[]) ?? []),
        ].map(observation => [fingerprint(observation), observation])).values()],
      } : {}),
    },
  };
}
export function definiteOverlap(a: Window, b: Window) {
  const knownEnd = (w: Window) =>
    (w.endBasis === "source" && !!w.endDate) || w.endState === "ongoing";
  return (
    a.startBasis === "source" &&
    b.startBasis === "source" &&
    knownEnd(a) &&
    knownEnd(b) &&
    !!(
      a.startDate &&
      b.startDate &&
      a.startDate <= (b.endDate ?? "9999-12-31") &&
      b.startDate <= (a.endDate ?? "9999-12-31")
    )
  );
}
export function membershipConflict(a: Membership, b: Membership): boolean {
  const exclusive =
    a.exclusivityGroup && a.exclusivityGroup === b.exclusivityGroup;
  const sameSchoolStage =
    a.type === "enrolled" &&
    b.type === "enrolled" &&
    a.organizationType === b.organizationType &&
    ["high_school", "university", "junior_high_school"].includes(
      a.organizationType,
    );
  return (
    a.personId === b.personId &&
    a.organizationId !== b.organizationId &&
    !!(exclusive || sameSchoolStage) &&
    definiteOverlap(a, b)
  );
}
export function basis(value: unknown): Basis {
  return value === "source" || value === "inferred" ? value : "unknown";
}
export type MembershipEndState = "unknown" | "ongoing" | "ended";
export function normalizeEndState(value: unknown): MembershipEndState {
  return value === "ongoing" || value === "ended" ? value : "unknown";
}
export type MembershipDedupLike = {
  id: string;
  personId: string;
  organizationId: string;
  type: string;
  role?: string | null;
  faculty?: string | null;
  department?: string | null;
  cohort?: string | null;
  exclusivityGroup?: string | null;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  startYear?: number | null;
  endYear?: number | null;
  startBasis?: string | null;
  endBasis?: string | null;
  startDateBasis?: string | null;
  endDateBasis?: string | null;
  endState?: string | null;
  notes?: string | null;
  evidence?: Record<string, unknown> | null;
  dateEvidence?: Record<string, unknown> | null;
};
export function normMembershipDate(value: string | Date | null | undefined): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 10) : null;
  }
  return null;
}
export function membershipBasisRank(value: unknown): number {
  const b = basis(value);
  return b === "source" ? 2 : b === "inferred" ? 1 : 0;
}
export function pickStrongerBasis(a: unknown, b: unknown): Basis {
  return membershipBasisRank(b) > membershipBasisRank(a) ? basis(b) : basis(a);
}
export function pickStrongerEndState(a: unknown, b: unknown): MembershipEndState {
  const sa = normalizeEndState(a);
  const sb = normalizeEndState(b);
  if (sa !== "unknown") return sa;
  return sb;
}
export function isMembershipDatelessShell(m: MembershipDedupLike): boolean {
  return (
    normMembershipDate(m.startDate) === null &&
    normMembershipDate(m.endDate) === null &&
    m.startYear == null &&
    m.endYear == null &&
    normalizeEndState(m.endState) === "unknown"
  );
}
export function membershipStructuralKey(m: MembershipDedupLike): string {
  return fingerprint([
    m.personId,
    m.organizationId,
    m.type,
    m.role ?? "athlete",
    m.faculty ?? null,
    m.department ?? null,
    m.cohort ?? null,
    m.exclusivityGroup ?? null,
  ]);
}
export function membershipDateWindowKey(m: MembershipDedupLike): string {
  return fingerprint([
    normMembershipDate(m.startDate),
    normMembershipDate(m.endDate),
    m.startYear ?? null,
    m.endYear ?? null,
  ]);
}
function hasConflictingEndState(a: MembershipDedupLike, b: MembershipDedupLike): boolean {
  const sa = normalizeEndState(a.endState);
  const sb = normalizeEndState(b.endState);
  return sa !== "unknown" && sb !== "unknown" && sa !== sb;
}
function hasConflictingNotes(a: MembershipDedupLike, b: MembershipDedupLike): boolean {
  const na = typeof a.notes === "string" ? a.notes.trim() : "";
  const nb = typeof b.notes === "string" ? b.notes.trim() : "";
  return Boolean(na && nb && na !== nb);
}
export function canFoldMembershipDuplicate(
  retained: MembershipDedupLike,
  duplicate: MembershipDedupLike,
): boolean {
  if (retained.id === duplicate.id) return false;
  if (membershipStructuralKey(retained) !== membershipStructuralKey(duplicate)) return false;
  if (hasConflictingEndState(retained, duplicate)) return false;
  if (hasConflictingNotes(retained, duplicate)) return false;
  if (membershipDateWindowKey(retained) === membershipDateWindowKey(duplicate)) return true;
  // A single dated membership may safely subsume a completely dateless legacy shell.
  return !isMembershipDatelessShell(retained) && isMembershipDatelessShell(duplicate);
}
function membershipQualityCompare(a: MembershipDedupLike, b: MembershipDedupLike): number {
  const aDated = Number(!isMembershipDatelessShell(a));
  const bDated = Number(!isMembershipDatelessShell(b));
  if (bDated !== aDated) return bDated - aDated;
  const aState = Number(normalizeEndState(a.endState) !== "unknown");
  const bState = Number(normalizeEndState(b.endState) !== "unknown");
  if (bState !== aState) return bState - aState;
  const aBasisScore =
    membershipBasisRank(a.startBasis ?? a.startDateBasis) +
    membershipBasisRank(a.endBasis ?? a.endDateBasis);
  const bBasisScore =
    membershipBasisRank(b.startBasis ?? b.startDateBasis) +
    membershipBasisRank(b.endBasis ?? b.endDateBasis);
  if (bBasisScore !== aBasisScore) return bBasisScore - aBasisScore;
  const aNotes = Number(typeof a.notes === "string" && a.notes.trim().length > 0);
  const bNotes = Number(typeof b.notes === "string" && b.notes.trim().length > 0);
  if (bNotes !== aNotes) return bNotes - aNotes;
  const aEv = Number(Boolean(a.evidence ?? a.dateEvidence));
  const bEv = Number(Boolean(b.evidence ?? b.dateEvidence));
  if (bEv !== aEv) return bEv - aEv;
  return a.id.localeCompare(b.id);
}
export function planMembershipDeduplication<T extends MembershipDedupLike>(
  records: T[],
): Array<{ keep: T; duplicates: T[] }> {
  const structuralBuckets = new Map<string, T[]>();
  for (const m of records) {
    const key = membershipStructuralKey(m);
    structuralBuckets.set(key, [...(structuralBuckets.get(key) ?? []), m]);
  }
  const planned = new Map<string, { keep: T; duplicates: T[] }>();
  const recordFold = (keep: T, dup: T) => {
    const entry = planned.get(keep.id) ?? { keep, duplicates: [] };
    entry.duplicates.push(dup);
    planned.set(keep.id, entry);
  };
  for (const bucket of structuralBuckets.values()) {
    if (bucket.length < 2) continue;
    // Pass 1: fold identical date windows that differ only in basis/endState/source metadata.
    const windowBuckets = new Map<string, T[]>();
    for (const m of bucket) {
      const wKey = membershipDateWindowKey(m);
      windowBuckets.set(wKey, [...(windowBuckets.get(wKey) ?? []), m]);
    }
    const survivors: T[] = [];
    for (const group of windowBuckets.values()) {
      if (group.length === 1) {
        survivors.push(group[0]);
        continue;
      }
      const hasConflict = group.some((x, i) =>
        group.slice(i + 1).some((y) => hasConflictingEndState(x, y) || hasConflictingNotes(x, y)),
      );
      if (hasConflict) {
        survivors.push(...group);
        continue;
      }
      const [keep, ...dups] = [...group].sort(membershipQualityCompare);
      for (const dup of dups) recordFold(keep, dup);
      survivors.push(keep);
    }
    // Pass 2: if exactly one distinct dated window exists in this structural bucket,
    // fold any completely dateless shell rows into it. Never guess when >=2 dated windows exist.
    const dated = survivors.filter((m) => !isMembershipDatelessShell(m));
    const shells = survivors.filter((m) => isMembershipDatelessShell(m));
    if (dated.length === 1 && shells.length > 0) {
      const keep = dated[0];
      for (const shell of shells) {
        if (canFoldMembershipDuplicate(keep, shell)) {
          recordFold(keep, shell);
        }
      }
    }
  }
  return [...planned.values()];
}
export function shouldUpdatePB(
  incoming: number | null,
  reliability: number,
  existing?: { markMillis: number | null; reliability: number },
) {
  // 来源达到可信门槛后，同项目 PB 只比较成绩；旧来源评级更高不能阻挡更快成绩。
  return (
    incoming !== null &&
    reliability >= 3 &&
    (!existing ||
      (existing.markMillis !== null && incoming < existing.markMillis))
  );
}

export function isDnsRow(row: { notes?: string; mark?: string }): boolean {
  return /\bDNS\b|欠/u.test(`${row.mark ?? ""} ${row.notes ?? ""}`);
}
