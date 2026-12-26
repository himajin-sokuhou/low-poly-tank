# ローポリ戦車 サーバーAPI仕様

ベースURL: `https://<tank-apiのドメイン>`（デプロイ後に確定。例 `https://tank-api.himajin-sokuhou.com`）
共通: JSON。成功時は `{ "ok": true, ... }`、失敗時は `{ "ok": false, "error": "<コード>", "message": "<表示文>" }`。
認証: `Authorization: Bearer <token>`。WebSocket接続時はヘッダが付けられない場合に限り `?token=<token>` も可。

## 0. ゲストモード（登録なしで遊ぶ）

- オフライン全モード（箱庭・射撃場・設計・ミッション・杯）はサーバー不要で遊べる。保存は端末内（localStorage）。
- オンライン対戦もゲスト参加できる。ゲストは一時トークン方式:

```
POST /api/guest
→ 201 { ok:true, userId:"guest-xxxxxx", guest:true, token:"...", expiresAt: 1234567890000 }
```

- ゲストトークンの有効期限は7日。期限切れ・端末変更時は再発行してよい（ゲスト名は変わる）。
- ゲストで使えるもの: 部屋作成/参加、ランダムマッチング、対戦中継。
- ゲストで使えないもの（403 `guest_not_allowed`）: クラウド保存、戦績記録、有料特典。
- **後から登録した場合の引き継ぎ**: 登録（`POST /api/register`）の直後に、端末内保存データを `PUT /api/cloud`（`baseVersion: 0`）でアップロードすればアカウントへ引き継げる。サーバーに既存データがある場合（409）は、クライアントが「端末のデータで上書き / サーバーのデータを使う」を選ばせる。

## 1. アカウント

### 登録
```
POST /api/register
{ "id": "katsumi", "password": "........" }
→ 201 { ok:true, userId, token, expiresAt, recoveryCode:"ABCD1234EFGH5678" }
```
- ID: 英数字と `_` `-`、3〜24文字。パスワード8〜128文字。
- `recoveryCode` はこの時だけ返る。クライアントは「パスワードを忘れるとこのコードがないと復旧できない」と明示して控えさせること。
- エラー: `bad_id` / `bad_password` / `id_taken`(409) / `rate_limited`(429)

### ログイン
```
POST /api/login
{ "id": "katsumi", "password": "........" }
→ 200 { ok:true, userId, token, expiresAt }
```
- トークン有効期限30日。クライアントは localStorage に保存し、起動時に `GET /api/me` で有効性を確認する。

### ログアウト / 自分の情報
```
POST /api/logout            → { ok:true }（トークン失効）
GET  /api/me                → { ok:true, userId, guest:false, premium:false }
```

### パスワード再設定（回復用コード）
```
POST /api/reset-password
{ "id": "katsumi", "recoveryCode": "ABCD1234EFGH5678", "newPassword": "........" }
→ 200 { ok:true, userId, token, expiresAt, recoveryCode:"<新しいコード>" }
```
- 成功すると旧セッションは全て失効し、回復用コードも新しくなる。

## 2. クラウド保存（アカウント必須）

保存データの形（クライアントの localStorage と同じ構造）:
```json
{
  "tanks":   [ { "name": "...", "design": { "...tank-preset-v1互換..." } } ],
  "hulls":   [ { "name": "...", "data": { } } ],
  "turrets": [ { "name": "...", "data": { } } ],
  "settings": { "buttons": {}, "battle": {}, "difficulty": "easy" },
  "records":  { "missions": {}, "trophies": [], "kills": 0 }
}
```

```
GET /api/cloud
→ 200 { ok:true, data: {...} | null, version: 3, updatedAt: 123... }

PUT /api/cloud
{ "data": {...}, "baseVersion": 3 }
→ 200 { ok:true, version: 4, updatedAt: 123... }
→ 409 { ok:false, error:"conflict", version: 5 }   // 他端末が先に更新。再取得してから再送
→ 403 { ok:false, error:"slot_limit" }              // 保存枠超過（無料: 戦車3枠、車体/砲塔個別保存は有料のみ）
```

同期の手順（クライアント実装）:
1. 起動時: `GET /api/cloud` → ローカルの `version` と比較し、新しい方を採用。
2. 変更時: デバウンス（例: 2秒）して `PUT`（手元の `version` を `baseVersion` に）。
3. 409 の場合: 再取得し、既定は「新しい方を採用」。ユーザーの編集中データが消える場合は確認を出す。

## 3. 有料特典（アカウント必須）

```
GET /api/entitlement
→ 200 { ok:true, premium: false, slotsBonus5: false, guest: false, limits: { tanks: 3, hulls: 0, turrets: 0 } }
```
- 特典判定はサーバーが正。クライアント側のテストコード解錠は廃止し、この結果で特典（保存枠20、車体・砲塔個別保存、ミッション全開放など）を有効化する。
- `limits` が現在の保存枠。無料 `tanks:3` / 特典 `slots_bonus5` で `tanks:8` / 有料 `premium` で `tanks:20, hulls:20, turrets:20`。`GET /api/me` にも同じ `slotsBonus5` と `limits` が入る。
- 課金開始までは全員 `premium:false`。

