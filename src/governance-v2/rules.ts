// 修改被 Graph 使用的基础规则时，主动提醒用户核对观测页对应节点的三语规则说明。
// 阶段性调整可暂缓同步，待发布版本确定后再检查实际 diff。
import { createHash } from "node:crypto";
import { canonicalAssociation } from "./registration.js";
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
  "髙﨑邊邉齋斎廣澤櫻濱濵嶋嶌眞國學實壽榮關龍條澁塚𠮷德惠萬圓會彌藏鐵藝體黑增寬橫步瀨瀧鷗";
export const KANJI_VARIANT_TO =
  "高崎辺辺斉斉広沢桜浜浜島島真国学実寿栄関竜条渋塚吉徳恵万円会弥蔵鉄芸体黒増寛横歩瀬滝鴎";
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
    : normalized.replace(/[・･]/gu, " ").replace(/\s+/gu, " ").trim();
}
const PREFECTURE_PREFIX_RE =
  /^(北海道|青森|岩手|宮城|秋田|山形|福島|茨城|栃木|群馬|埼玉|千葉|東京|神奈川|新潟|富山|石川|福井|山梨|長野|岐阜|静岡|愛知|三重|滋賀|京都|大阪|兵庫|奈良|和歌山|鳥取|島根|岡山|広島|山口|徳島|香川|愛媛|高知|福岡|佐賀|長崎|熊本|大分|宮崎|鹿児島|沖縄)[・\s]+/u;

export const normalizeOrganizationName = (s: string) =>
  normalizeSearchName(s)
    .replace(/高等学校$/u, "高")
    .replace(/高校$/u, "高")
    .replace(/中学校$/u, "中")
    .replace(/中学$/u, "中")
    .replace(/大学$/u, "大")
    .replace(/付属/gu, "附属");

/**
 * Strip prefecture prefixes (e.g. 埼玉・東農大三高 -> 東農大三高) and 私立 prefix
 * for recall only. Never strips 市立/県立/府立/都立 so distinct public schools
 * like 市立浦和 and 県立浦和 are never conflated.
 */
export function stripOrganizationPrefixForRecall(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(PREFECTURE_PREFIX_RE, "")
    .replace(/^私立/u, "")
    .trim();
}

const UNIVERSITY_REGIONAL_BRANCH_RE =
  /(?:大学|大)(九州|札幌|北海道オホーツク|北海道|オホーツク|関西|関東|東北|北信越|中四国|中国四国|工学部|獣医学部|医学部|二部)(?:キャンパス|校舎|陸上競技部|陸上部|駅伝部)?$/u;

export function universityBranchQualifier(
  rawName: string,
  organizationType?: string,
): string | undefined {
  if (
    organizationType &&
    organizationType !== "university" &&
    organizationType !== "unknown"
  ) {
    return undefined;
  }
  const norm = normalizeSearchName(rawName);
  if (
    !norm ||
    /(高校|高等学校|高$|高専|付属|附属|中等|中学校|中学|グループ|病院|医療)/u.test(
      norm,
    )
  ) {
    return undefined;
  }
  const match = norm.match(UNIVERSITY_REGIONAL_BRANCH_RE);
  if (!match) return undefined;
  return match[1] === "オホーツク" ? "北海道オホーツク" : match[1];
}

/**
 * Cross-regional-federation university branches and independent faculty teams
 * (e.g. 東海大学九州 vs 東海大学, 日本大学工学部 vs 日本大学, 近畿大学工学部 vs 近畿大学,
 * 東京農業大学北海道オホーツク vs 東京農業大学, 放送大学関西 vs 放送大学)
 * are distinct registered athletic teams and must never match or alias into
 * the main campus or a different branch.
 */
export function isDistinctUniversityBranchConflict(
  inputName: string,
  candidateName: string,
  organizationType?: string,
): boolean {
  if (
    organizationType &&
    organizationType !== "university" &&
    organizationType !== "unknown"
  ) {
    return false;
  }
  const left = universityBranchQualifier(inputName, organizationType);
  const right = universityBranchQualifier(candidateName, organizationType);
  if (!left && !right) return false;
  return left !== right;
}

const JHS_MUNI_LIT_RE = /^(.+?)(?:市立|町立|村立|区立|組合立)(.+)$/u;
const JHS_MUNI_NOLIT_RE = /^(.{2,}?)市(.+?)(?:中学校|中学|中)$/u;
const JHS_QUALIFIED_NON_MUNI_RE =
  /(?:県立|府立|都立|道立|国立|附属|付属|学院|学園|大学|中等教育|中等|開誠館|日体|秀英|東明館|星稜|長聖|育英)/u;

