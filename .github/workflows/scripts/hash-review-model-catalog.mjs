import { readFileSync } from 'node:fs';
import { findCatalogAlignmentIssues, reviewModelCatalogSha256 } from './review-model-catalog-metadata.mjs';

function main() {
  const [file, ...extraArgs] = process.argv.slice(2);
  if (!file || extraArgs.length > 0) {
    process.stderr.write('usage: node hash-review-model-catalog.mjs <catalog.json>\n');
    process.exitCode = 2;
    return;
  }

  try {
    const catalog = JSON.parse(readFileSync(file, 'utf8'));
    const digest = reviewModelCatalogSha256(catalog);
    const quotaPools = JSON.parse(readFileSync(new URL('../config/review-model-quota-pools.json', import.meta.url), 'utf8'));
    const { errors, warnings } = findCatalogAlignmentIssues(catalog, { quotaPools });
    for (const { code, strategy } of warnings) {
      process.stderr.write(`REVIEW_MODEL_CATALOG_WARNING code=${code} strategy=${strategy}\n`);
    }
    if (errors.length > 0) {
      for (const { code, strategy } of errors) {
        process.stderr.write(`REVIEW_MODEL_CATALOG_NOT_ACTIVATABLE code=${code} strategy=${strategy}\n`);
      }
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${digest}\n`);
  } catch {
    process.stderr.write('REVIEW_MODEL_CATALOG_HASH_INPUT_INVALID\n');
    process.exitCode = 1;
  }
}

main();
