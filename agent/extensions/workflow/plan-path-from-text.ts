/**
 * Workflow Extension — resolve plan paths named in a human prompt (pure).
 *
 * Only an existing regular `.md` file under the workspace's `.pi/plans/`
 * directory is accepted. Quoted paths (including spaces), Windows paths and
 * aliases are handled; conflicting/ambiguous plans are reported instead of
 * silently guessed.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { isPlanWritePath } from "./utils.ts";

export interface PlanPathResolution {
  paths: string[];
  ambiguous: boolean;
}

function candidateTokens(text: string): string[] {
  const value = String(text ?? "");
  const tokens: string[] = [];
  // Quoted/backticked paths may contain spaces and punctuation.
  const quoteRe = /"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = quoteRe.exec(value)) !== null) {
    const token = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (token) tokens.push(token);
  }
  // Unquoted whitespace-delimited tokens as a fallback.
  const unquoted = value.replace(quoteRe, " ").split(/\s+/);
  for (const raw of unquoted) {
    const token = raw.replace(/^[<>()[\]{},]+|[<>()[\]{},]+$/g, "").replace(/[.!?]+$/g, "");
    if (token) tokens.push(token);
  }
  return tokens;
}

export function planPathsFromText(text: string, cwd: string): PlanPathResolution {
  const found = new Map<string, string>();
  const tokens = candidateTokens(text);
  for (const token of tokens) {
    try {
      const cleaned = token.replace(/^["'`]+|["'`]+$/g, "");
      if (!/\.md$/i.test(cleaned)) continue;
      const candidate = path.isAbsolute(cleaned)
        ? cleaned
        : path.resolve(cwd, cleaned);
      if (!isPlanWritePath(candidate, cwd)) continue;
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const real = fs.realpathSync.native(candidate);
      const root = fs.realpathSync.native(cwd);
      const rel = path.relative(root, real);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const key = process.platform === "win32" ? real.toLowerCase() : real;
      if (!found.has(key)) found.set(key, real);
    } catch (_e) {
      void _e;
    }
  }
  const paths = [...found.values()];
  return { paths, ambiguous: paths.length > 1 };
}
