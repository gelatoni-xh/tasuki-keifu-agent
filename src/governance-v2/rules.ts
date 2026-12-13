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

// Only organizations with a stable school or corporate-team identity can
// create a Membership from a race representation. Clubs, companies,
// prefecture selections and unknown labels remain race-result metadata.
export function isMembershipOrganizationType(type: string | undefined) {
  return ["junior_high_school", "high_school", "university", "corporate_team"].includes(type ?? "");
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
