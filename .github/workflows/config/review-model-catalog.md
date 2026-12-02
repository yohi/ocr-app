# Review model catalog Variables

The routing workflow reads its review-model catalog from two **Repository
Variables** on the repository that owns the workflow:

- `OCR_REVIEW_MODEL_CATALOG_JSON` — the complete catalog JSON.
- `OCR_REVIEW_MODEL_CATALOG_SHA256` — the canonical digest for that JSON.

Variable editors are model-configuration administrators: changing these values
can change the preferred review model and its fallback order without a workflow
commit. Do not put credentials, tokens, or other secrets in the catalog.

## Updating the catalog

1. Prepare and validate the catalog JSON. Only entries whose
   `certification_status` is `certified` are eligible to run. `pending`,
   `suspended`, and `revoked` entries must have a `null`
   `certification_reference` and cannot be selected.
2. Generate the digest with the repository's helper:

   ```sh
   node .github/workflows/scripts/hash-review-model-catalog.mjs path/to/review-model-catalog.json
   ```

   The command prints `sha256:<64 lowercase hex characters>`. It sorts object
   keys recursively, preserves array order, and hashes compact UTF-8 JSON; JSON
   whitespace and a trailing newline do not affect the digest. The catalog is
   limited to 48 KiB when encoded as UTF-8.
3. Update both Repository Variables to the matching JSON and digest. Do not
   start a routing run until both values have been updated; a missing or
   mismatched pair fails closed. Routing-enabled and off-plus-Decision runs do
   not fall back to the checked-in catalog. Plain legacy off mode can continue
   without a trusted catalog, but the Summary will show `未確認`.

Keep `catalog_version` stable for priority, fallback, and retirement-only
changes. A new model still requires the existing independent certification
evidence, approval, and CLI inventory; declaring it `certified` in a Variable
is not sufficient to authorize execution.

The checked-in `review-model-catalog.json` is retained as a fixture/bootstrap
source, not a production fallback. Authorized routing audit artifacts include
the exact normalized catalog snapshot used by that run and retain it for 30
days.
