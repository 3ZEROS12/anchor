import path from 'node:path';
import type { Anchor, AnchorProgress, AnchorStep } from './types.ts';

export function normalizePath(p: string): string {
  if (!p) return '';
  let resolved = p.replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (resolved.startsWith('./')) resolved = resolved.slice(2);
  if (resolved.length > 1 && resolved.endsWith('/')) resolved = resolved.slice(0, -1);
  if (/^[A-Z]:\//.test(resolved)) resolved = resolved[0].toLowerCase() + resolved.slice(1);
  return resolved;
}

export function isSameOrSubPath(parentPath: string, childPath: string): boolean {
  const parent = normalizePath(parentPath);
  const child = normalizePath(childPath);
  if (!parent || !child) return false;
  return child === parent || child.startsWith(`${parent}/`);
}

export function extractPathsFromText(text: string): string[] {
  const found = new Set<string>();
  const pathRegex =
    /(?:^|[\s`'"])([a-zA-Z0-9_.-]+(?:\/|\\)[a-zA-Z0-9_.\/\\*-]+(?:\.[a-zA-Z0-9_-]+|\/))/g;
  for (const match of text.matchAll(pathRegex)) {
    let cleaned = match[1].replace(/[`'",;:!?)]+$/, '');
    if (!cleaned || cleaned.includes('://') || /^\d+\/\d+$/.test(cleaned)) continue;
    cleaned = normalizePath(cleaned);
    if (cleaned) found.add(cleaned);
  }
  const singleFileRegex =
    /(?:^|[\s`'"])([a-zA-Z0-9_-]+\.(?:ts|tsx|js|jsx|py|rs|go|md|json|yaml|yml|css|html|sql|sh))(?=$|[\s`'"),:;!?])/gi;
  for (const match of text.matchAll(singleFileRegex)) {
    found.add(normalizePath(match[1]));
  }
  return Array.from(found);
}

export function extractProgressFromText(text: string): { cleanTitle: string; progress?: AnchorProgress } {
  const trimmed = text.trim();
  const ratioMatch = trimmed.match(/\[(\d+)\/(\d+)\]/);
  let cleanTitle = trimmed;
  let explicitDone: number | undefined;
  let explicitTotal: number | undefined;

  if (ratioMatch) {
    explicitDone = parseInt(ratioMatch[1], 10);
    explicitTotal = parseInt(ratioMatch[2], 10);
    cleanTitle = trimmed.replace(ratioMatch[0], '').replace(/\s{2,}/g, ' ').trim();
  }

  const stepMatches = [...cleanTitle.matchAll(/(?:^|\s)(\d+)\.\s+(.+?)(?=(?:\s+\d+\.\s+)|$)/g)];
  if (stepMatches.length >= 2) {
    const firstIdx = cleanTitle.search(/(?:^|\s)1\.\s+/);
    let prefix = firstIdx > 0 ? cleanTitle.slice(0, firstIdx).trim() : '';
    prefix = prefix.replace(/[:：\-\s]+$/, '').trim();
    const steps = stepMatches.map(m => m[2].trim()).filter(Boolean);

    if (steps.length >= 2) {
      const total = Math.max(explicitTotal ?? steps.length, steps.length);
      const done = Math.min(explicitDone ?? 0, total);
      const items: AnchorStep[] = steps.map((subject, idx) => ({
        id: idx + 1,
        subject,
        status: idx < done ? 'completed' : 'pending',
      }));
      return {
        cleanTitle: prefix || steps[0],
        progress: { done, total, steps, items },
      };
    }
  }

  if (explicitTotal !== undefined && explicitTotal > 0) {
    return {
      cleanTitle,
      progress: {
        done: Math.min(explicitDone ?? 0, explicitTotal),
        total: explicitTotal,
      },
    };
  }

  return { cleanTitle: trimmed };
}

/**
 * Checks whether `anchor` applies inside `targetCwd`.
 * Fixes the legacy cross-workspace leak: notes without `files` still respect `anchor.cwd`.
 * Only notes with empty `cwd` AND `project === 'global'` match across all repositories.
 */
export function isAnchorTargetingWorkspace(anchor: Anchor, targetCwd: string): boolean {
  const normTarget = normalizePath(targetCwd);
  if (!normTarget) return true;

  if (anchor.cwd) {
    return isSameOrSubPath(anchor.cwd, normTarget) || isSameOrSubPath(normTarget, anchor.cwd);
  }

  const projectLower = (anchor.project || '').toLowerCase();
  if (!projectLower || projectLower === 'global') return true;

  const targetBase = path.basename(normTarget).toLowerCase();
  return targetBase === projectLower || normTarget.toLowerCase().endsWith(`/${projectLower}`);
}
