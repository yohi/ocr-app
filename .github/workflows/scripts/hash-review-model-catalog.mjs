import { readFileSync } from 'node:fs';
import { reviewModelCatalogSha256 } from './review-model-catalog-metadata.mjs';

function main() {
  const [file, ...extraArgs] = process.argv.slice(2);
  if (!file || extraArgs.length > 0) {
    process.stderr.write('usage: node hash-review-model-catalog.mjs <catalog.json>\n');
    process.exitCode = 2;
    return;
  }

  try {
    const catalog = JSON.parse(readFileSync(file, 'utf8'));
    process.stdout.write(`${reviewModelCatalogSha256(catalog)}\n`);
  } catch {
    process.stderr.write('REVIEW_MODEL_CATALOG_HASH_INPUT_INVALID\n');
    process.exitCode = 1;
  }
}

main();
