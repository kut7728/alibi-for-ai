import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function execBundleDirs(): string[] {
  try {
    const exeDir = dirname(realpathSync(process.execPath));
    return [
      resolve(exeDir, "..", "Resources"),
      resolve(exeDir, "..", "resources"),
      resolve(exeDir, "resources"),
      resolve(exeDir, "..", "lib", "Alibai"),
      resolve(exeDir, "..", "lib", "alibai-desktop"),
      exeDir,
    ];
  } catch {
    return [];
  }
}

export function resolveAssetsDir(explicit?: string): string | undefined {
  const custom = explicit?.trim() || process.env.ALIBAI_ASSETS_DIR?.trim();
  if (custom) return resolve(custom);
  for (const dir of execBundleDirs()) {
    if (existsSync(join(dir, "viewer", "index.html")) && existsSync(join(dir, "browser", "grouped-evidence.js"))) {
      return dir;
    }
  }
  return undefined;
}

export function resolveBundledSkillDir(): string {
  const custom = process.env.ALIBAI_ASSETS_DIR?.trim();
  if (custom) {
    const candidate = join(resolve(custom), "skills", "alibai");
    if (existsSync(join(candidate, "SKILL.md"))) return candidate;
  }
  for (const dir of execBundleDirs()) {
    const candidate = join(dir, "skills", "alibai");
    if (existsSync(join(candidate, "SKILL.md"))) return candidate;
  }
  const packageSkill = resolve(__dirname, "../skills/alibai");
  if (existsSync(join(packageSkill, "SKILL.md"))) return packageSkill;
  return packageSkill;
}
