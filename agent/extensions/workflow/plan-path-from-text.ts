/**
 * Workflow Extension — resolve plan paths named in a human prompt (pure).
 *
 * Only an existing regular `.md` file under the workspace's `.pi/plans/`
 * directory is accepted. The result reports every distinct path so callers can
 * reject a conflicting or ambiguous binding instead of silently guessing.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { isPlanWritePath } from "./utils.ts";

export interface PlanPathResolution {
  paths: string[];
  ambiguous: boolean;
}

export function planPathsFromText(text: string, cwd: string): PlanPathResolution {
  const found = new Set<string>();
  const tokens = String(text ?? "")
    .split(/[\s"'`<>()[\]{},]+/)
    .map((token) => token.replace(/[.:!?]+$/g, ""))
    .filter(Boolean);
  for (const token of tokens) {
    try {
      const candidate = path.isAbsolute(token) ? token : path.resolve(cwd, token);
      if (!isPlanWritePath(candidate, cwd)) continue;
      if (!/\.md$/i.test(candidate)) continue;
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const real = fs.realpathSync.native(candidate);
      const root = fs.realpathSync.native(cwd);
      const rel = path.relative(root, real);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      found.add(real);
    } catch (_e) {
      void _e;
    }
  }
  const paths = [...found];
  return { paths, ambiguous: paths.length > 1 };
}
