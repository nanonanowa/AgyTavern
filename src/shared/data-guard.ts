import fs from 'node:fs';
import path from 'node:path';
import type { DataIntegrityIssue, StoryTurn } from './types.js';
import { sanitizeId, type TavernStore } from './storage.js';
import { parseFrontmatterMarkdown } from './asset-codec.js';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function relPosix(baseDir: string, fullPath: string): string {
  return path.relative(baseDir, fullPath).split(path.sep).join('/');
}

function readAndParseJson(
  dataDir: string,
  fullPath: string,
  issues: DataIntegrityIssue[],
): { ok: true; value: unknown } | { ok: false } {
  const rel = relPosix(dataDir, fullPath);
  let raw: string;
  try {
    raw = fs.readFileSync(fullPath, 'utf8');
  } catch (err) {
    issues.push({
      file: rel,
      severity: 'error',
      message: `Failed to read file: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { ok: false };
  }

  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    issues.push({
      file: rel,
      severity: 'error',
      message: `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { ok: false };
  }
}

/**
 * Scan the AgyTavern `data/` directory and report JSON parse errors,
 * corrupted JSONL lines (with 1-based line numbers), and missing required
 * schema fields so silent read fallbacks never mask storage corruption.
 */
export function validateDataDirectory(dataDir: string): DataIntegrityIssue[] {
  const issues: DataIntegrityIssue[] = [];
  if (!dataDir || !fs.existsSync(dataDir)) {
    issues.push({
      file: '.',
      severity: 'warn',
      message: 'Data directory does not exist',
    });
    return issues;
  }

  // 1. config.json
  const configPath = path.join(dataDir, 'config.json');
  if (fs.existsSync(configPath)) {
    const parsed = readAndParseJson(dataDir, configPath, issues);
    if (parsed.ok) {
      if (!isPlainObject(parsed.value)) {
        issues.push({
          file: 'config.json',
          severity: 'error',
          message: 'config.json must be a JSON object',
        });
      } else {
        for (const numKey of ['fontSizePx', 'lineHeight', 'readerWidthPx']) {
          if (parsed.value[numKey] !== undefined && typeof parsed.value[numKey] !== 'number') {
            issues.push({
              file: 'config.json',
              severity: 'warn',
              message: `Field "${numKey}" should be a number`,
            });
          }
        }
      }
    }
  }

  // 2. personas.json
  const personasPath = path.join(dataDir, 'personas.json');
  if (fs.existsSync(personasPath)) {
    const parsed = readAndParseJson(dataDir, personasPath, issues);
    if (parsed.ok) {
      const list = Array.isArray(parsed.value)
        ? parsed.value
        : isPlainObject(parsed.value) && Array.isArray(parsed.value.personas)
          ? parsed.value.personas
          : null;
      if (!list) {
        issues.push({
          file: 'personas.json',
          severity: 'error',
          message: 'personas.json must be an array of persona profiles',
        });
      } else {
        list.forEach((item, idx) => {
          if (!isPlainObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.name)) {
            issues.push({
              file: 'personas.json',
              severity: 'error',
              message: `Persona at index ${idx} is missing required "id" or "name"`,
            });
          }
        });
      }
    }
  }

function validateLoreMarkdownFiles(
  dataDir: string,
  dirPath: string,
  issues: DataIntegrityIssue[],
  label: string,
): void {
  if (!fs.existsSync(dirPath)) return;
  for (const name of fs.readdirSync(dirPath).filter((f) => f.endsWith('.md')).sort()) {
    const fp = path.join(dirPath, name);
    const rel = relPosix(dataDir, fp);
    let raw: string;
    try {
      raw = fs.readFileSync(fp, 'utf8');
    } catch (err) {
      issues.push({
        file: rel,
        severity: 'error',
        message: `Failed to read ${label} entry: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    let meta: Record<string, unknown>;
    try {
      meta = parseFrontmatterMarkdown(raw, rel).meta;
    } catch (err) {
      issues.push({
        file: rel,
        severity: 'error',
        message: `Invalid ${label} entry frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (meta.useRegex === true && Array.isArray(meta.keys)) {
      for (const key of meta.keys) {
        if (typeof key !== 'string' || !key.trim()) continue;
        const m = key.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
        try {
          new RegExp(m ? m[1] : key, m ? m[2] : 'i');
        } catch {
          issues.push({
            file: rel,
            severity: 'warn',
            message: `Invalid ${label} regex key "${key}"`,
          });
        }
      }
    }
  }
}

function validatePostRegexArray(
  rel: string,
  arr: unknown,
  issues: DataIntegrityIssue[],
  label: string,
): void {
  if (!Array.isArray(arr)) {
    issues.push({
      file: rel,
      severity: 'error',
      message: `${label} postRegex must be an array`,
    });
    return;
  }
  for (const r of arr) {
    if (isPlainObject(r) && typeof r.pattern === 'string' && r.pattern) {
      try {
        new RegExp(r.pattern, typeof r.flags === 'string' ? r.flags : 'g');
      } catch {
        issues.push({
          file: rel,
          severity: 'error',
          message: `Invalid ${label} postRegex pattern: ${r.pattern}`,
        });
      }
    }
  }
}

  // 3. cards/<id>/ (multi-file git repo) & any stray flat cards/*.json
  const validCardIds = new Set<string>();
  const cardsDir = path.join(dataDir, 'cards');
  if (fs.existsSync(cardsDir)) {
    for (const entry of fs.readdirSync(cardsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const cDir = path.join(cardsDir, entry.name);
        const metaFp = path.join(cDir, 'meta.json');
        const rel = relPosix(dataDir, metaFp);
        if (!fs.existsSync(metaFp)) {
          issues.push({
            file: relPosix(dataDir, cDir),
            severity: 'error',
            message: 'Card directory missing required "meta.json"',
          });
          continue;
        }
        const parsed = readAndParseJson(dataDir, metaFp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({ file: rel, severity: 'error', message: 'Card meta.json must be a JSON object' });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({ file: rel, severity: 'error', message: 'Card missing required "id" field' });
        } else {
          const expectedDir = sanitizeId(parsed.value.id, 'card');
          validCardIds.add(parsed.value.id);
          if (entry.name !== expectedDir) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Card directory "${entry.name}" does not match sanitizeId(id) "${expectedDir}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({ file: rel, severity: 'error', message: 'Card missing required "name" field' });
        }
        if (parsed.value.tags !== undefined && !Array.isArray(parsed.value.tags)) {
          issues.push({ file: rel, severity: 'warn', message: 'Card field "tags" should be an array' });
        }
        validateLoreMarkdownFiles(dataDir, path.join(cDir, 'lore'), issues, 'embedded lore');
        const postRegexFp = path.join(cDir, 'scripts', 'post_regex.json');
        if (fs.existsSync(postRegexFp)) {
          const prParsed = readAndParseJson(dataDir, postRegexFp, issues);
          if (prParsed.ok) {
            validatePostRegexArray(relPosix(dataDir, postRegexFp), prParsed.value, issues, 'card');
          }
        }
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const fp = path.join(cardsDir, entry.name);
        const rel = relPosix(dataDir, fp);
        const parsed = readAndParseJson(dataDir, fp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({ file: rel, severity: 'error', message: 'Card file must be a JSON object' });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({ file: rel, severity: 'error', message: 'Card missing required "id" field' });
        } else {
          const expectedName = `${sanitizeId(parsed.value.id, 'card')}.json`;
          validCardIds.add(parsed.value.id);
          if (entry.name !== expectedName) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Card filename "${entry.name}" does not match sanitizeId(id) "${expectedName}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({ file: rel, severity: 'error', message: 'Card missing required "name" field' });
        }
        if (Array.isArray(parsed.value.postRegex)) {
          validatePostRegexArray(rel, parsed.value.postRegex, issues, 'card');
        }
      }
    }
  }

  // 4. worldbooks/<id>/ (multi-file git repo) & any stray flat worldbooks/*.json
  const validWorldbookIds = new Set<string>();
  const wbDir = path.join(dataDir, 'worldbooks');
  if (fs.existsSync(wbDir)) {
    for (const entry of fs.readdirSync(wbDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const wDir = path.join(wbDir, entry.name);
        const metaFp = path.join(wDir, 'meta.json');
        const rel = relPosix(dataDir, metaFp);
        if (!fs.existsSync(metaFp)) {
          issues.push({
            file: relPosix(dataDir, wDir),
            severity: 'error',
            message: 'Worldbook directory missing required "meta.json"',
          });
          continue;
        }
        const parsed = readAndParseJson(dataDir, metaFp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({ file: rel, severity: 'error', message: 'Worldbook meta.json must be a JSON object' });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({ file: rel, severity: 'error', message: 'Worldbook missing required "id" field' });
        } else {
          const expectedDir = sanitizeId(parsed.value.id, 'wb');
          validWorldbookIds.add(parsed.value.id);
          if (entry.name !== expectedDir) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Worldbook directory "${entry.name}" does not match sanitizeId(id) "${expectedDir}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({ file: rel, severity: 'error', message: 'Worldbook missing required "name" field' });
        }
        validateLoreMarkdownFiles(dataDir, path.join(wDir, 'entries'), issues, 'worldbook');
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const fp = path.join(wbDir, entry.name);
        const rel = relPosix(dataDir, fp);
        const parsed = readAndParseJson(dataDir, fp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Worldbook file must be a JSON object',
          });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Worldbook missing required "id" field',
          });
        } else {
          const expectedName = `${sanitizeId(parsed.value.id, 'wb')}.json`;
          validWorldbookIds.add(parsed.value.id);
          if (entry.name !== expectedName) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Worldbook filename "${entry.name}" does not match sanitizeId(id) "${expectedName}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Worldbook missing required "name" field',
          });
        }
        if (!Array.isArray(parsed.value.entries)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Worldbook missing required "entries" array',
          });
        }
      }
    }
  }

  // 5. presets/<id>/ (multi-file git repo) & any stray flat presets/*.json
  const validPresetIds = new Set<string>();
  const presetsDir = path.join(dataDir, 'presets');
  if (fs.existsSync(presetsDir)) {
    for (const entry of fs.readdirSync(presetsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const pDir = path.join(presetsDir, entry.name);
        const metaFp = path.join(pDir, 'meta.json');
        const rel = relPosix(dataDir, metaFp);
        if (!fs.existsSync(metaFp)) {
          issues.push({
            file: relPosix(dataDir, pDir),
            severity: 'error',
            message: 'Preset directory missing required "meta.json"',
          });
          continue;
        }
        const parsed = readAndParseJson(dataDir, metaFp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({ file: rel, severity: 'error', message: 'Preset meta.json must be a JSON object' });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({ file: rel, severity: 'error', message: 'Preset missing required "id" field' });
        } else {
          const expectedDir = sanitizeId(parsed.value.id, 'preset');
          validPresetIds.add(parsed.value.id);
          if (entry.name !== expectedDir) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Preset directory "${entry.name}" does not match sanitizeId(id) "${expectedDir}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({ file: rel, severity: 'error', message: 'Preset missing required "name" field' });
        }

        // Validate modules/*.md frontmatter
        const modDir = path.join(pDir, 'modules');
        if (fs.existsSync(modDir)) {
          for (const f of fs.readdirSync(modDir).filter((x) => x.endsWith('.md')).sort()) {
            const mfp = path.join(modDir, f);
            const mrel = relPosix(dataDir, mfp);
            try {
              const { meta: mMeta } = parseFrontmatterMarkdown(fs.readFileSync(mfp, 'utf8'), mrel);
              if (!isNonEmptyString(mMeta.id) || !isNonEmptyString(mMeta.name)) {
                issues.push({
                  file: mrel,
                  severity: 'warn',
                  message: 'Preset module missing "id" or "name" in ---json frontmatter',
                });
              }
            } catch (err) {
              issues.push({
                file: mrel,
                severity: 'error',
                message: `Invalid preset module frontmatter: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        }

        // Validate pre_rules/*.md frontmatter
        const preDir = path.join(pDir, 'pre_rules');
        if (fs.existsSync(preDir)) {
          for (const f of fs.readdirSync(preDir).filter((x) => x.endsWith('.md')).sort()) {
            const rfp = path.join(preDir, f);
            const rrel = relPosix(dataDir, rfp);
            try {
              parseFrontmatterMarkdown(fs.readFileSync(rfp, 'utf8'), rrel);
            } catch (err) {
              issues.push({
                file: rrel,
                severity: 'error',
                message: `Invalid preset preRule frontmatter: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        }

        if (isNonEmptyString(parsed.value.processorFile)) {
          const baseName = path.basename(parsed.value.processorFile);
          const inDirPath = path.join(pDir, baseName);
          const legacyFlatPath = path.join(presetsDir, baseName);
          if (!fs.existsSync(inDirPath) && !fs.existsSync(legacyFlatPath)) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Referenced processorFile "${parsed.value.processorFile}" does not exist`,
            });
          }
        }
        if (parsed.value.postRegex !== undefined) {
          validatePostRegexArray(rel, parsed.value.postRegex, issues, 'preset');
        }
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const fp = path.join(presetsDir, entry.name);
        const rel = relPosix(dataDir, fp);
        const parsed = readAndParseJson(dataDir, fp, issues);
        if (!parsed.ok) continue;
        if (!isPlainObject(parsed.value)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Preset file must be a JSON object',
          });
          continue;
        }
        if (!isNonEmptyString(parsed.value.id)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Preset missing required "id" field',
          });
        } else {
          const expectedName = `${sanitizeId(parsed.value.id, 'preset')}.json`;
          validPresetIds.add(parsed.value.id);
          if (entry.name !== expectedName) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Preset filename "${entry.name}" does not match sanitizeId(id) "${expectedName}"`,
            });
          }
        }
        if (!isNonEmptyString(parsed.value.name)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Preset missing required "name" field',
          });
        }
        if (!Array.isArray(parsed.value.modules)) {
          issues.push({
            file: rel,
            severity: 'error',
            message: 'Preset missing required "modules" array',
          });
        }
        if (isNonEmptyString(parsed.value.processorFile)) {
          const procPath = path.join(presetsDir, path.basename(parsed.value.processorFile));
          if (!fs.existsSync(procPath)) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Referenced processorFile "${parsed.value.processorFile}" does not exist`,
            });
          }
        }
        if (parsed.value.postRegex !== undefined) {
          validatePostRegexArray(rel, parsed.value.postRegex, issues, 'preset');
        }
      }
    }
  }

  // 6. campaigns/*
  const campaignsDir = path.join(dataDir, 'campaigns');
  if (fs.existsSync(campaignsDir)) {
    const campDirs = fs
      .readdirSync(campaignsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const dirEntry of campDirs) {
      const campRoot = path.join(campaignsDir, dirEntry.name);

      // 6a. meta.json
      const metaPath = path.join(campRoot, 'meta.json');
      if (!fs.existsSync(metaPath)) {
        issues.push({
          file: relPosix(dataDir, metaPath),
          severity: 'warn',
          message: 'Campaign directory is missing meta.json',
        });
      } else {
        const rel = relPosix(dataDir, metaPath);
        const parsed = readAndParseJson(dataDir, metaPath, issues);
        if (parsed.ok) {
          if (!isPlainObject(parsed.value)) {
            issues.push({
              file: rel,
              severity: 'error',
              message: 'Campaign meta.json must be a JSON object',
            });
          } else {
            if (!isNonEmptyString(parsed.value.id)) {
              issues.push({
                file: rel,
                severity: 'error',
                message: 'Campaign meta missing required "id" field',
              });
            }
            if (!isNonEmptyString(parsed.value.name)) {
              issues.push({
                file: rel,
                severity: 'error',
                message: 'Campaign meta missing required "name" field',
              });
            }
            if (typeof parsed.value.arcNumber !== 'number' || parsed.value.arcNumber < 1) {
              issues.push({
                file: rel,
                severity: 'warn',
                message: 'Campaign meta field "arcNumber" should be a positive number',
              });
            }
            if (
              parsed.value.activeWorldbookIds !== undefined &&
              !Array.isArray(parsed.value.activeWorldbookIds)
            ) {
              issues.push({
                file: rel,
                severity: 'error',
                message: 'Campaign meta field "activeWorldbookIds" must be an array',
              });
            }
            if (isNonEmptyString(parsed.value.cardId) && validCardIds.size > 0 && !validCardIds.has(parsed.value.cardId)) {
              issues.push({
                file: rel,
                severity: 'warn',
                message: `Campaign references missing cardId "${parsed.value.cardId}"`,
              });
            }
            if (isNonEmptyString(parsed.value.presetId) && validPresetIds.size > 0 && !validPresetIds.has(parsed.value.presetId)) {
              issues.push({
                file: rel,
                severity: 'warn',
                message: `Campaign references missing presetId "${parsed.value.presetId}"`,
              });
            }
            if (Array.isArray(parsed.value.activeWorldbookIds) && validWorldbookIds.size > 0) {
              for (const wbId of parsed.value.activeWorldbookIds) {
                if (typeof wbId === 'string' && wbId && !validWorldbookIds.has(wbId)) {
                  issues.push({
                    file: rel,
                    severity: 'warn',
                    message: `Campaign references missing worldbookId "${wbId}"`,
                  });
                }
              }
            }
          }
        }
      }

      // 6b. vars.json
      const varsPath = path.join(campRoot, 'vars.json');
      if (fs.existsSync(varsPath)) {
        const parsed = readAndParseJson(dataDir, varsPath, issues);
        if (parsed.ok && !isPlainObject(parsed.value)) {
          issues.push({
            file: relPosix(dataDir, varsPath),
            severity: 'error',
            message: 'Campaign vars.json must be a JSON object',
          });
        }
      }

      // 6c. handoff-tail.json
      const tailPath = path.join(campRoot, 'handoff-tail.json');
      if (fs.existsSync(tailPath)) {
        const parsed = readAndParseJson(dataDir, tailPath, issues);
        if (parsed.ok && !Array.isArray(parsed.value)) {
          issues.push({
            file: relPosix(dataDir, tailPath),
            severity: 'error',
            message: 'Campaign handoff-tail.json must be a JSON array',
          });
        }
      }

      // 6c2. branches.json & per-branch JSON files
      const branchesPath = path.join(campRoot, 'branches.json');
      if (fs.existsSync(branchesPath)) {
        const parsed = readAndParseJson(dataDir, branchesPath, issues);
        if (parsed.ok && !Array.isArray(parsed.value)) {
          issues.push({
            file: relPosix(dataDir, branchesPath),
            severity: 'error',
            message: 'Campaign branches.json must be a JSON array',
          });
        }
      }
      const branchesDir = path.join(campRoot, 'branches');
      if (fs.existsSync(branchesDir)) {
        for (const brEntry of fs.readdirSync(branchesDir, { withFileTypes: true })) {
          if (!brEntry.isDirectory()) continue;
          const brRoot = path.join(branchesDir, brEntry.name);
          const brVars = path.join(brRoot, 'vars.json');
          if (fs.existsSync(brVars)) {
            const p = readAndParseJson(dataDir, brVars, issues);
            if (p.ok && !isPlainObject(p.value)) {
              issues.push({
                file: relPosix(dataDir, brVars),
                severity: 'error',
                message: 'Branch vars.json must be a JSON object',
              });
            }
          }
          const brTail = path.join(brRoot, 'handoff-tail.json');
          if (fs.existsSync(brTail)) {
            const p = readAndParseJson(dataDir, brTail, issues);
            if (p.ok && !Array.isArray(p.value)) {
              issues.push({
                file: relPosix(dataDir, brTail),
                severity: 'error',
                message: 'Branch handoff-tail.json must be a JSON array',
              });
            }
          }
        }
      }

      // 6d. turns/*.jsonl
      const turnsDir = path.join(campRoot, 'turns');
      if (fs.existsSync(turnsDir)) {
        const jsonlFiles = fs
          .readdirSync(turnsDir)
          .filter((f) => f.endsWith('.jsonl'))
          .sort();

        for (const jf of jsonlFiles) {
          const fp = path.join(turnsDir, jf);
          const rel = relPosix(dataDir, fp);
          let raw: string;
          try {
            raw = fs.readFileSync(fp, 'utf8');
          } catch (err) {
            issues.push({
              file: rel,
              severity: 'error',
              message: `Failed to read JSONL file: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }

          const rawLines = raw.split(/\r?\n/);
          for (let i = 0; i < rawLines.length; i++) {
            const line = rawLines[i];
            if (!line.trim()) continue;
            const lineNum = i + 1;
            let obj: unknown;
            try {
              obj = JSON.parse(line);
            } catch (err) {
              issues.push({
                file: rel,
                severity: 'error',
                message: `Line ${lineNum}: Corrupted JSONL (${err instanceof Error ? err.message : String(err)})`,
              });
              continue;
            }
            if (!isPlainObject(obj)) {
              issues.push({
                file: rel,
                severity: 'error',
                message: `Line ${lineNum}: Turn entry must be a JSON object`,
              });
              continue;
            }
            if (!isNonEmptyString(obj.id) || typeof obj.floor !== 'number') {
              issues.push({
                file: rel,
                severity: 'error',
                message: `Line ${lineNum}: Turn entry missing required "id" or numeric "floor"`,
              });
            }
          }
        }
      }
    }
  }

  return issues;
}

