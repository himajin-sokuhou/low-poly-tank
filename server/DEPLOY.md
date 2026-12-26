# デプロイ手順（サイト運営チャット担当）

対象: `tank-api` Worker（アカウント・クラウド保存・オンライン対戦中継）
前提: Cloudflare アカウントと wrangler が使えること。作業ディレクトリは `~/workspace/low-poly-tank/server/`。

## 手順

1. **D1を作成**
   ```
   wrangler d1 create tank-db
   ```
   出力された `database_id` を `wrangler.toml` の `REPLACE_WITH_D1_ID` に書く。

2. **スキーマ適用**
   ```
   wrangler d1 execute tank-db --remote --file=schema.sql
   ```

3. **管理シークレット設定**（特典付与用。ランダムな長い文字列）
   ```
   wrangler secret put ADMIN_SECRET
   ```

4. **Workerデプロイ**
   ```
   wrangler deploy
   ```
   - Durable Objects（Room / Lobby）のマイグレーションは `wrangler.toml` の `[[migrations]]` で自動適用される。
   - `wrangler pages functions build` を使う場合の作法（AGENTS.md）: プロジェクト内ではなく /tmp から絶対パスでビルドし、出力に新コードのマーカーがあることを確認してから配置する。本Workerは通常の `wrangler deploy` でよい。

5. **動作確認**
   ```
   curl https://<デプロイ先>/api/health
   curl -X POST https://<デプロイ先>/api/guest
   curl -X POST https://<デプロイ先>/api/register -H 'Content-Type: application/json' -d '{"id":"testuser","password":"testpass123"}'
   ```
   登録で返る `recoveryCode` はテスト用に控える（本番ユーザーのコードはクライアントが表示する）。

6. **クライアントへ反映**
   - ゲームクライアントのAPIベースURLをデプロイ先に設定する（API.md のベースURL）。
   - `wrangler.toml` の `ALLOWED_ORIGINS` をゲーム配信オリジン（himajin-sokuhou.com）に合わせる。独自ドメインを使う場合は Workers Routes で `tank-api.himajin-sokuhou.com` 等を割り当てる。

## 注意

- パスワード・トークンはサーバーにハッシュのみ保存される。D1の中身を公開・共有しない。
- 課金開始時は、特典付与を決済Webhookへ置き換える（現行の `/api/admin/entitlement` は手動付与用）。それまでは全員無料版。
- ログ確認: `wrangler tail tank-api`。
