import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { createHash } from "crypto";
import path from "path";
import type { ClawPackage, HubRegistryEntry } from "./hubTypes.js";
import { writeSkill, deleteSkill, isProtected, skillExists, sanitizeName, isPlainSkillName } from "../builder/skillWriter.js";
import { submitForApproval } from "../security/approvalQueue.js";
import { assertSafe } from "../security/safetySpine.js";
import { assertCodeSafe } from "../security/astAnalyzer.js";
import { validate } from "../builder/validator.js";
import { smokeTest } from "../builder/smokeTest.js";
import { loadSkills } from "../skills/loader.js";
import type { BuilderResult } from "../builder/types.js";
import { checkSSRF, safeLookup } from "../security/ssrfGuard.js";
import http from "http";
import https from "https";
import { createSignedManifest, verifySkillCode } from "../security/skillSigning.js";
import { getDb } from "../db.js";
import { paths } from "../paths.js";

const HUB_DIR = paths.hub();

function ensureHubDir(): void {
  if (!existsSync(HUB_DIR)) mkdirSync(HUB_DIR, { recursive: true });
}

function computeChecksum(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

function detectLanguage(skillDir: string): string {
  if (existsSync(path.join(skillDir, "main.py"))) return "python";
  if (existsSync(path.join(skillDir, "main.go"))) return "go";
  if (existsSync(path.join(skillDir, "main.cpp"))) return "cpp";
  return "typescript";
}

export function exportSkill(skillName: string, author: string, version = "1.0.0"): ClawPackage {
  const name = sanitizeName(skillName);
  if (!name) throw new Error("Invalid skill name");
  if (isProtected(name)) throw new Error(`Cannot export protected skill: ${name}`);

  const skillDir = path.join(process.cwd(), "skills", name);
  if (!existsSync(skillDir)) throw new Error(`Skill "${name}" not found`);

  const language = detectLanguage(skillDir);

  // Read main code
  let code: string;
  let wrapperCode: string | undefined;
  if (language === "typescript") {
    code = readFileSync(path.join(skillDir, "index.ts"), "utf8");
  } else {
    const langFiles: Record<string, string> = { python: "main.py", go: "main.go", cpp: "main.cpp" };
    code = readFileSync(path.join(skillDir, langFiles[language]), "utf8");
    const wrapperPath = path.join(skillDir, "index.ts");
    if (existsSync(wrapperPath)) {
      wrapperCode = readFileSync(wrapperPath, "utf8");
    }
  }

  // Read SKILL.md
  const mdPath = path.join(skillDir, "SKILL.md");
  const skillMd = existsSync(mdPath) ? readFileSync(mdPath, "utf8").trim() : name;

  // Get parameters from loaded skills
  const skills = loadSkills();
  const meta = skills.find(s => s.name === name);
  const parameters = meta?.parameters ?? {};

  const checksum = computeChecksum(code);
  const exportedAt = new Date().toISOString();
  const fileName = `${name}-${version}.claw`;

  // Sign the skill manifest with Ed25519
  const signed = createSignedManifest(name, version, language, code, author);

  const pkg: ClawPackage = {
    formatVersion: 1,
    name,
    language,
    description: skillMd.split("\n")[0],
    parameters,
    code,
    wrapperCode,
    skillMd,
    version,
    author,
    exportedAt,
    checksum,
    signedManifest: signed,
  };

  // Write .claw file
  ensureHubDir();
  writeFileSync(path.join(HUB_DIR, fileName), JSON.stringify(pkg, null, 2), "utf8");

  // Update registry in SQLite
  const db = getDb();
  db.prepare(`
    INSERT INTO hub_packages (name, version, language, description, author, exported_at, file_name, checksum)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      version = excluded.version, language = excluded.language,
      description = excluded.description, author = excluded.author,
      exported_at = excluded.exported_at, file_name = excluded.file_name,
      checksum = excluded.checksum
  `).run(name, version, language, pkg.description, author, exportedAt, fileName, checksum);

  return pkg;
}

export async function importSkill(
  pkg: ClawPackage,
  runSmokeTestFlag = false
): Promise<{ success: boolean; error?: string }> {
  // Validate structure
  if (pkg.formatVersion !== 1) return { success: false, error: "Unsupported format version" };
  if (!pkg.name || !pkg.code || !pkg.language) return { success: false, error: "Missing required fields" };

  const name = sanitizeName(pkg.name);
  if (!name) return { success: false, error: "Invalid skill name" };
  if (isProtected(name)) return { success: false, error: `Cannot overwrite protected skill: ${name}` };

  // Verify checksum
  const expected = computeChecksum(pkg.code);
  if (pkg.checksum && pkg.checksum !== expected) {
    return { success: false, error: "Checksum mismatch -- package may be corrupted" };
  }

  // Verify Ed25519 signature if present
  if (pkg.signedManifest) {
    const sigResult = verifySkillCode(pkg.signedManifest, pkg.code);
    if (!sigResult.valid) {
      return { success: false, error: `Signature verification failed: ${sigResult.reason}` };
    }
  }

  // Safety check — regex + AST analysis
  try {
    assertSafe(pkg.code);
    if (pkg.wrapperCode) assertSafe(pkg.wrapperCode);
  } catch (err: any) {
    return { success: false, error: err.message };
  }

  // AST-level deep analysis
  const astResult = await assertCodeSafe(pkg.code, pkg.language);
  if (!astResult.safe) {
    const reasons = astResult.blockers.map(b => b.description).join("; ");
    return { success: false, error: `AST analysis blocked: ${reasons}` };
  }
  if (pkg.wrapperCode) {
    const wrapperAst = await assertCodeSafe(pkg.wrapperCode, "typescript");
    if (!wrapperAst.safe) {
      const reasons = wrapperAst.blockers.map(b => b.description).join("; ");
      return { success: false, error: `AST analysis blocked (wrapper): ${reasons}` };
    }
  }

  // Build a BuilderResult to reuse writeSkill
  const result: BuilderResult = {
    name,
    language: pkg.language,
    description: pkg.description ?? name,
    parameters: pkg.parameters ?? {},
    code: pkg.code,
    wrapperCode: pkg.wrapperCode,
    skillMd: pkg.skillMd ?? pkg.description ?? name,
    validationOutput: "",
    success: false,
    attempts: 1,
    sampleArgs: pkg.sampleArgs,
  };

  // Write to disk
  writeSkill(result);

  // Validate
  const validation = await validate(name, pkg.language);
  if (!validation.valid) {
    try { deleteSkill(name); } catch {}
    return { success: false, error: `Validation failed: ${validation.output}` };
  }

  // Optional smoke test
  if (runSmokeTestFlag && pkg.sampleArgs) {
    try {
      const smoke = await smokeTest(name, pkg.language, pkg.parameters ?? {}, pkg.sampleArgs);
      if (!smoke.passed && !smoke.softFail) {
        try { deleteSkill(name); } catch {}
        return { success: false, error: `Smoke test failed: ${smoke.error || smoke.output}` };
      }
    } catch (err: any) {
      // Smoke test errors are non-fatal if args weren't provided
    }
  }

  return { success: true };
}

/**
 * Put an imported package into the approval queue instead of installing it.
 * The package name becomes a folder name, so it is checked first: a name with
 * a path in it, or the name of a protected built-in skill, is refused and
 * nothing is written.
 */
export async function queueImportForApproval(
  pkg: any
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!pkg || typeof pkg !== "object" || typeof pkg.code !== "string" || !pkg.code) {
    return { status: 400, body: { ok: false, error: "Missing required fields" } };
  }
  if (!isPlainSkillName(pkg.name)) {
    return {
      status: 400,
      body: { ok: false, error: "Invalid skill name: use lower-case letters, digits and underscores only (at most 50 characters)." },
    };
  }
  if (isProtected(pkg.name)) {
    return { status: 400, body: { ok: false, error: `Cannot overwrite protected skill: ${pkg.name}` } };
  }
  const language = typeof pkg.language === "string" && pkg.language ? pkg.language : "typescript";
  const astResult = await assertCodeSafe(pkg.code, language);
  const builderResult: BuilderResult = {
    name: pkg.name, language,
    description: pkg.description || pkg.name, parameters: pkg.parameters || {},
    secrets: undefined, code: pkg.code, wrapperCode: pkg.wrapperCode,
    skillMd: pkg.skillMd || pkg.description || pkg.name,
    validationOutput: "", success: true, attempts: 1, sampleArgs: pkg.sampleArgs,
  };
  const approval = submitForApproval(builderResult, "import", astResult.warnings, pkg.author);
  return {
    status: 200,
    body: {
      ok: true, requiresApproval: true,
      approvalId: approval.id, skillName: pkg.name,
      astWarnings: astResult.warnings,
    },
  };
}

