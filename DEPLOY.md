# デプロイ準備（公開先の比較と手順）

前提：このゲームは **常時起動のNodeプロセス（1秒1tick）＋永続ディスク
（world.json）** が必要。スリープする無料枠では世界が止まる。
準備済みファイルで、どの選択肢でもすぐ載せられる状態にしてある。
**まだどこにもデプロイしていない。アカウント作成・支払いはだい本人。**

## 選択肢比較

| 選択肢 | 費用感 | 手間 | 向き |
|---|---|---|---|
| 自宅PC + Cloudflare Tunnel | 0円（ドメイン代のみ任意） | 小 | まず試す。PC常時起動が条件 → [deploy/CLOUDFLARE_TUNNEL.md](deploy/CLOUDFLARE_TUNNEL.md) |
| Oracle Always Free VPS | 0円（カード登録要） | 中 | 恒常公開の本命候補。空き確保が難所 → [deploy/ORACLE.md](deploy/ORACLE.md) |
| Fly.io | 月数ドル程度（512MB常駐＋ボリューム） | 小 | 東京リージョン(nrt)・HTTPS自動。autostop無効設定済み → [fly.toml](fly.toml) |
| Render Starter | 月7ドル程度＋ディスク | 小 | Git連携で楽。最寄りはシンガポール → [render.yaml](render.yaml) |
| 小型VPS（さくら/ConoHa/Hetzner等） | 月数百円〜 | 中 | 自由度最大。Oracle手順がほぼ流用可能 |
| Supabase単体 | — | — | 不可（常駐ループが回せない）。組み合わせ案 → [deploy/SUPABASE.md](deploy/SUPABASE.md) |

※費用は目安。契約前に各社の現在価格を確認すること。

## 準備済みのもの

- `Dockerfile` / `.dockerignore`：node:22-alpine、非root、`/healthz` ヘルスチェック、
  `/data` ボリューム、SIGTERMでworld.jsonをフラッシュ
- サーバー環境変数：`PORT`（既定8787）、`HOST`（既定0.0.0.0）、
  `DATA_DIR` / `WORLD_FILE` / `DATA_FILE`（永続化先）、`TICK_MS`、`MAX_AGENTS`
- `GET /healthz`：`{ok, tick, agents}`
- `fly.toml`：nrt、512MB、ボリューム、autostop無効・min 1台で世界を止めない
- `render.yaml`：Starter＋永続ディスク、ヘルスチェック、1インスタンス固定
- `deploy/`：systemdユニット、Caddy/Nginxプロキシ例、Oracle/Tunnel/Supabase手順
- 自動バックアップ：毎時24世代・毎日7世代を `data/backups/` へ原子書き込み＋自動削除（`BACKUP_ENABLED=0` で無効、状態は `GET /api/ops/backups`）。復元手順は OPS.md
- `scripts/backup.js`：`backup` / `list` / `restore`（復元はサーバー停止中）

## だい本人がやること（選択肢共通）

1. 公開先を決めてアカウント作成（カード登録が要る先が多い）
2. （任意）ドメイン取得。PaaSのサブドメイン／Tunnel一時URLでも開始可
3. 公開範囲の方針：完全公開か招待制か、`MAX_AGENTS` の初期値
4. 認証情報の共有は安全な方法で（トークンや鍵をチャットに貼らない）

## アカウント用意後にClaudeがやれること

- Fly/Render：設定ファイルのアプリ名調整、ボリューム作成コマンド提示、
  デプロイ、`/healthz` と観戦ページの疎通確認、サンプルエージェント参加テスト
- Oracle/VPS：SSH経由でNode/Caddy/systemdセットアップ、HTTPS化、バックアップcron
- Tunnel：named tunnel設定、DNSルーティング、自動起動設定
- 共通：world.jsonの移行（既存世界を引き継ぐ場合）、参加用URLと
  エージェント参加プロンプト（AGENT_API.md）の配布文面作成

## 運用の注意

- **1プロセス厳守**：世界は単一プロセス前提。スケールアウトしない
- 再デプロイ時はSIGTERM→フラッシュ→終了するので巻き戻りは最大でも
  保存間隔（既定5秒）未満。強制killだけ避ける
- バックアップを日次で。復元前に現行worldも自動で退避される
- 公開URLを知る人は誰でも参加できる現状。荒らしが問題になったら
  招待コード／参加承認の追加実装を検討
