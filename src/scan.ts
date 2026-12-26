/** Stream indexed quotes and inventory direct identifiers without loading all records. */
import type { Database } from "bun:sqlite";
import { extractDirectIdentifiers, type SocialHandle } from "./analysis/extract.ts";

export interface ScanOptions {
  auditedUsername?: string;
  maxGroups?: number;
  maxSampleIds?: number;
}

interface Group {
  count: number;
  ids: string[];
}

export interface ScanResult {
  recordsScanned: number;
  emails: Array<{ value: string; count: number; ids: string[] }>;
  socialHandles: Array<{ platform: string; handle: string; url: string; count: number; ids: string[] }>;
  truncated: boolean;
}

const DEFAULT_MAX_GROUPS = 200;
const DEFAULT_MAX_SAMPLE_IDS = 20;

function addSample(group: Group, id: string, maxSampleIds: number): void {
  group.count++;
  if (group.ids.length < maxSampleIds) group.ids.push(id);
}

export function scanIdentifiers(db: Database, options: ScanOptions = {}): ScanResult {
  const maxGroups = options.maxGroups ?? DEFAULT_MAX_GROUPS;
  const maxSampleIds = options.maxSampleIds ?? DEFAULT_MAX_SAMPLE_IDS;
  const emails = new Map<string, Group>();
  const handles = new Map<string, { group: Group; handle: SocialHandle }>();
  let recordsScanned = 0;

  const rows = db
    .query<{ id: string; quote: string }, []>("SELECT id,quote FROM records ORDER BY id")
    .iterate();
  for (const row of rows) {
    recordsScanned++;
    const extracted = extractDirectIdentifiers([row.quote], options.auditedUsername);
    for (const email of extracted.emails) {
      let group = emails.get(email);
      if (!group) {
        group = { count: 0, ids: [] };
        emails.set(email, group);
      }
      addSample(group, row.id, maxSampleIds);
    }
    for (const handle of extracted.socialHandles) {
      const key = `${handle.platform}:${handle.handle.toLowerCase()}`;
      let entry = handles.get(key);
      if (!entry) {
        entry = { group: { count: 0, ids: [] }, handle };
        handles.set(key, entry);
      }
      addSample(entry.group, row.id, maxSampleIds);
    }
  }

  const emailGroups = [...emails.entries()].sort(
    (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]),
  );
  const handleGroups = [...handles.values()].sort(
    (a, b) =>
      b.group.count - a.group.count ||
      a.handle.platform.localeCompare(b.handle.platform) ||
      a.handle.handle.localeCompare(b.handle.handle),
  );

  return {
    recordsScanned,
    emails: emailGroups.slice(0, maxGroups).map(([value, group]) => ({ value, ...group })),
    socialHandles: handleGroups.slice(0, maxGroups).map(({ handle, group }) => ({
      platform: handle.platform,
      handle: handle.handle,
      url: handle.url,
      ...group,
    })),
    truncated: emailGroups.length > maxGroups || handleGroups.length > maxGroups,
  };
}
