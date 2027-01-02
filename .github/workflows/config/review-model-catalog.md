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

   The helper prints no digest, and exits non-zero, when a strategy's preferred
   model is missing, not certified, or not of that strategy's tier (a `deep`
   model cannot serve `fast`: the strategy ceiling rejects it). It warns when the
   `deep` preferred model has no certified same-tier fallback in another quota
   pool. A routing run reports the same codes as
   `REVIEW_MODEL_CATALOG_WARNING` without changing how it resolves models. These
   checks do not replace certification, inventory, or revocation validation.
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

## Quota pool fallback

`.github/workflows/config/review-model-quota-pools.json` lists exact model IDs
that share a provider quota pool. Keep this mapping aligned with the model
catalog and supported agy inventory. It only suppresses attempts after a
rate-limit diagnostic; it does not authorize a model, extend the route's
fallback list, or imply that models in different pools are approved.

Models missing from the mapping are treated as separate, model-specific pools;
the host never infers membership from model-name substrings. Pool state exists
only for one review workflow and is not included in attempted-model audit
records for candidates that were skipped.

The cooldown defaults to 5 minutes and is bounded at 30 minutes. An optional
`OCR_QUOTA_POOL_TTL_MS` Repository Variable can shorten or extend it within that
bound. After expiry the host permits at most one
recovery probe per pool in that workflow; a validated response clears the
cooldown. The current structured agy diagnostic does not expose a trusted
`Retry-After` value, so the fixed bounded cooldown is used. Logs distinguish
attempted, skipped, marked, probed, and cleared pool events without recording
raw provider responses.

## Cloudflare AI Gateway BYOK routes

`scripts/review-api-routes.mjs` defines two API routes. Both are `pending` and
disabled; adding Gateway settings alone never selects them.

| Model ID | Execution | Quota pool (owner) |
| --- | --- | --- |
| `google-ai-studio/gemini-4-hydrogen` | compiled batch prompt, one native `generateContent` request | `google_ai_studio_free` (Google project) |
| `ollama-cloud/glm-5.3-flash` | pinned OpenCodeReview Native Mode through a loopback proxy | `ollama_cloud_pro` (Ollama Pro account) |

These IDs are separate from agy model IDs and never use agy certifications.
The Gateway ID, key alias, and model name do not create a separate quota.
Agent Compass and daily development may consume the same account pools, which
this workflow cannot observe until the provider returns 429.

An Owner must complete all of the following before a route can run:

1. Create a production Gateway with unified billing off, payload logging,
   cache, and automatic retry off, and the provider keys stored as BYOK. Run
   Tokens cannot verify these settings, so confirm them in the dashboard.
2. Set the Repository Variables `OCR_REVIEW_GATEWAY_ACCOUNT_ID` and
   `OCR_REVIEW_GATEWAY_ID`, and the secret `OCR_REVIEW_GATEWAY_RUN_TOKEN` (AI
   Gateway Run permission for that Gateway only). Provider keys are not needed.
3. Add a schema `"2"` certification to `review-certification-index.json`. It has
   the schema `"1"` keys, but two keys replace `cli_evidence_sha256`:
   `runtime_evidence_sha256` must equal `reviewApiRuntimeSha256(modelId)`, and
   `gateway_identity_sha256` must equal
   `reviewGatewayIdentitySha256(accountId, gatewayId)` for the Gateway confirmed
   in step 1. Never record the raw IDs. Changing the route, limits, OCR binary,
   or Gateway invalidates it. Unlike schema `"1"` in advisory routing, the
   period is enforced: the API Host sends nothing before `issued_at` or from
   `expires_at`, and refuses a review that completes after expiry. The hash
   identifies the Gateway; it does not prove its dashboard settings.
4. For the Google route, add each approved repository to
   `GOOGLE_FREE_TIER_REPOSITORIES`. Free-tier content may be used by the
   provider, and a public repository is not approval. An unapproved repository
   stops the review instead of falling back, so do not select this route in a
   catalog shared with unapproved repositories.
5. Update the catalog Variables as described above.

The routes run only for certified off-mode routing. Enforce, Shadow, legacy,
thread, Terminal, and CodeGraph Phase A runs reject them. The Ollama route also
rejects a batch that holds only part of a file, because Native Mode reviews
whole files. The GLM route is reserved for the owner-authorized canary below.