### 特典コード引き換え（BOOTH販売用）

```
POST /api/redeem
{ "code": "TANK-XXXX-XXXX-XXXX" }
→ 200 { ok:true, type:"slots_bonus5", slotsBonus5:true, premium:false, limits:{ tanks:8, hulls:0, turrets:0 } }
```
- BOOTH販売用は共通コード1個（全購入者共通）。複数アカウントで引き換え可能だが、1アカウント1回まで。入力は小文字・ハイフンなしでも可（サーバーで正規化）。
- 形式不正・存在しないコード → 400 `invalid_code`。特典を既に持っている／引き換え済み → 409 `already_owned`。ユニークコード（管理APIで発行可能）の使用済み → 409 `code_used`。
- 試行は1時間10回まで（`rate_limited`）。
- コード発行・使用状況確認は管理API（`X-Admin-Secret` ヘッダ必須）: `POST /api/admin/codes { count, type:"slots_bonus5", batch, shared }` → 平文コード一覧（この応答でのみ返す。DBにはハッシュのみ保存。`shared:true` で共通コード1個）。`GET /api/admin/codes?batch=xxx` → 件数と使用状況（共通コードは `redemptions` に引き換えアカウント数）。

## 4. 戦績（アカウント必須）

```
GET /api/records
→ 200 { ok:true, records: [ { mode:"duel", band:1, result:"win", detail:"{...}", created_at:123... } ] }
```
- オンライン対戦（チーム戦・1対1）の結果はサーバーが決着時に自動記録する。クライアントからの送信は不要。
- `detail` は JSON文字列（ラウンド数、勝数、車両名）。

## 5. 部屋（コード式対戦）

### 部屋作成
```
POST /api/rooms
{ "mode": "team", "band": 1, "bandFree": false }
→ 201 { ok:true, code:"ABC234", mode:"team", band:1, bandFree:false }
```
- `mode`: `"team"`（チーム戦、最大7対7）/ `"duel"`（1対1三回勝負）。
- `band`: 重量帯0〜8（10t刻み）。`bandFree:true` なら帯自由。`band` 省略時は `vehicle.weight` から算出。

### 部屋一覧
```
GET /api/rooms?band=1&mode=team
→ 200 { ok:true, rooms: [ { code, mode, band, bandFree, players, capacity, hostName } ] }
```

### 部屋情報 / 接続
```
GET /api/rooms/<code>                 → { ok:true, room: {...} }
WS  /api/rooms/<code>/ws?token=...    → 対戦接続（下記メッセージ仕様）
```

## 6. 対戦WebSocketメッセージ

接続直後にサーバーから:
```json
{ "t":"welcome", "you":"p1-katsumi", "room": { "code":"ABC234", "mode":"team", "band":1, "hostId":"katsumi", "started":false,
  "players":[ { "playerId":"p1-katsumi", "userId":"katsumi", "name":"katsumi", "team":0, "ai":false, "vehicle":null, "connected":true } ],
  "wins":{}, "round":0 },
  "snapshots": { "p2-...": { "x":0,"y":0,"z":0,"yaw":0,"turretYaw":0,"gunPitch":0,"speed":0,"hp":100,"alive":true } } }
```

クライアント → サーバー:
| t | 内容 | 備考 |
|---|---|---|
| `vehicle` | `{ vehicle:{ name, weight, reloadMs, design } }` | 出撃車両の申告。開始前のみ。帯が合わないと `band_mismatch` |
| `ready` | `{ ready:true }` | 準備完了 |
| `start` | `{}` | 部屋主のみ。全員の車両申告が済んでいること |
| `state` | `{ state:{ x,y,z,yaw,turretYaw,gunPitch,speed,hp,alive }, playerId? }` | 自車状態。100ms間隔目安。AI車両はホストが `playerId` 付きで送る |
| `fire` | `{ seq, origin:{x,y,z}, dir:{x,y,z}, shell:"AP" }` | 発射。装填間隔未満はサーバーが破棄 |
| `hit` | `{ target, damage, penetrated, seq }` | 射手が計算した命中結果 |
| `hp` | `{ hp, by, playerId? }` | 被弾者（AIはホスト）がHP確定。0以下で撃破として進行 |
| `chat` | `{ text }` | 120文字まで |
| `leave` | `{}` | 退出 |

サーバー → クライアント:
| t | 内容 |
|---|---|
| `welcome` | 自分の `playerId`、部屋情報、最新スナップショット |
| `room` | 部屋情報の更新（入退室・車両・準備） |
| `start` | 対戦開始。初期配置はクライアントが既存チーム戦配置（向かい合う2列・200m）で再現する |
| `state` / `fire` / `hit` / `hp` / `chat` | 他プレイヤー分の中継（送信者には返らない） |
| `kill` | `{ target, by, round }` 撃破 |
| `round_start` | `{ round, wins }` 次ラウンド開始（duel） |
| `round_end` | `{ round, winner, wins, matchWinner }` ラウンド決着（duel） |
| `match_end` | `{ mode, winner, winTeam, wins, rounds }` 対戦終了 |
| `error` | `{ error, message }` |

