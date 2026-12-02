import multer from "multer";
import path from "path";
import { randomUUID } from "crypto";
import { mkdirSync, existsSync, readdirSync, statSync, unlinkSync, readFileSync } from "fs";
import { execFile } from "child_process";
import type { Attachment } from "../types.js";
import { paths } from "../paths.js";

const UPLOADS_DIR = paths.uploads();
// Create at import time so safeStatic's realpathSync in Gateway.ts can
// resolve the dir on a fresh install, before any upload has landed.
mkdirSync(UPLOADS_DIR, { recursive: true });
const MAX_FILE_SIZE = 30 * 1024 * 1024; // 30 MB
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TEXT_TYPES = new Set([
  "text/plain", "text/csv", "text/markdown", "text/html", "text/css",
  "application/json", "application/xml", "text/xml",
]);
const TEXT_EXTENSIONS = new Set([
  ".txt", ".csv", ".md", ".json", ".xml", ".html", ".css",
  ".js", ".ts", ".jsx", ".tsx", ".py", ".go", ".rs", ".java",
  ".c", ".cpp", ".h", ".hpp", ".rb", ".php", ".sh", ".bash",
  ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".sql", ".graphql", ".proto", ".log", ".gitignore", ".dockerignore",
]);

const ALLOWED_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS,
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
  ".pdf",
  ".zip", ".tar", ".gz",
  ".doc", ".docx", ".xls", ".xlsx", ".pptx",
]);