### One-run GLM Fast Review canary

The canary is disabled without `OCR_GLM_FAST_CANARY_JSON`. It uses the
protected `master` revision of `ocr-engine.yml` and a distinct
`open_code_review_glm_canary` dispatch by the authenticated GitHub repository
owner. The ordinary Worker trigger never selects GLM. Only an open, internal
PR in a repository owned by the same owner is eligible. The owner must
approve the exact base and head, the document diff and review rules for
external transfer, and verify that the diff contains no confidential or
personal information. The workflow separately enforces the existing
`allowlisted_docs_only` classification, one changed and reviewable file,
fewer than 100 changed lines, one whole-file batch, and no unresolved review
threads. A missing or inconsistent check stops the canary before inference.

1. Use a dedicated OCR production gateway with authenticated requests,
   `custom-ollama-cloud` (`https://ollama.com/v1/`), and the Ollama key in BYOK
   under `default`. Confirm **Require provider credentials**, Unified Billing
   and auto top-up off, no payload logging or response caching, no automatic retries,
   and no dynamic or multi-provider routing. Keep Ollama purchased credits at
   $0 and Auto-reload off; verify that the existing plan permits this
   automated use and that Session and Weekly usage have room. The gateway
   does not create an independent `ollama_cloud_pro` pool.
