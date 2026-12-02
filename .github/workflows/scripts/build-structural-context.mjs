import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  selectChangedSymbols, parseImpactJson, buildStructuralEvidence,
} from './ocr-structural-context.mjs';

const MAX_HUNKS = 60;

function symbolsFromDiff(diff) {
  const symbols = [];
  let currentFile = '';
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = / b\/([^\s]+)$/.exec(line);
      currentFile = match ? match[1] : '';
      continue;
    }
    if (!line.startsWith('@@ ') || !currentFile) continue;
    const header = line.slice(3).split('@@').pop().trim();
    if (!header || !/^[A-Za-z0-9_$#.\-]{1,128}$/.test(header)) continue;
    const newRange = /\+(\d+)(?:,(\d+))?/.exec(line);
    if (!newRange) continue;
    const lineNumber = Number(newRange[1]);
    const count = newRange[2] === undefined ? 1 : Number(newRange[2]);
    symbols.push({ file: currentFile, name: header, line: lineNumber, endLine: lineNumber + Math.max(0, count - 1) });
    if (symbols.length >= MAX_HUNKS) break;
  }
  return symbols;
}

function normalizeImpact(parsed) {
  const related = [];
  const source = parsed?.related ?? parsed?.affected ?? parsed?.impacted ?? [];
  for (const item of Array.isArray(source) ? source : []) {
    const file = item?.file ?? item?.path;
    const symbol = item?.symbol ?? item?.name;
    const line = item?.line ?? item?.lineNumber;
    const relation = item?.relation ?? item?.type ?? 'affected';
    if (typeof file !== 'string' || typeof symbol !== 'string' || !Number.isSafeInteger(line)) continue;
    related.push({ file, symbol, line, relation: ['caller', 'callee', 'affected'].includes(relation) ? relation : 'affected' });
  }
  return { target: parsed.target, related };
}

export function buildStructuralContext({ context, cliPath = 'codegraph', root = 'target-repo', runCommand = execFileSync } = {}) {
  const symbols = symbolsFromDiff(context?.diff);
  const impacts = [];
  const relations = [];
  for (const symbol of symbols) {
    try {
      const source = runCommand(cliPath, ['impact', symbol.name, '--json', '-d', '2', '-p', root], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
      });
      const parsed = parseImpactJson(source, { maxSymbols: 60 });
      impacts.push(normalizeImpact(parsed));
      for (const related of parsed.related) relations.push({ from: symbol.file, to: related.file });
    } catch {
      continue;
    }
  }
  return Object.freeze({
    available: true,
    evidence: buildStructuralEvidence({ symbols, impacts }),
    relations: Object.freeze(relations),
  });
}

function unavailable() {
  return Object.freeze({ available: false, evidence: '', relations: Object.freeze([]) });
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