export function canonicalPrefectureLabel(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.normalize("NFKC").trim();
  if (!trimmed) return undefined;
  const direct = canonicalAssociation(trimmed);
  if (direct && direct !== "学連") return direct;
  const prefixed = trimmed.match(PREFECTURE_PREFIX_RE)?.[1];
  if (prefixed) {
    const norm = canonicalAssociation(prefixed);
    if (norm && norm !== "学連") return norm;
  }
  return undefined;
}

export function prefectureFromOrganizationName(
  rawName: string,
): string | undefined {
  const match = rawName.normalize("NFKC").trim().match(PREFECTURE_PREFIX_RE);
  return match ? canonicalPrefectureLabel(match[1]) : undefined;
}

export function hasPrefectureConflict(
  inputPrefectures: readonly string[],
  candidatePrefecture: string | null | undefined,
): boolean {
  const cand = canonicalPrefectureLabel(candidatePrefecture);
  if (!cand) return false;
  const normalizedInputs = inputPrefectures
    .map((p) => canonicalPrefectureLabel(p))
    .filter((p): p is string => !!p);
  if (!normalizedInputs.length) return false;
  return !normalizedInputs.includes(cand);
}

/**
 * Extract the municipality stem from a Japanese junior high school name such as
 * 出雲市立河南中学校 -> 出雲, 吉田町立吉田中学校 -> 吉田, 福井市足羽第一中学校 -> 福井.
 * Returns undefined for unqualified bare names (河南中, 高田中学校, 市立守山).
 */
export function juniorHighSchoolMunicipalityPrefix(
  rawName: string,
): string | undefined {
  const trimmed = rawName.normalize("NFKC").trim();
  if (!trimmed) return undefined;
  const lit = trimmed.match(JHS_MUNI_LIT_RE);
  if (lit) {
    const prefix = lit[1].trim();
    return prefix || undefined;
  }
  const nolit = trimmed.match(JHS_MUNI_NOLIT_RE);
  if (nolit && !nolit[2].startsWith("立")) {
    const head = nolit[1].trim();
    if (/[一二三四五六七八九十廿]日$/u.test(head)) return `${head}市`;
    return head;
  }
  return undefined;
}

export function isBareJuniorHighSchoolName(rawName: string): boolean {
  const trimmed = rawName.normalize("NFKC").trim();
  if (!trimmed) return false;
  if (juniorHighSchoolMunicipalityPrefix(trimmed)) return false;
  if (JHS_QUALIFIED_NON_MUNI_RE.test(trimmed)) return false;
  return true;
}

/**
 * Junior high schools with different explicit municipality prefixes
 * (e.g. 吉田町立吉田中学校 vs 嬉野市立吉田中学校, 川崎市立川中島中学校 vs 長野市立川中島中学校)
 * are always distinct schools and must never match or alias into each other.
 */
export function isDistinctJuniorHighSchoolConflict(
  inputName: string,
  candidateName: string,
  organizationType?: string,
): boolean {
  if (
    organizationType &&
    organizationType !== "junior_high_school" &&
    organizationType !== "unknown"
  ) {
    return false;
  }
  const left = juniorHighSchoolMunicipalityPrefix(inputName);
  const right = juniorHighSchoolMunicipalityPrefix(candidateName);
  if (!left || !right) return false;
  return normalizeSearchName(left) !== normalizeSearchName(right);
}

/**
 * Returns true if `alias` is an unsafe unqualified/bare or conflicting-municipality
 * alias for a junior high school `canonicalName` (e.g. 河南中 on 出雲市立河南中学校,
 * 吉田中 on 吉田町立吉田中学校, 市立守山 on 守山市立守山中学校).
 * Safe municipality-qualified aliases like 十日町吉田中 on 十日町市立吉田中学校 or
 * 盛岡河南中学校 on 盛岡市立河南中学校 remain allowed.
 */