export interface StarredFloorSummary {
  floor: number;
  starNote?: string;
  excerpt: string;
}

export interface ArcFloorBreakdown {
  arc: number;
  minFloor: number | null;
  maxFloor: number | null;
  totalTurns: number;
  oocCount: number;
  starredFloors: StarredFloorSummary[];
}

export interface WorldbookRadarSummary {
  id: string;
  name: string;
  missing: boolean;
  totalEntries: number;
  enabledEntries: number;
  constantEntries: number;
  triggerEntries: number;
}

export interface CampaignRadarIndex {
  campaign: {
    id: string;
    name: string;
    mode: string;
    arcNumber: number;
    userName: string;
    greetingIndex: number;
    keepTailTurns: number;
    warnTokenK: number;
    compactionCount: number;
    hasAuthorsNote: boolean;
    updatedAt: string;
    lastCompactedAt?: string;
  };
  card: {
    id: string;
    name: string;
    tags: string[];
    greetingCount: number;
    embeddedLoreCount: number;
    hasAvatar: boolean;
  } | null;
  worldbooks: WorldbookRadarSummary[];
  preset: {
    id: string;
    name: string;
    enabledModules: number;
    totalModules: number;
    processorFile?: string;
  } | null;
  arcs: ArcFloorBreakdown[];
  totalTurns: number;
  archive: {
    charCount: number;
    headings: string[];
    hasDraft: boolean;
    draftCharCount: number;
  };
  tasteAnchors: {
    enabled: boolean;
    campaignCharCount: number;
    globalCharCount: number;
    totalCharCount: number;
  };
  varsKeys: string[];
  integrityIssues: DataIntegrityIssue[];
  formattedMarkdown: string;
}