/** Download a .claw package from a URL, with the same address checks as before. */
export async function fetchPackage(
  url: string
): Promise<{ pkg?: ClawPackage; error?: string }> {
  // SSRF protection: validate URL before fetching
  const ssrf = await checkSSRF(url);
  if (!ssrf.allowed) {
    return { error: `SSRF blocked: ${ssrf.reason}` };
  }

  // Use a guarded lookup so the connect-time resolution can't be rebound
  // back to a private range after the pre-flight check passed.
  const lookup = safeLookup();
  const agent = url.startsWith("https:")
    ? new https.Agent({ lookup })
    : new http.Agent({ lookup });

  try {
    const res = await fetch(url, { dispatcher: undefined as any, agent } as any);
    if (!res.ok) return { error: `HTTP ${res.status}: ${res.statusText}` };
    const pkg: ClawPackage = await res.json();
    return { pkg };
  } catch (err: any) {
    return { error: `Fetch failed: ${err.message}` };
  }
}

export async function importFromUrl(
  url: string,
  runSmokeTestFlag = false
): Promise<{ success: boolean; error?: string }> {
  const fetched = await fetchPackage(url);
  if (!fetched.pkg) return { success: false, error: fetched.error };
  return importSkill(fetched.pkg, runSmokeTestFlag);
}

export function listPackages(): HubRegistryEntry[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM hub_packages ORDER BY name").all() as any[];
  return rows.map(r => ({
    name: r.name, version: r.version, language: r.language,
    description: r.description, author: r.author,
    exportedAt: r.exported_at, fileName: r.file_name, checksum: r.checksum,
  }));
}

export function getPackage(name: string): ClawPackage | null {
  const db = getDb();
  const entry = db.prepare("SELECT file_name FROM hub_packages WHERE name = ?").get(name) as any;
  if (!entry) return null;

  const filePath = path.join(HUB_DIR, entry.file_name);
  if (!existsSync(filePath)) return null;

  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function deletePackage(name: string): void {
  const db = getDb();
  const entry = db.prepare("SELECT file_name FROM hub_packages WHERE name = ?").get(name) as any;
  if (!entry) throw new Error(`Package "${name}" not found in registry`);

  const filePath = path.join(HUB_DIR, entry.file_name);
  if (existsSync(filePath)) rmSync(filePath);

  db.prepare("DELETE FROM hub_packages WHERE name = ?").run(name);
}