export function isUnsafeJuniorHighSchoolAlias(
  canonicalName: string,
  alias: string,
  organizationType?: string,
): boolean {
  if (organizationType && organizationType !== "junior_high_school") {
    return false;
  }
  const trimmedAlias = alias.normalize("NFKC").trim();
  const trimmedCanon = canonicalName.normalize("NFKC").trim();
  if (!trimmedAlias || !trimmedCanon) return false;
  if (normalizeOrganizationName(trimmedCanon) === normalizeOrganizationName(trimmedAlias)) {
    return false;
  }
  if (isDistinctJuniorHighSchoolConflict(trimmedAlias, trimmedCanon, "junior_high_school")) {
    return true;
  }
  if (juniorHighSchoolMunicipalityPrefix(trimmedAlias)) {
    return false;
  }
  if (JHS_QUALIFIED_NON_MUNI_RE.test(trimmedAlias)) {
    return false;
  }
  const canonMuni = juniorHighSchoolMunicipalityPrefix(trimmedCanon);
  const aliasCore = normalizeOrganizationName(trimmedAlias).replace(/中$/u, "");
  if (canonMuni) {
    const normMuni = normalizeSearchName(canonMuni);
    if (normMuni.length >= 2 && aliasCore.startsWith(normMuni) && aliasCore.length > normMuni.length) {
      return false;
    }
    return true;
  }
  const canonCore = normalizeOrganizationName(trimmedCanon).replace(/中$/u, "");
  if (
    aliasCore.length > 0 &&
    canonCore.length > aliasCore.length &&
    canonCore.endsWith(aliasCore) &&
    canonCore.length - aliasCore.length >= 2
  ) {
    return true;
  }
  return false;
}

export function safeOrganizationAliases(org: {
  nameJa: string;
  type: string;
  aliases?: string[];
}): string[] {
  const aliases = org.aliases ?? [];
  if (org.type !== "junior_high_school") return aliases;
  return aliases.filter((a) => !isUnsafeJuniorHighSchoolAlias(org.nameJa, a, org.type));
}

export function inferOrganizationTypeFromName(
  raw: string,
): "high_school" | "junior_high_school" | "university" | undefined {
  const norm = normalizeSearchName(raw);
  if (!norm) return undefined;
  if (/(高等学校|高校|高専|高)$/u.test(norm)) return "high_school";
  if (/(中学校|中学)$/u.test(norm) && !/(大学|高校)/u.test(norm)) return "junior_high_school";
  if (
    (/(大学院|大学)$/u.test(norm) || Boolean(universityBranchQualifier(raw))) &&
    !/(高校|高等学校|高$|高専|付属|附属|中等|グループ|病院|医療)/u.test(norm)
  ) {
    return "university";
  }
  return undefined;
}

export function isOrganizationNameCompatibleWithType(
  rawName: string,
  organizationType: string | undefined,
): boolean {
  if (!organizationType || organizationType === "unknown") return true;
  const inferred = inferOrganizationTypeFromName(rawName);
  if (inferred) {
    if (inferred === "high_school") return organizationType === "high_school";
    if (inferred === "junior_high_school") return organizationType === "junior_high_school";
    if (inferred === "university") {
      return organizationType === "university" || organizationType === "student_union_select";
    }
  }
  // Prevent short university abbreviations like 駒大 / 創大 from being attached as aliases to high schools.
  const norm = normalizeSearchName(rawName);
  if (
    organizationType === "high_school" &&
    /大$/u.test(norm) &&
    !/(日大|農大|附大|高)$/u.test(norm) &&
    [...norm].length <= 4
  ) {
    return false;
  }
  return true;
}

export function expectedOrganizationTypesForCompetition(
  competitionSlug?: string,
  competitionNameJa?: string,
  raceSlug?: string,
): Array<"university" | "student_union_select" | "high_school" | "corporate_team"> | undefined {
  const slug = `${competitionSlug ?? ""} ${raceSlug ?? ""}`.toLowerCase();
  const name = competitionNameJa ?? "";
  if (
    /(hakone|izumo|all-japan-university|student-half|japan-intercollegiate|kanto-intercollegiate)/.test(slug) ||
    /(箱根|出雲全日本大学|全日本大学駅伝|日本学生ハーフ|学生陸上競技対校)/.test(name)
  ) {
    return ["university", "student_union_select"];
  }
  if (/(march-taiko|japanese-student-individual)/.test(slug) || /(MARCH対抗戦|日本学生陸上競技個人)/.test(name)) {
    return ["university", "student_union_select", "corporate_team"];
  }
  if (/(national-high-school-ekiden|national-high-school-inter-high)/.test(slug) || /全国高等学校/.test(name)) {
    return ["high_school"];
  }
  if (/(new-year-ekiden|east-japan-corporate-ekiden|jita-championships)/.test(slug) || /(全日本実業団|東日本実業団)/.test(name)) {
    return ["corporate_team"];
  }
  return undefined;
}

