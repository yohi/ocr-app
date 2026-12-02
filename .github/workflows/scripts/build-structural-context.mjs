import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  selectChangedSymbols, parseImpactJson, buildStructuralEvidence,
} from './ocr-structural-context.mjs';

const MAX_FILES = 60;
const SAFE_SYMBOL = /^[A-Za-z0-9_$#.\-]{1,128}$/;

function safePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !value.includes('\0') && !value.startsWith('/') && !value.split(/[\\/]+/).includes('..');
}

export function hunksFromDiff(diff) {
  const hunks = [];
  let currentFile = '';
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = / b\/([^\s]+)$/.exec(line);
      currentFile = match ? match[1] : '';
      continue;
    }
    if (!line.startsWith('@@ ') || !safePath(currentFile)) continue;
    const match = / \+(\d+)(?:,(\d+))?/.exec(line);
    if (!match) continue;
    const startLine = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    hunks.push({ file: currentFile, startLine, endLine: startLine + Math.max(0, count - 1) });
  }
  return hunks;
}

export function parseSymbolMap(source, file) {
  if (typeof source !== 'string' || !safePath(file)) return [];
  const symbols = [];
  for (const line of source.split('\n')) {
    const match = /^- `([^`]+)` \([^)]*\).*?:(\d+)\s*$/.exec(line.trim());
    if (!match || !SAFE_SYMBOL.test(match[1])) continue;
    const lineNumber = Number(match[2]);
    symbols.push({ file, name: match[1], line: lineNumber, endLine: lineNumber });
    if (symbols.length >= MAX_FILES) break;
  }
  return symbols;
}

export function buildStructuralContext({
  context, cliPath = 'codegraph', root = 'target-repo', runCommand = execFileSync,
} = {}) {
  const hunks = hunksFromDiff(context?.diff);
  const files = [...new Set(hunks.map(hunk => hunk.file))].slice(0, MAX_FILES);
  const allSymbols = [];
  const impacts = [];
  const relations = [];
  const byFile = {};
  for (const file of files) {
    try {
      const symbolOutput = runCommand(cliPath, ['node', '--file', file, '--symbols-only', '-p', root], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
      });
      const symbols = selectChangedSymbols({
        symbols: parseSymbolMap(symbolOutput, file),
        hunks: hunks.filter(hunk => hunk.file === file),
      });
      if (symbols.length === 0) continue;
      const fileImpacts = [];
      for (const symbol of symbols) {
        try {
          const source = runCommand(cliPath, ['impact', symbol.name, '--json', '-d', '2', '-p', root], {
            encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
          });
          const parsed = parseImpactJson(source, { maxSymbols: 60 });
          fileImpacts.push(parsed);
          impacts.push(parsed);
          for (const related of parsed.related) relations.push({ from: file, to: related.file });
        } catch {
          continue;
        }
      }
      allSymbols.push(...symbols);
      byFile[file] = buildStructuralEvidence({ symbols, impacts: fileImpacts });
    } catch {
      continue;
    }
  }
  const available = impacts.length > 0;
  return Object.freeze({
    available,
    evidence: available ? buildStructuralEvidence({ symbols: allSymbols, impacts }) : '',
    relations: Object.freeze(relations),
    byFile: Object.freeze(byFile),
  });
}

function unavailable() {
  return Object.freeze({ available: false, evidence: '', relations: Object.freeze([]), byFile: Object.freeze({}) });
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  try {
    const contextPath = process.env.OCR_CONTEXT_PATH;
    const outputPath = process.env.OCR_STRUCTURAL_PATH;
    if (!contextPath || !outputPath) throw new Error('OCR_STRUCTURAL_PATHS_REQUIRED');
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    const result = buildStructuralContext({ context });
    fs.writeFileSync(outputPath, JSON.stringify(result));
    console.log(`Structural context: available=${result.available} relations=${result.relations.length}`);
    if (!result.available) {
      console.error('STRUCTURAL_CONTEXT_UNAVAILABLE');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('STRUCTURAL_CONTEXT_UNAVAILABLE');
    try {
      if (process.env.OCR_STRUCTURAL_PATH) {
        fs.writeFileSync(process.env.OCR_STRUCTURAL_PATH, JSON.stringify(unavailable()));
      }
    } catch { /* best effort */ }
    process.exitCode = 1;
  }
}