function ensureDir() {
  mkdirSync(UPLOADS_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureDir();
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${randomUUID()}${ext}`);
  },
});

function fileFilter(_req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    cb(new Error(`File type ${ext} not allowed`));
    return;
  }
  cb(null, true);
}

export const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter,
});

export function fileToAttachment(file: Express.Multer.File): Attachment {
  return {
    id: path.basename(file.filename, path.extname(file.filename)),
    name: file.originalname,
    mimeType: file.mimetype,
    path: file.path,
    size: file.size,
  };
}

export function isImageAttachment(att: Attachment): boolean {
  return IMAGE_TYPES.has(att.mimeType);
}

export function isTextAttachment(att: Attachment): boolean {
  if (TEXT_TYPES.has(att.mimeType)) return true;
  const ext = path.extname(att.name).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/**
 * Read an attachment's content for inlining into LLM messages.
 * Images → base64 data URI. Text/PDF/DOCX → extracted text string.
 * Other binary files → file reference with full path so skills can access them.
 */
export async function readAttachmentContent(att: Attachment): Promise<{ type: "image"; mimeType: string; base64: string } | { type: "text"; content: string } | { type: "file"; description: string }> {
  const MAX_INLINE = 100_000; // ~100k chars

  if (isImageAttachment(att)) {
    const buf = readFileSync(att.path);
    return { type: "image", mimeType: att.mimeType, base64: buf.toString("base64") };
  }
  if (isTextAttachment(att)) {
    const content = readFileSync(att.path, "utf8");
    if (content.length > MAX_INLINE) {
      return { type: "text", content: content.slice(0, MAX_INLINE) + `\n\n[... truncated, ${att.size} bytes total]` };
    }
    return { type: "text", content };
  }

  // PDF — extract text at upload time so the agent gets readable content immediately
  if (att.name.toLowerCase().endsWith(".pdf") || att.mimeType === "application/pdf") {
    try {
      let text = await extractPdfText(att.path);
      if (text.trim().length > 0) {
        if (text.length > MAX_INLINE) {
          text = text.slice(0, MAX_INLINE) + `\n\n[... truncated, full PDF is ${att.size} bytes]`;
        }
        return { type: "text", content: text };
      }
    } catch { /* fall through to file reference */ }
  }

  // DOCX — extract text using mammoth
  if (att.name.toLowerCase().endsWith(".docx") || att.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    try {
      let text = await extractDocxText(att.path);
      if (text.trim().length > 0) {
        if (text.length > MAX_INLINE) {
          text = text.slice(0, MAX_INLINE) + `\n\n[... truncated, full document is ${att.size} bytes]`;
        }
        return { type: "text", content: text };
      }
    } catch { /* fall through to file reference */ }
  }

  // Fallback for other binary files — provide full absolute path for skill access
  const absPath = path.resolve(att.path).replace(/\\/g, "/");
  return { type: "file", description: `[Uploaded file: ${att.name} (${(att.size / 1024).toFixed(1)} KB, ${att.mimeType}). Full path: ${absPath}. Use this exact path to read/process this file with tools.]` };
}

/**
 * Clean up uploads older than TTL.
 */
export function cleanExpiredUploads(): void {
  ensureDir();
  const now = Date.now();
  try {
    const files = readdirSync(UPLOADS_DIR);
    for (const f of files) {
      const fp = path.join(UPLOADS_DIR, f);
      try {
        const stat = statSync(fp);
        if (now - stat.mtimeMs > UPLOAD_TTL_MS) {
          unlinkSync(fp);
        }
      } catch {}
    }
  } catch {}
}

export function getAttachmentById(id: string): Attachment | null {
  ensureDir();
  const files = readdirSync(UPLOADS_DIR);
  const match = files.find(f => f.startsWith(id));
  if (!match) return null;
  const fp = path.join(UPLOADS_DIR, match);
  const stat = statSync(fp);
  const ext = path.extname(match).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
    ".json": "application/json", ".csv": "text/csv", ".txt": "text/plain",
    ".md": "text/markdown", ".html": "text/html",
  };
  return {
    id,
    name: match,
    mimeType: mimeMap[ext] || "application/octet-stream",
    path: fp,
    size: stat.size,
  };
}

/* ────────────────────── document extraction helpers ────────────────────── */

/** Extract text from PDF using pdf-parse (pure JS), with pdftotext/python fallbacks */
async function extractPdfText(filePath: string): Promise<string> {
  // Strategy 1: pdf-parse v2 (pure JS — works on all platforms, no external tools)
  try {
    const { PDFParse, VerbosityLevel } = await import("pdf-parse");
    const buf = readFileSync(filePath);
    const parser = new PDFParse({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS });
    const result = await parser.getText();
    await parser.destroy();
    if (result.text?.trim()) return result.text;
  } catch { /* pdf-parse failed */ }

  // Strategy 2: pdftotext (poppler-utils) if installed
  try {
    const text = await runExtractCmd("pdftotext", ["-layout", filePath, "-"]);
    if (text.trim()) return text;
  } catch { /* not available */ }

  // Strategy 3: python pypdf / PyPDF2
  const script = `
import sys
try:
    from pypdf import PdfReader
except ImportError:
    from PyPDF2 import PdfReader
reader = PdfReader(sys.argv[1])
for page in reader.pages:
    text = page.extract_text()
    if text:
        print(text)
`;
  for (const py of ["python3", "python"]) {
    try {
      const text = await runExtractCmd(py, ["-c", script, filePath]);
      if (text.trim()) return text;
    } catch { /* not available */ }
  }

  return "";
}

/** Extract text from DOCX using mammoth */
async function extractDocxText(filePath: string): Promise<string> {
  try {
    const m = await import("mammoth");
    const mammoth = m.default || m;
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  } catch { /* mammoth not available */ }

  // Fallback: try python-docx
  const script = `
import sys, docx
doc = docx.Document(sys.argv[1])
for para in doc.paragraphs:
    print(para.text)
`;
  for (const py of ["python3", "python"]) {
    try {
      const text = await runExtractCmd(py, ["-c", script, filePath]);
      if (text.trim()) return text;
    } catch { /* not available */ }
  }

  return "";
}

function runExtractCmd(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout);
    });
  });
}

export { UPLOADS_DIR };