2. Follow the [API certification and Gateway settings](#cloudflare-ai-gateway-byok-routes)
   above for `OCR_REVIEW_GATEWAY_ACCOUNT_ID`, `OCR_REVIEW_GATEWAY_ID`, and the
   gateway-scoped `OCR_REVIEW_GATEWAY_RUN_TOKEN`. Calculate the final
   `gateway_identity_sha256` with `reviewGatewayIdentitySha256` from
   `scripts/review-api-host.mjs`, and `runtime_evidence_sha256` with
   `reviewApiRuntimeSha256('ollama-cloud/glm-5.3-flash')` from
   `scripts/review-api-routes.mjs`. The PoC Gateway digest cannot authorize a
   different Gateway. The capability dossier must identify the saved evidence,
   its limits, and the owner's Fast-only decision. Hash its actual bytes for
   `capability_evidence_sha256`. Use real UTC timestamps with milliseconds for
   `issued_at` and `expires_at`; prefer the earlier of seven days and the end of
   the approved canary. Use the SHA-256 of the schema `"2"` file's actual bytes
   in the schema `"1"` index entry `{path, sha256, approval_ref}`. The index
   path starts with `routing-evidence/` and the approval reference must be real.
   Do not reuse agy evidence as API evidence.
3. Register the certified GLM entry (`fast`, `allowed_fallbacks: []`) using
   the `sha256:`-prefixed certificate digest as `certification_reference`.
   Update the two Catalog Variables as a matching pair as described above.
   Keep both preferred IDs and all existing fallback lists unchanged.
   `off`, `REVIEW_MODEL_ROUTING_ENABLED=true`, `DECISION_LLM_ENABLED=false`,
   and `OCR_CODEGRAPH_PHASE_A_MODE=off` must already be in effect. The
   workflow derives a different Fast preference and Digest for this run only.
4. In **Settings → Secrets and variables → Actions → Variables**, set
   `OCR_GLM_FAST_CANARY_JSON` using the following fields. The values here are
   placeholders, including the IDs, and are not an approval. Use the GitHub
   repository's numeric ID, the PR's base and head SHAs from the authoritative
   GitHub PR API, the actual gateway and runtime digests, and a recorded Owner
   approval with a short UTC expiry (at most seven days ahead). Also calculate
   `review_rules_sha256` from the exact trusted
   `.github/workflows/config/markdown-review-rules.json` bytes at the protected
   workflow revision that will run. Do not hash a copy from the PR checkout.

   ```sh
   git show <protected-workflow-full-sha>:.github/workflows/config/markdown-review-rules.json \
     | sha256sum
   ```

   Use the resulting 64 lowercase hexadecimal characters (without the
   `sha256sum` filename) as `review_rules_sha256`. The workflow independently
   hashes the trusted file it passes to Native and denies a missing, malformed,
   or mismatched digest before the review host can start. Recalculate it if the
   protected workflow revision or rules file changes; keep the approved PR,
   head, base, Gateway, and run number unchanged when checking only this rule
   binding.

   ```json
   {
     "repository": "yohi/ocr-app",
     "repo_id": 123,
     "pr_number": 456,
     "head_sha": "<40 lowercase hexadecimal characters>",
     "base_sha": "<40 lowercase hexadecimal characters>",
     "run_number": 789,
     "model_id": "ollama-cloud/glm-5.3-flash",
     "runtime_sha256": "<64 lowercase hexadecimal characters>",
     "gateway_identity_sha256": "<64 lowercase hexadecimal characters>",
     "review_rules_sha256": "<64 lowercase hexadecimal characters>",
     "expires_at": "<UTC YYYY-MM-DDTHH:mm:ss.SSSZ>",
     "approval_ref": "OWNER-EXAMPLE",
     "data_transfer_approved": true,
     "max_requests": 12
   }
   ```

   The grant is tied to the next `run_number` of this **same workflow**. Read
   the most recent run for `ocr-engine.yml` just before approving that number:

   ```bash
   gh api 'repos/yohi/ocr-app/actions/workflows/ocr-engine.yml/runs?per_page=1' \
     --jq '.workflow_runs[0].run_number'
   ```

   Approve the returned number plus one. The owner then dispatches from their
   own GitHub identity, e.g. with `gh api --method POST
   repos/yohi/ocr-app/dispatches --input canary-dispatch.json`. Use the exact
   approved values in the request file:

   ```json
   {
     "event_type": "open_code_review_glm_canary",
     "client_payload": {
       "target_repo": "yohi/ocr-app",
       "head_repo": "yohi/ocr-app",
       "pr_number": 456,
       "commit_sha": "<approved head SHA>",
       "base_ref": "<authoritative PR base branch>"
     }
   }
   ```

   If a normal run or duplicate wins that number, a different dispatch cannot
   reuse it. GitHub retries keep the original run number but have a higher
   attempt; they are denied even if the first run sent nothing. Authorize a
   new number explicitly if the first run did not proceed and another run is
   justified.
5. Check the authorization, batch, Native API and routing audit records plus
   Gateway and Ollama dashboards. The only Native review invocation allows
   at most 12 sends including failures, with one in flight. Preview is local.
   A 429 stops the run; host and gateway retry, timeout recovery, fallback,
   Decision and thread resolution do not run for the canary. Stop if the
   approval or certification expires, the identity or scope differs, error
   or request limits are reached, quota pressure affects other users, there
   is a serious miss or unsafe finding, or any incremental cost is observed.

To roll back, remove the canary variable and stop any queued or running
canary (removal does not change its already loaded grant). Revoke the
dedicated Run token if an active run must be cut off. If removing GLM from
the catalog, restore both saved Catalog Variables together and leave
ordinary Fast and Deep routes in place. The canary cannot switch providers
on failure.

## Terminal Model（off + Decision）

`OCR_LLM_MODEL` は管理者が選択する最終救済モデルであり、通常の認定経路とは独立した
承認証跡を持つ。ただし、off + Decision のRun-bound routeにstrategy ceilingがある場合、
Terminalもその下限・上限内でcatalogに明示されたtierを持つ必要がある。tier不明、
未登録、または上限外のTerminalは試行しない。認定済みモデルは既存の認定経路を維持し、
独立Terminalは既存のRun-bound承認・失効検査を維持する。
上記の範囲内で、信頼済みCLIの現在の `models` 一覧に存在し、明示的な禁止・失効がない
Terminalを最終候補にできる。利用可能性を確認できない場合は候補から除外し、
通常のルーティングは維持する。
実際にレビューを実行できることや利用枠が残っていることを保証するものではない。

独立承認の証跡はRunner内の `ocr-routing/terminal-authorization.json` に保存され、
監査とアップロード前にRun、対象Repository、CLI SHAおよび最新の失効状態を照合する。
このモデルの成功は認定済みモデルの品質を証明しない。
`host_success_model` と `attempted_review_models` に実績を記録する一方、
独立Terminalが成功したレビューは `review_quality_measured=false` とする。

禁止・失効はカタログ内の suspended/revoked、既存認定の失効参照、または
保護された `routing-authorization.json` の revoked_refs に登録された独立参照
`OWNER-TERMINAL-MODEL-<モデルIDのSHA-256を大文字16進で表記>` で判定する。
Variablesの変更者は既存の信頼済みモデル構成管理者に限定する。
Shadow、Enforce、通常のLegacy経路にはこの例外を適用しない。

## LLM用カタログ生成プロンプト

以下のプロンプトをChatGPT、Claude、Geminiまたはリポジトリにアクセスできる
AIエージェントに渡し、末尾に今回のモデル構成変更要望を追記する。
実際の適用はHuman Ownerが承認した後に行う。

### コピー用プロンプト

~~~text
あなたは yohi/ocr-app のReview Model Catalog生成支援エージェントです。
Human Ownerの指定を基に、OCR_REVIEW_MODEL_CATALOG_JSON と
OCR_REVIEW_MODEL_CATALOG_SHA256 の候補を生成してください。

1. 最新masterの .github/workflows/config/review-model-catalog.schema.json、
   review-model-catalog.md、review-certification-index.json、routing-evidence/、
   scripts/validate-review-model-catalog.mjs、scripts/hash-review-model-catalog.mjs
   を確認してください（scriptsは .github/workflows/scripts/ 配下）。
   実際のRepository Variableを読み取れる場合はそれを基準とします。
   チェックイン済みJSONを本番現在値と仮定しないでください。
   不足する場合は現行JSON、CLIモデル一覧、優先順位をOwnerに確認してください。
2. モデルID、CLIでの利用可否、推論・コードレビュー適性、速度、利用枠、
   Preview/廃止状態、共有制限を確認し、fast/deepに適した優先順位を提案してください。
   最新のモデル情報は公式情報を優先し、実測・推測・Certificationを区別してください。
   fastは低～中リスク・効率重視、deepは認証、セキュリティ、設計、インフラなど
   複雑なレビューを想定します。ただしTierは既存認定と一致させてください。
   strategies.fastの preferred_model_id はfast tier、deepはdeep tierに限ります。
   deepには別Quota Pool（review-model-quota-pools.json）の認定済みdeep Fallbackを含めてください。
3. schema_versionは"1"、unknown_risk_strategyは"deep"。
   catalog_versionは現行値を維持し、全モデルと一致させてください。
   modelsには model_id, capability_tier, certification_status,
   certification_reference, allowed_fallbacks, catalog_version のみを設定。
   strategies.fast/deepには preferred_model_id を設定。
   ID重複、存在しない参照、自己参照、循環、重複Fallback、deepからfastへの
   Tier低下を禁止。Fallback順序は配列順。JSONはUTF-8 48KiB以内。
   現行Schemaの制約を優先してください。
4. certifiedは真正な既存証拠・Index・CLI Inventory・失効状態を確認した場合のみ。
   既存Referenceを正確に転記し、SHA、証拠、承認を捏造しないでください。
   pending/suspended/revokedはreference=nullで、実行対象へ追加しないでください。
   未認定モデルは必要なら別途候補として報告し、無断で認定しないでください。
   PreferredとFallbackは運用モードのValidatorを満たすモデルに限定してください。
   既存認定が不足している場合は実行可能な構成を作れない旨を報告してください。
5. OCR_LLM_MODELは別管理のTerminal Modelです。Terminalのためだけに
   動的Catalogへモデルを登録したり認定を捏造したりしないでください。
   独立承認が未導入の環境では現行の承認要件を説明してください。
6. 生成したJSONを一時ファイルに保存し、リポジトリルートから
   node .github/workflows/scripts/hash-review-model-catalog.mjs review-model-catalog.json
   でCanonical Digestを実際に計算してください。
   通常のsha256sumやLLMによる推測を禁止。実行不可の場合はNOT_COMPUTED。
   利用可能な環境ではSchema、意味的制約、実行資格を既存Validatorで検証してください。
7. 出力は、推奨構成、現行設定との差分、完全なJSON（コメント・仮値なし）、
   実計算したDigest、Terminal設定案、検証済み/未検証、Ownerの最小操作。
   不足情報があれば実行可能と称さないでください。
   JSONとDigestの両方を一致させてから適用することを説明してください。
8. リポジトリ・Variables・認定証拠の更新、Workflow起動、実モデルへのPRデータ送信、
   次のTaskの自動開始は禁止。JSONと検証結果の提示で停止してください。

今回の変更要望：
【ここにモデル一覧、利用可能モデル、優先順位、運用方針を記載】
~~~