/**
 * Recall-only matcher for Japanese school abbreviations such as
 * 明大 -> 明治大学, 創大 -> 創価大学, 駒大高 -> 駒澤大学高校,
 * 白鷗大足利 -> 白鴎大学足利高校, 埼玉・東農大三高 -> 東京農業大学第三高,
 * 私立愛知 -> 愛知高校, 市立橘高 -> 川崎橘高校.
 * Never loosens deterministic auto-matching, and blocks 市立 vs 県立 cross-matching.
 */
export function isOrganizationAbbreviationRecallMatch(
  inputName: string,
  candidateName: string,
  organizationType?: string,
): boolean {
  if (!["university", "high_school"].includes(organizationType ?? "")) return false;
  if (
    organizationType === "university" &&
    isDistinctUniversityBranchConflict(inputName, candidateName, organizationType)
  ) {
    return false;
  }
  const rawInput = inputName.normalize("NFKC").trim();
  const rawCand = candidateName.normalize("NFKC").trim();
  const inputAdmin = rawInput.match(/^(市立|県立|府立|都立)/u)?.[1];
  const candAdmin = rawCand.match(/^(市立|県立|府立|都立)/u)?.[1];
  if (inputAdmin && candAdmin && inputAdmin !== candAdmin) return false;

  const strippedInput = stripOrganizationPrefixForRecall(rawInput);
  const strippedCand = stripOrganizationPrefixForRecall(rawCand);
  const needle = normalizeOrganizationName(strippedInput);
  const haystack = normalizeOrganizationName(strippedCand);
  if (needle.length < 2) return false;
  if (needle === haystack && normalizeOrganizationName(rawInput) !== normalizeOrganizationName(rawCand)) {
    return true;
  }
  // Handle 私立愛知 -> 愛知高 (suffixless core) or 市立橘高 -> 川崎橘高 (city-prefix vs 市立).
  const coreNeedle = needle.replace(/^市立/u, "").replace(/高$/u, "");
  const coreHaystack = haystack.replace(/^市立/u, "").replace(/高$/u, "");
  if (
    organizationType === "high_school" &&
    coreNeedle.length >= 1 &&
    coreHaystack.length >= 2 &&
    ((needle.startsWith("市立") && haystack.endsWith(`${coreNeedle}高`)) ||
      (haystack.startsWith("市立") && needle.endsWith(`${coreHaystack}高`)) ||
      (rawInput.startsWith("私立") && coreNeedle.length >= 2 && coreNeedle === coreHaystack) ||
      (rawCand.startsWith("私立") && coreHaystack.length >= 2 && coreNeedle === coreHaystack))
  ) {
    return true;
  }
  if (haystack.length <= needle.length) return false;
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
  const stripped = stripOrganizationPrefixForRecall(inputName);
  const needle = normalizeOrganizationName(stripped).replace(/^市立/u, "");
  const chars = [...needle];
  if (chars.length < 2) return undefined;
  const escaped = chars.map((ch) => ch.replace(/[\\%_]/g, "\\$&"));
  const prefix = stripped.startsWith("市立") ? "%" : "";
  return `${prefix}${escaped.join("%")}%`;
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

function isForeignTokensMatch(ta: readonly string[], tb: readonly string[]): boolean {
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

// 仅用于候选召回：匹配外文名片假名↔拉丁文与倒序姓名（如 Alexander MUTISO ↔ アレクサンダー・ムティソ、ガユ・サミュエル ↔ サミュエル・ガユ）。
export function isForeignNameMatch(a: string, b: string): boolean {
  return isForeignTokensMatch(foreignNameTokens(a), foreignNameTokens(b));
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

function normalizeKanaForSubsequence(raw: string): string {
  const nfkc = raw.normalize("NFKC").trim();
  let out = "";
  for (const ch of nfkc) {
    if (/[\s　・･\-‐]/u.test(ch)) continue;
    const code = ch.charCodeAt(0);
    out += code >= 0x3041 && code <= 0x3096 ? String.fromCharCode(code + 0x60) : ch;
  }
  return out;
}

function isStrictSubsequence(shortStr: string, longStr: string): boolean {
  if (!shortStr || shortStr.length >= longStr.length) return false;
  let i = 0;
  for (let j = 0; j < longStr.length && i < shortStr.length; j++) {
    if (shortStr[i] === longStr[j]) i++;
  }
  return i === shortStr.length;
}

/**
 * Strong recall rule for upstream gaiji drop: same normalized kana (>= 3 chars)
 * and input kanji is a strict subsequence of the DB person's kanji missing 1–2 chars.
 */
export function isKanaKanjiSubsequenceMatch(
  row: { name: string; kana?: string | null },
  person: { displayNameJa: string; displayNameKana?: string | null; aliases?: string[] },
): boolean {
  if (!row.kana || !person.displayNameKana) return false;
  const rk = normalizeKanaForSubsequence(row.kana);
  const pk = normalizeKanaForSubsequence(person.displayNameKana);
  if (rk.length < 3 || rk !== pk) return false;
  const rj = normalizeSearchName(row.name);
  const pj = normalizeSearchName(person.displayNameJa);
  const diff = pj.length - rj.length;
  return diff >= 1 && diff <= 2 && isStrictSubsequence(rj, pj);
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
  if (isKanaKanjiSubsequenceMatch(row, person)) return true;
  return false;
}

/**
 * Pre-indexed batch matcher semantically equivalent to `rows.some(r => isPersonRecallMatch(r, person))`.
 * Avoids O(people × rows) repeated string normalization, foreign-name tokenization, and edit-distance scans.
 */
export function createPersonRecallMatcher(
  rows: ReadonlyArray<{ name: string; kana?: string; roman?: string }>,
): (person: { displayNameJa: string; displayNameKana?: string | null; aliases?: string[] }) => boolean {
  const exactNormNames = new Set<string>();
  const kanjiByAffix = new Map<string, Set<string>>();
  const rowsByKana = new Map<string, string[]>();
  const foreignTokenLists: string[][] = [];
  const foreignTokenSeen = new Set<string>();

  const addAffix = (affix: string, normKanji: string) => {
    let set = kanjiByAffix.get(affix);
    if (!set) {
      set = new Set();
      kanjiByAffix.set(affix, set);
    }
    set.add(normKanji);
  };

  for (const row of rows) {
    const rowNames = [row.name, row.kana, row.roman].filter((v): v is string => !!v);
    for (const v of rowNames) {
      const sv = normalizeSearchName(v);
      if (sv) {
        exactNormNames.add(sv);
        if (PURE_KANJI_NAME.test(sv)) {
          const chars = [...sv];
          if (chars.length >= 3) {
            addAffix(`p:${chars.slice(0, 2).join("")}`, sv);
            addAffix(`s:${chars.slice(-2).join("")}`, sv);
          }
        }
      }
      const ft = foreignNameTokens(v);
      if (ft.length) {
        const key = ft.join("\u0000");
        if (!foreignTokenSeen.has(key)) {
          foreignTokenSeen.add(key);
          foreignTokenLists.push(ft);
        }
      }
    }
    if (row.kana) {
      const rk = normalizeKanaForSubsequence(row.kana);
      if (rk.length >= 3) {
        const rj = normalizeSearchName(row.name);
        const list = rowsByKana.get(rk);
        if (list) list.push(rj);
        else rowsByKana.set(rk, [rj]);
      }
    }
  }

  return (person) => {
    const personNames = new Set(
      [person.displayNameJa, person.displayNameKana, ...(person.aliases ?? [])]
        .filter((n): n is string => !!n),
    );
    const personForeignTokens: string[][] = [];
    for (const n of personNames) {
      const sn = normalizeSearchName(n);
      if (sn && exactNormNames.has(sn)) return true;
      if (sn && PURE_KANJI_NAME.test(sn)) {
        const chars = [...sn];
        if (chars.length >= 3) {
          const pCandidates = kanjiByAffix.get(`p:${chars.slice(0, 2).join("")}`);
          if (pCandidates) {
            for (const cand of pCandidates) {
              if (cand === sn) continue;
              const minLen = Math.min(chars.length, [...cand].length);
              const maxLen = Math.max(chars.length, [...cand].length);
              if (maxLen >= 4 && (minLen > 3 || chars[0] === [...cand][0]) && editDistanceAtMostOne(cand, sn)) {
                return true;
              }
            }
          }
          const sCandidates = kanjiByAffix.get(`s:${chars.slice(-2).join("")}`);
          if (sCandidates) {
            for (const cand of sCandidates) {
              if (cand === sn || pCandidates?.has(cand)) continue;
              const minLen = Math.min(chars.length, [...cand].length);
              const maxLen = Math.max(chars.length, [...cand].length);
              if (maxLen >= 4 && (minLen > 3 || chars[0] === [...cand][0]) && editDistanceAtMostOne(cand, sn)) {
                return true;
              }
            }
          }
        }
      }
      if (foreignTokenLists.length) {
        const ft = foreignNameTokens(n);
        if (ft.length) personForeignTokens.push(ft);
      }
    }
    if (personForeignTokens.length) {
      for (const pt of personForeignTokens) {
        for (const rt of foreignTokenLists) {
          if (isForeignTokensMatch(rt, pt)) return true;
        }
      }
    }
    if (person.displayNameKana && rowsByKana.size) {
      const pk = normalizeKanaForSubsequence(person.displayNameKana);
      const rjList = rowsByKana.get(pk);
      if (rjList) {
        const pj = normalizeSearchName(person.displayNameJa);
        for (const rj of rjList) {
          const diff = pj.length - rj.length;
          if (diff >= 1 && diff <= 2 && isStrictSubsequence(rj, pj)) return true;
        }
      }
    }
    return false;
  };
}

/**
 * Pre-indexed candidate finder semantically equivalent to `people.filter(p => isPersonRecallMatch(row, p))`.
 * Preserves the exact order of `people` while avoiding repeated string normalization and foreign tokenization.
 */
export function createPeopleRecallFinder<
  P extends { displayNameJa: string; displayNameKana?: string | null; aliases?: string[] },
>(people: readonly P[]): (row: { name: string; kana?: string; roman?: string }) => P[] {
  const byExact = new Map<string, number[]>();
  const byKanjiAffix = new Map<string, Array<{ idx: number; norm: string; len: number; first: string }>>();
  const byKana = new Map<string, Array<{ idx: number; normJa: string }>>();
  const foreignEntries: Array<{ idx: number; tokenLists: string[][] }> = [];

  const pushMap = <K, V>(map: Map<K, V[]>, key: K, val: V) => {
    const list = map.get(key);
    if (list) list.push(val);
    else map.set(key, [val]);
  };

  for (let idx = 0; idx < people.length; idx++) {
    const person = people[idx];
    const personNames = new Set(
      [person.displayNameJa, person.displayNameKana, ...(person.aliases ?? [])]
        .filter((n): n is string => !!n),
    );
    const seenExact = new Set<string>();
    const seenAffix = new Set<string>();
    const pTokenLists: string[][] = [];
    const seenTokens = new Set<string>();

    for (const n of personNames) {
      const sn = normalizeSearchName(n);
      if (sn && !seenExact.has(sn)) {
        seenExact.add(sn);
        pushMap(byExact, sn, idx);
        if (PURE_KANJI_NAME.test(sn)) {
          const chars = [...sn];
          if (chars.length >= 3) {
            const entry = { idx, norm: sn, len: chars.length, first: chars[0] };
            const pKey = `p:${chars.slice(0, 2).join("")}`;
            const sKey = `s:${chars.slice(-2).join("")}`;
            if (!seenAffix.has(`${pKey}:${sn}`)) {
              seenAffix.add(`${pKey}:${sn}`);
              pushMap(byKanjiAffix, pKey, entry);
            }
            if (!seenAffix.has(`${sKey}:${sn}`)) {
              seenAffix.add(`${sKey}:${sn}`);
              pushMap(byKanjiAffix, sKey, entry);
            }
          }
        }
      }
      const ft = foreignNameTokens(n);
      if (ft.length) {
        const key = ft.join("\u0000");
        if (!seenTokens.has(key)) {
          seenTokens.add(key);
          pTokenLists.push(ft);
        }
      }
    }
    if (pTokenLists.length) {
      foreignEntries.push({ idx, tokenLists: pTokenLists });
    }
    if (person.displayNameKana) {
      const pk = normalizeKanaForSubsequence(person.displayNameKana);
      if (pk.length >= 3) {
        pushMap(byKana, pk, { idx, normJa: normalizeSearchName(person.displayNameJa) });
      }
    }
  }

  return (row) => {
    const matched = new Set<number>();
    const rowNames = [row.name, row.kana, row.roman].filter((v): v is string => !!v);
    const rTokenLists: string[][] = [];
    for (const v of rowNames) {
      const sv = normalizeSearchName(v);
      if (sv) {
        const exactHits = byExact.get(sv);
        if (exactHits) for (const idx of exactHits) matched.add(idx);
        if (PURE_KANJI_NAME.test(sv)) {
          const chars = [...sv];
          if (chars.length >= 3) {
            const rLen = chars.length;
            const rFirst = chars[0];
            for (const affix of [`p:${chars.slice(0, 2).join("")}`, `s:${chars.slice(-2).join("")}`]) {
              const cands = byKanjiAffix.get(affix);
              if (!cands) continue;
              for (const c of cands) {
                if (matched.has(c.idx) || c.norm === sv) continue;
                const minLen = Math.min(rLen, c.len);
                const maxLen = Math.max(rLen, c.len);
                if (maxLen >= 4 && (minLen > 3 || rFirst === c.first) && editDistanceAtMostOne(sv, c.norm)) {
                  matched.add(c.idx);
                }
              }
            }
          }
        }
      }
      const ft = foreignNameTokens(v);
      if (ft.length) rTokenLists.push(ft);
    }
    if (rTokenLists.length) {
      for (const entry of foreignEntries) {
        if (matched.has(entry.idx)) continue;
        outer: for (const rt of rTokenLists) {
          for (const pt of entry.tokenLists) {
            if (isForeignTokensMatch(rt, pt)) {
              matched.add(entry.idx);
              break outer;
            }
          }
        }
      }
    }
    if (row.kana && byKana.size) {
      const rk = normalizeKanaForSubsequence(row.kana);
      const cands = byKana.get(rk);
      if (cands) {
        const rj = normalizeSearchName(row.name);
        for (const c of cands) {
          if (matched.has(c.idx)) continue;
          const diff = c.normJa.length - rj.length;
          if (diff >= 1 && diff <= 2 && isStrictSubsequence(rj, c.normJa)) {
            matched.add(c.idx);
          }
        }
      }
    }
    if (!matched.size) return [];
    const sorted = [...matched].sort((a, b) => a - b);
    return sorted.map((idx) => people[idx]);
  };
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
const SCHOOL_DURATION: Record<string, number> = {
  junior_high_school: 3,
  high_school: 3,
  university: 4,
};

function anchorYear(m: Membership, side: "start" | "end"): number | null {
  const duration = SCHOOL_DURATION[m.organizationType];
  if (!duration) return null;
  const startYear =
    m.startYear ?? (m.startDate ? Number(m.startDate.slice(0, 4)) : undefined);
  const endYear =
    m.endYear ?? (m.endDate ? Number(m.endDate.slice(0, 4)) : undefined);
  const year = side === "start" ? startYear : endYear;
  if (year === undefined || !Number.isInteger(year)) return null;

  // Reject inconsistent grade_to_academic_window evidence outright.
  if (m.evidence?.rule === "grade_to_academic_window") {
    const { grade, raceDate, kind } = m.evidence;
    if (
      typeof grade !== "number" ||
      typeof raceDate !== "string" ||
      (kind !== undefined && kind !== m.organizationType)
    )
      return null;
    const expected = academicWindow(m.organizationType, grade, raceDate);
    if (!expected) return null;
    const expStart = Number(expected.startDate!.slice(0, 4));
    const expEnd = Number(expected.endDate!.slice(0, 4));
    if (
      (startYear !== undefined && startYear !== expStart) ||
      (endYear !== undefined && endYear !== expEnd)
    )
      return null;
    return year;
  }

  const basis = side === "start" ? m.startBasis : m.endBasis;
  if (basis === "source") return year;

  // School rows with a complete standard Japanese academic window
  // (e.g. 2023-04-01..2026-03-31, span = 3 for JH/HS or 4 for university)
  // are valid anchors for chained school-stage inference (Univ <-> HS <-> JHS).
  if (
    startYear !== undefined &&
    endYear !== undefined &&
    endYear - startYear === duration &&
    (!m.startDate || m.startDate === `${startYear}-04-01`) &&
    (!m.endDate || m.endDate === `${endYear}-03-31`)
  ) {
    return year;
  }
  return null;
}

export function adjacentSchoolWindow(
  kind: string,
  memberships: Membership[],
): Window | null {
  if (kind === "junior_high_school") {
    const anchors = memberships
      .filter((m) => m.organizationType === "high_school")
      .map((m) => ({ m, year: anchorYear(m, "start") }))
      .filter((x): x is { m: Membership; year: number } => x.year !== null);
    const years = [...new Set(anchors.map((x) => x.year))];
    if (years.length === 1)
      return inferredWindow(years[0] - 3, years[0], {
        rule: "high_school_start_to_junior_high_school",
        anchorIds: anchors.map((x) => x.m.id),
      });
  }
  if (kind === "high_school") {
    const uniAnchors = memberships
      .filter((m) => m.organizationType === "university")
      .map((m) => ({ m, startYear: anchorYear(m, "start") }))
      .filter((x): x is { m: Membership; startYear: number } => x.startYear !== null);
    const jhAnchors = memberships
      .filter((m) => m.organizationType === "junior_high_school")
      .map((m) => ({ m, endYear: anchorYear(m, "end") }))
      .filter((x): x is { m: Membership; endYear: number } => x.endYear !== null);

    const candidates: Array<{ start: number; end: number; rule: string; anchorIds: string[] }> = [];
    const uniYears = [...new Set(uniAnchors.map((x) => x.startYear))];
    if (uniYears.length === 1) {
      candidates.push({
        start: uniYears[0] - 3,
        end: uniYears[0],
        rule: "university_start_to_high_school",
        anchorIds: uniAnchors.map((x) => x.m.id),
      });
    }
    const jhYears = [...new Set(jhAnchors.map((x) => x.endYear))];
    if (jhYears.length === 1) {
      candidates.push({
        start: jhYears[0],
        end: jhYears[0] + 3,
        rule: "junior_high_school_end_to_high_school",
        anchorIds: jhAnchors.map((x) => x.m.id),
      });
    }
    const distinctWindows = [...new Set(candidates.map((c) => `${c.start}-${c.end}`))];
    if (distinctWindows.length === 1) {
      const chosen = candidates[0];
      return inferredWindow(chosen.start, chosen.end, {
        rule: chosen.rule,
        anchorIds: [...new Set(candidates.flatMap((c) => c.anchorIds))],
      });
    }
  }
  if (kind === "university") {
    const anchors = memberships
      .filter((m) => m.organizationType === "high_school")
      .map((m) => ({ m, year: anchorYear(m, "end") }))
      .filter((x): x is { m: Membership; year: number } => x.year !== null);
    const years = [...new Set(anchors.map((x) => x.year))];
    if (years.length === 1)
      return inferredWindow(years[0], years[0] + 4, {
        rule: "high_school_end_to_university",
        anchorIds: anchors.map((x) => x.m.id),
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
  organizationType?: string | null;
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
const SCHOOL_ORG_TYPES = new Set(["junior_high_school", "high_school", "university"]);
export function isSchoolAttendanceDuplicateType(
  organizationType: string | null | undefined,
  membershipType: string,
): boolean {
  return (
    (!organizationType || SCHOOL_ORG_TYPES.has(organizationType)) &&
    (membershipType === "enrolled" || membershipType === "origin")
  );
}
export function membershipStructuralKey(m: MembershipDedupLike): string {
  const bucketType =
    m.organizationType &&
    SCHOOL_ORG_TYPES.has(m.organizationType) &&
    (m.type === "enrolled" || m.type === "origin")
      ? "school_attendance"
      : m.type;
  return fingerprint([
    m.personId,
    m.organizationId,
    bucketType,
    m.role ?? "athlete",
    m.faculty ?? null,
    m.department ?? null,
    m.cohort ?? null,
    m.exclusivityGroup ?? null,
  ]);
}
function closedYearBounds(m: MembershipDedupLike): [number, number] | null {
  const sd = normMembershipDate(m.startDate);
  const ed = normMembershipDate(m.endDate);
  const start = m.startYear ?? (sd ? Number(sd.slice(0, 4)) : null);
  const end = m.endYear ?? (ed ? Number(ed.slice(0, 4)) : null);
  if (start == null || end == null || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  return [start, end];
}
export function membershipClosedWindowsOverlap(
  a: MembershipDedupLike,
  b: MembershipDedupLike,
): boolean {
  const ba = closedYearBounds(a);
  const bb = closedYearBounds(b);
  if (!ba || !bb) return false;
  return ba[0] <= bb[1] && bb[0] <= ba[1];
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
  if (membershipClosedWindowsOverlap(retained, duplicate)) return true;
  // A single dated membership may safely subsume a completely dateless legacy shell.
  return !isMembershipDatelessShell(retained) && isMembershipDatelessShell(duplicate);
}
function membershipQualityCompare(a: MembershipDedupLike, b: MembershipDedupLike): number {
  const aTypeRank = a.type === "enrolled" ? 0 : a.type === "affiliated" ? 1 : a.type === "origin" ? 2 : 3;
  const bTypeRank = b.type === "enrolled" ? 0 : b.type === "affiliated" ? 1 : b.type === "origin" ? 2 : 3;
  if (aTypeRank !== bTypeRank) return aTypeRank - bTypeRank;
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