進行ルール:
- **チーム戦**: 撃破車両は復活なし。片チーム全滅で `match_end`（`winTeam`）。
- **1対1三回勝負（duel）**: 各ラウンドは撃破で1勝。先に2勝した方が勝ち（2連勝で決着、最大3戦）。ラウンドごとに初期配置へ戻す（`round_start`）。決着で `match_end`（`winner`）。
- 切断: 対戦中は60秒以内の再接続で同じ席に戻れる（`welcome` のスナップショットで復帰）。戻らなければ撃破扱い。
- 同期: 受信した `state` は補間して表示する。命中判定は射手が計算し、被弾者が `hp` で確定する簡易方式。

## 7. ランダムマッチング

```
WS /api/match/ws?token=...
```

クライアント → サーバー:
```json
{ "t":"join", "mode":"team", "band":1,
  "vehicle":{ "name":"戦車A", "weight":16.2, "reloadMs":2500, "design": { } } }
{ "t":"cancel" }
```

サーバー → クライアント:
| t | 内容 |
|---|---|
| `hello` | 接続完了 |
| `queued` | `{ mode, band, waiting, deadline }` キュー参加。`deadline` はAI補充開始の時刻（epoch ms） |
| `waiting` | `{ waiting, deadline }` 待機人数の更新 |
| `matched` | `{ code, mode, band, you, host, aiCount, roster:[{playerId,name,team,ai}] }` 成立。`code` の部屋へWS接続する |
| `cancelled` | キャンセル完了 |
| `error` | `{ error, message }`（帯不一致など） |

成立ルール:
- 重量帯×形式ごとにキューを持つ。車両の帯と申告帯が一致しないと参加できない。
- **team**: 6人で3対3、10人で5対5、14人で7対7が即成立。最初の参加から25秒（`MATCH_WAIT_SEC`）経っても足りなければ、集まった人数に合わせてAI車両を補充して3対3で開始する（1人だけでも開始）。
- **duel**: 2人で即成立。25秒待って1人ならAI相手に開始する。
- AI車両は部屋主（先頭の人間）のクライアントがシミュレーションし、`state`/`hp` をAIの `playerId` 付きで送る。AIの車両は帯に合う既定車両（帯プリセット）をクライアントが生成する。
- 成立後は通常の部屋と同じ流れ（`vehicle` 申告済み・`ready` 済みとして扱う。部屋主が `start` を送るか、クライアントが自動で開始してよい）。

## 8. エラーコード一覧

| コード | HTTP | 意味 |
|---|---|---|
| `bad_request` / `bad_id` / `bad_password` / `bad_band` | 400 | 入力不正 |
| `unauthorized` / `bad_credentials` / `bad_recovery` | 401 | 認証失敗 |
| `guest_not_allowed` | 403 | ゲストでは使えない機能 |
| `slot_limit` | 403 | 保存枠超過 |
| `not_found` | 404 | 部屋などが存在しない |
| `id_taken` / `conflict` | 409 | ID重複 / 保存の競合 |
| `invalid_code` | 400 | 特典コードの形式不正・存在しない |
| `code_used` / `already_owned` | 409 | コード使用済み / 特典を既に保有 |
| `rate_limited` | 429 | 試行回数超過 |
| `band_mismatch` | WS | 車両の重量帯が部屋/キューと合わない |

## プリセット部品（2026-12-19追加）

プリセット作成ツールで作った部品を登録し、ゲームの初心者モードが読み込む。

### POST /api/parts（要ログイン、アカウントのみ。ゲストは403）
- body: `{ kind: "full"|"hull"|"turret", name: string(1〜64文字), preset: tank-preset-v1 JSONオブジェクト }`
- preset は `format="tank-preset-v1"` 必須、JSON化後256KBまで。不正は400（bad_kind / bad_name / bad_preset / preset_too_large）
- 同じアカウント＋kind＋name は上書き更新。1アカウント200件まで。レート制限 30回/時
- 応答: `{ ok, id, kind, name, updated, updated_at }`

### GET /api/parts（要ログイン、アカウントのみ）
- 自分の部品一覧: `{ ok, parts: [{ id, kind, name, preset, updated_at }] }`

### DELETE /api/parts/:id（要ログイン、本人のみ）
- 成功 `{ ok: true }`、他人の部品・存在しないidは404

### GET /api/official-parts（公開・認証不要）
- オーナーアカウント（環境変数 OWNER_ACCOUNT_ID、現在 sheng-12）の部品を返す
- 応答: `{ ok, parts: [{ kind, name, preset, updated_at }] }`（未設定時は空配列）
- CORS: himajin-sokuhou.com / muse.ai 許可済み
