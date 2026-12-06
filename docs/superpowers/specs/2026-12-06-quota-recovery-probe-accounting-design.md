# OCR quota recovery probe accounting

日付: 2026-12-06

## 目的

同一workflow内でpoolごとの回復probe上限を正しく守り、probeを起動できなかった事前失敗で予算を失わないようにする。

## ゴール

- 認可・実行ファイル検証など起動前の失敗では、回復probeの予約と使用数を返却する。
- 起動済みprobeの失敗は、これまでどおり使用数に数える。
- cooldownを解除しても、同じpoolのworkflow内使用数を保持する。
- TTLが0以下なら下限へclampし、正の安全整数でない値は上限へclampする。

## 非ゴール / 制約

- probe予算、pool構成、認可条件、retry回数は変更しない。
- 公開診断や監査イベントの形式は変更しない。
- 本番コードの変更は対象2ファイルと、対応する既存テストに限定する。

## アプローチ

1. **予約の取消とpool単位の使用数保持（採用）**: 起動前に失敗したprobeだけ予約・使用数を返却し、cooldown状態とは独立して使用数を保持する。起動済みprobeの失敗は消費扱いを維持する。
2. probe使用数を起動時に遅延確定する: 起動箇所と状態遷移を広く変更するため、既存の予約フローを保つ案より変更範囲が大きく不採用。
3. TTL満了のたびに使用数をリセットする: workflow内の上限を越えてprobeを許すため不採用。

## 設計

- `createQuotaPoolState` はcooldown状態と回復probe使用数を分離し、`cancelRecoveryProbe`で起動前の予約だけを取り消せるようにする。
- `antigravity-host.mjs` は認可または実行ファイル検証に失敗してspawn前に終了する場合、予約を取り消す。spawn後の失敗では取り消さない。
- `clearPool` はcooldownを削除してもpool使用数を削除しない。後続のrate-limit観測と期限後の評価は、同じpool使用数を参照する。
- `resolvePoolTtlMs` は0以下を先に下限へclampし、残りの安全整数でない値を上限へclampする。

## 検証

- 認可拒否・実行ファイル検証失敗ではspawnされず、期限後のprobe枠が再利用可能であることをテストする。
- 起動済みprobe失敗は消費され、cooldown解除後に再度rate-limitを観測しても、上限到達後の期限満了probeが拒否されることをテストする。
- 0以下、安全整数でない負数、正の安全整数でない値のTTL境界をテストする。
