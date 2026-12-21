import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

export const FORMER_SLUG_LANGUAGE = "slug";

/**
 * Convert a romanized athlete name (e.g. "MASHIKO Yota", "SHIOJIRI Kazuya")
 * into a clean, readable ASCII URL slug (e.g. "mashiko-yota", "shiojiri-kazuya").
 * Returns null if the input is missing, single-word/incomplete, or unsafe.
 */
export function buildReadablePersonSlug(displayNameRoman: string | null | undefined): string | null {
  if (!displayNameRoman) {
    return null;
  }

  const normalized = displayNameRoman
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!normalized || normalized.length < 4 || normalized.length > 64) {
    return null;
  }

  if (normalized.startsWith("person-")) {
    return null;
  }

  const parts = normalized.split("-").filter(Boolean);
  if (parts.length < 2) {
    return null;
  }

  if (!parts.some((part) => /[a-z]{2,}/.test(part))) {
    return null;
  }

  return normalized;
}

export function isOpaquePersonSlug(slug: string | null | undefined): boolean {
  return Boolean(slug && slug.startsWith("person-"));
}

export async function resolveAvailablePersonSlug(
  c: PoolClient,
  baseSlug: string,
  excludePersonId?: string,
): Promise<string> {
  const existing = await c.query<{ slug: string }>(
    excludePersonId
      ? 'SELECT slug FROM public."Person" WHERE (slug=$1 OR slug LIKE $2) AND id<>$3'
      : 'SELECT slug FROM public."Person" WHERE slug=$1 OR slug LIKE $2',
    excludePersonId ? [baseSlug, `${baseSlug}-%`, excludePersonId] : [baseSlug, `${baseSlug}-%`],
  );
  const used = new Set(existing.rows.map((r) => r.slug));
  if (!used.has(baseSlug)) {
    return baseSlug;
  }
  let suffix = 2;
  while (used.has(`${baseSlug}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseSlug}-${suffix}`;
}

export async function recordFormerPersonSlug(
  c: PoolClient,
  personId: string,
  formerSlug: string,
): Promise<void> {
  if (!formerSlug) return;
  const exists = await c.query(
    'SELECT id FROM public."NameVariant" WHERE "personId"=$1 AND value=$2 AND language=$3 AND type=\'former\' LIMIT 1',
    [personId, formerSlug, FORMER_SLUG_LANGUAGE],
  );
  if (exists.rowCount) return;
  await c.query(
    'INSERT INTO public."NameVariant" (id,value,language,type,"isPrimary","personId","createdAt","updatedAt") VALUES($1,$2,$3,\'former\',false,$4,clock_timestamp(),clock_timestamp())',
    [randomUUID(), formerSlug, FORMER_SLUG_LANGUAGE, personId],
  );
}

export async function recordFormerOrganizationSlug(
  c: PoolClient,
  organizationId: string,
  formerSlug: string,
): Promise<void> {
  if (!formerSlug) return;
  const exists = await c.query(
    'SELECT id FROM public."NameVariant" WHERE "organizationId"=$1 AND value=$2 AND language=$3 AND type=\'former\' LIMIT 1',
    [organizationId, formerSlug, FORMER_SLUG_LANGUAGE],
  );
  if (exists.rowCount) return;
  await c.query(
    'INSERT INTO public."NameVariant" (id,value,language,type,"isPrimary","organizationId","createdAt","updatedAt") VALUES($1,$2,$3,\'former\',false,$4,clock_timestamp(),clock_timestamp())',
    [randomUUID(), formerSlug, FORMER_SLUG_LANGUAGE, organizationId],
  );
}
