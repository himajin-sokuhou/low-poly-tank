-- ローポリ戦車 サーバー D1スキーマ
-- 適用: wrangler d1 execute tank-db --file=schema.sql （DEPLOY.md参照）

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,               -- ユーザーID（英数字と _ - 、3〜24文字）
  pass_hash TEXT NOT NULL,           -- PBKDF2-HMAC-SHA256 の結果（base64）
  salt TEXT NOT NULL,                -- ソルト（base64, 16バイト）
  iterations INTEGER NOT NULL,       -- PBKDF2反復回数
  recovery_hash TEXT,                -- 回復用コードのSHA-256（base64）。NULL=未発行/使用済み
  created_at INTEGER NOT NULL        -- epoch ms
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,       -- セッショントークンのSHA-256（base64）
  user_id TEXT NOT NULL,             -- users.id または guests.id（guest- で始まる）
  expires_at INTEGER NOT NULL        -- epoch ms
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- ゲスト（一時アカウント）。オンライン参加のみ可。クラウド保存・戦績・特典は不可
CREATE TABLE IF NOT EXISTS guests (
  id TEXT PRIMARY KEY,               -- guest-xxxxxx
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS saves (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  data TEXT NOT NULL,                -- クラウド保存JSON（自作戦車・車体/砲塔保存・設定・戦績）
  version INTEGER NOT NULL,          -- 楽観ロック用バージョン
  updated_at INTEGER NOT NULL        -- epoch ms
);

CREATE TABLE IF NOT EXISTS entitlements (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  premium INTEGER NOT NULL DEFAULT 0, -- 0=無料版 1=有料版
  slots_bonus5 INTEGER NOT NULL DEFAULT 0, -- 1=戦車保存枠+5（BOOTH特典コード等）
  source TEXT,                        -- 付与元（manual / stripe / booth 等）
  updated_at INTEGER NOT NULL
);

-- 特典コード（BOOTH販売用）。平文は保存せずSHA-256ハッシュのみ。1回限り有効
CREATE TABLE IF NOT EXISTS redeem_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,     -- 正規化コード（ハイフン除去・大文字）のSHA-256（base64）
  code_hint TEXT NOT NULL,            -- 末尾4文字（照合用）
  type TEXT NOT NULL,                 -- slots_bonus5
  batch TEXT,                         -- 発行バッチ名（booth-shared 等）
  shared INTEGER NOT NULL DEFAULT 0,  -- 1=共通コード（複数アカウント可、1アカウント1回まで）
  created_at INTEGER NOT NULL,
  used_by TEXT,                       -- ユニークコードの使用者ID（NULL=未使用。共通コードでは使わない）
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_redeem_codes_batch ON redeem_codes(batch);

-- 共通コードの引き換え記録（1アカウント1回までの判定と利用状況確認用）
CREATE TABLE IF NOT EXISTS code_redemptions (
  code_id INTEGER NOT NULL REFERENCES redeem_codes(id),
  user_id TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL,
  PRIMARY KEY (code_id, user_id)
);

-- オンライン対戦の戦績（アカウントのみ記録。ゲストは記録しない）
CREATE TABLE IF NOT EXISTS match_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL,                -- team / duel
  band INTEGER NOT NULL,             -- 重量帯 0〜8
  result TEXT NOT NULL,              -- win / lose
  detail TEXT,                       -- JSON（ラウンド数・勝数・車両名など）
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_match_results_user ON match_results(user_id, created_at DESC);

-- レート制限（ログイン試行・登録）。key = 種別:識別子ハッシュ、window_start から数える
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL      -- epoch ms
);

-- プリセット部品（プリセット作成ツールから登録し、ゲームの初心者モードで読み込む）
CREATE TABLE IF NOT EXISTS parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- full | hull | turret
  name TEXT NOT NULL,
  preset_json TEXT NOT NULL,         -- tank-preset-v1 JSON
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, kind, name)
);
