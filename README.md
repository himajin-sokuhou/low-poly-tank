# ローポリ戦車

戦車を設計して撃ち合うブラウザゲーム。車体・砲塔の形、装甲、主砲、エンジンを調整してプリセットを作成し、対戦・占領戦で戦う。

- プレイ: https://himajin-sokuhou.com/tank/
- `index.html` がゲーム本体（単一ファイル）
- `server/` がオンライン対戦用サーバー（Cloudflare Workers + D1 + Durable Objects）
  - API仕様は `server/API.md`