function extractArchiveHeadings(markdown: string): string[] {
  if (!markdown) return [];
  const headings: string[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,4}\s+.+/.test(line) || /^【[^】]+】/.test(line)) {
      headings.push(line.replace(/^#{1,4}\s+/, '').trim());
    }
  }
  return headings;
}

function shortExcerpt(turn: StoryTurn, maxLen = 60): string {
  const src = (turn.status?.summary || turn.game || turn.userMessage || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (src.length <= maxLen) return src;
  return src.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function readOptionalTextLength(store: TavernStore, targetPath: string): number {
  try {
    const safe = store.assertInDataDir(targetPath);
    if (!fs.existsSync(safe)) return 0;
    return fs.readFileSync(safe, 'utf8').trim().length;
  } catch {
    return 0;
  }
}

/**
 * Build a compact, comprehensive structural radar index of a campaign
 * for `rp_inspect_campaign_index`, including card/worldbook/preset metadata,
 * per-arc floor breakdowns, archive headings, taste anchor sizes, vars keys,
 * and `validateDataDirectory` integrity warnings.
 */
export function buildCampaignRadarIndex(
  store: TavernStore,
  campaignId: string,
): CampaignRadarIndex {
  const meta = store.getCampaign(campaignId);
  if (!meta) {
    throw new Error(`Campaign not found: ${campaignId}`);
  }

  // Active card summary
  const rawCard = meta.cardId ? store.getCard(meta.cardId) : null;
  const hasAvatar = Boolean(
    rawCard && (rawCard.avatarFile || store.resolveCardAvatarFilePath(rawCard)),
  );
  const card = rawCard
    ? {
        id: rawCard.id,
        name: rawCard.name,
        tags: Array.isArray(rawCard.tags) ? rawCard.tags : [],
        greetingCount:
          (rawCard.firstMessage?.trim() ? 1 : 0) +
          (Array.isArray(rawCard.alternateGreetings) ? rawCard.alternateGreetings.length : 0),
        embeddedLoreCount: Array.isArray(rawCard.embeddedLorebook)
          ? rawCard.embeddedLorebook.length
          : 0,
        hasAvatar,
      }
    : null;

  // Active worldbooks summary
  const worldbooks: WorldbookRadarSummary[] = (meta.activeWorldbookIds || []).map((wid) => {
    const wb = store.getWorldbook(wid);
    if (!wb) {
      return {
        id: wid,
        name: `(missing: ${wid})`,
        missing: true,
        totalEntries: 0,
        enabledEntries: 0,
        constantEntries: 0,
        triggerEntries: 0,
      };
    }
    const entries = Array.isArray(wb.entries) ? wb.entries : [];
    const enabled = entries.filter((e) => e.enabled);
    const constantCount = enabled.filter((e) => e.constant).length;
    const triggerCount = enabled.filter((e) => !e.constant).length;
    return {
      id: wb.id,
      name: wb.name,
      missing: false,
      totalEntries: entries.length,
      enabledEntries: enabled.length,
      constantEntries: constantCount,
      triggerEntries: triggerCount,
    };
  });

  // Active preset summary
  const rawPreset = meta.presetId ? store.getPreset(meta.presetId) : null;
  const preset = rawPreset
    ? {
        id: rawPreset.id,
        name: rawPreset.name,
        enabledModules: Array.isArray(rawPreset.modules)
          ? rawPreset.modules.filter((m) => m.enabled).length
          : 0,
        totalModules: Array.isArray(rawPreset.modules) ? rawPreset.modules.length : 0,
        processorFile: rawPreset.processorFile,
      }
    : null;

  // Per-arc floor breakdown
  const arcNums = store.listArcNumbers(meta.id);
  const arcs: ArcFloorBreakdown[] = [];
  let totalTurns = 0;

  for (const arc of arcNums) {
    const turns = store.readArcTurns(meta.id, arc);
    totalTurns += turns.length;
    const floors = turns.map((t) => t.floor);
    const minFloor = floors.length > 0 ? Math.min(...floors) : null;
    const maxFloor = floors.length > 0 ? Math.max(...floors) : null;
    const oocCount = turns.filter((t) => t.mode === 'chat').length;
    const starredFloors: StarredFloorSummary[] = turns
      .filter((t) => Boolean(t.starred))
      .map((t) => ({
        floor: t.floor,
        starNote: t.starNote,
        excerpt: shortExcerpt(t),
      }));

    arcs.push({
      arc,
      minFloor,
      maxFloor,
      totalTurns: turns.length,
      oocCount,
      starredFloors,
    });
  }

  // Archive & draft stats
  const archiveText = store.getArchive(meta.id);
  const draftText = store.getArchiveDraft(meta.id);
  const archive = {
    charCount: archiveText.length,
    headings: extractArchiveHeadings(archiveText),
    hasDraft: draftText.trim().length > 0,
    draftCharCount: draftText.length,
  };

  // Taste anchors (campaign + global)
  const safeCampId = sanitizeId(meta.id, 'camp');
  const campaignTasteLen = readOptionalTextLength(
    store,
    path.join(store.dataDir, 'campaigns', safeCampId, 'taste-anchors.md'),
  );
  const globalTasteLen = readOptionalTextLength(
    store,
    path.join(store.dataDir, 'taste-anchors.md'),
  );
  const tasteAnchors = {
    enabled: meta.injectTasteAnchors !== false,
    campaignCharCount: campaignTasteLen,
    globalCharCount: globalTasteLen,
    totalCharCount: campaignTasteLen + globalTasteLen,
  };

  // Vars keys
  const vars = store.getCampaignVars(meta.id);
  const varsKeys = Object.keys(vars).sort();

  // Data integrity warnings across dataDir
  const integrityIssues = validateDataDirectory(store.dataDir);

  // Build readable Markdown radar report
  const md: string[] = [
    `# Campaign Radar Index: ${meta.name} (\`${meta.id}\`)`,
    '',
    `- **Mode**: \`${meta.mode}\` | **Current Arc**: Arc ${meta.arcNumber} | **Total Turns**: ${totalTurns}`,
    `- **Player**: ${meta.userName} | **Greeting #**: ${meta.greetingIndex} | **Compactions**: ${meta.compactionCount} (keepTail=${meta.keepTailTurns}, warnTokenK=${meta.warnTokenK})`,
    `- **Author's Note**: ${meta.authorsNote?.trim() ? `present (${meta.authorsNote.trim().length} chars)` : 'none'}`,
    '',
    '## Active Assets',
    card
      ? `- **Card**: ${card.name} (\`${card.id}\`) — greetings: ${card.greetingCount}, embeddedLore: ${card.embeddedLoreCount}, avatar: ${card.hasAvatar ? 'yes' : 'no'}${card.tags.length ? `, tags: [${card.tags.join(', ')}]` : ''}`
      : `- **Card**: _none (${meta.cardId || 'unset'})_`,
    preset
      ? `- **Preset**: ${preset.name} (\`${preset.id}\`) — modules: ${preset.enabledModules}/${preset.totalModules} enabled${preset.processorFile ? `, processor: \`${preset.processorFile}\`` : ''}`
      : `- **Preset**: _none (${meta.presetId || 'unset'})_`,
  ];

  if (worldbooks.length === 0) {
    md.push('- **Worldbooks**: _none_');
  } else {
    md.push('- **Worldbooks**:');
    for (const wb of worldbooks) {
      md.push(
        `  - ${wb.name} (\`${wb.id}\`): ${wb.enabledEntries}/${wb.totalEntries} enabled (${wb.constantEntries} constant, ${wb.triggerEntries} trigger)`,
      );
    }
  }

  md.push('', '## Arcs & Floors');
  if (arcs.length === 0) {
    md.push('_No recorded turns yet._');
  } else {
    for (const a of arcs) {
      const rangeStr =
        a.minFloor !== null && a.maxFloor !== null ? `#${a.minFloor}~#${a.maxFloor}` : 'empty';
      md.push(
        `- **Arc ${a.arc}** (${rangeStr}): ${a.totalTurns} turns, ${a.oocCount} OOC, ${a.starredFloors.length} starred`,
      );
      for (const s of a.starredFloors) {
        md.push(
          `  - ⭐ #${s.floor}${s.starNote ? ` [${s.starNote}]` : ''}: ${s.excerpt}`,
        );
      }
    }
  }

  md.push('', '## Memory & State');
  md.push(
    `- **Archive**: ${archive.charCount} chars${archive.hasDraft ? ` (+ pending draft ${archive.draftCharCount} chars)` : ''}`,
  );
  if (archive.headings.length > 0) {
    md.push(`  - Headings: ${archive.headings.join(' | ')}`);
  }
  md.push(
    `- **Taste Anchors**: ${tasteAnchors.totalCharCount} chars (campaign=${tasteAnchors.campaignCharCount}, global=${tasteAnchors.globalCharCount}, inject=${tasteAnchors.enabled ? 'on' : 'off'})`,
  );
  md.push(
    `- **Campaign Vars**: ${varsKeys.length > 0 ? varsKeys.map((k) => `\`${k}\``).join(', ') : '_none_'}`,
  );

  if (integrityIssues.length > 0) {
    md.push('', `## ⚠️ Data Integrity Issues (${integrityIssues.length})`);
    for (const issue of integrityIssues) {
      md.push(`- [${issue.severity.toUpperCase()}] \`${issue.file}\`: ${issue.message}`);
    }
  } else {
    md.push('', '## Data Integrity', '- All scanned data files passed validation.');
  }

  return {
    campaign: {
      id: meta.id,
      name: meta.name,
      mode: meta.mode,
      arcNumber: meta.arcNumber,
      userName: meta.userName,
      greetingIndex: meta.greetingIndex,
      keepTailTurns: meta.keepTailTurns,
      warnTokenK: meta.warnTokenK,
      compactionCount: meta.compactionCount,
      hasAuthorsNote: Boolean(meta.authorsNote?.trim()),
      updatedAt: meta.updatedAt,
      lastCompactedAt: meta.lastCompactedAt,
    },
    card,
    worldbooks,
    preset,
    arcs,
    totalTurns,
    archive,
    tasteAnchors,
    varsKeys,
    integrityIssues,
    formattedMarkdown: md.join('\n'),
  };
}
