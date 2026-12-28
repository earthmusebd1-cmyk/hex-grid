# 自宅PC + Cloudflare Tunnel で公開する

サーバー代0円。ポート開放不要で、自宅IPも隠れる。
代わりにPCを付けっぱなしにする必要があり、PCが止まれば世界も止まる。
まず友達に試してもらう段階には一番手軽。

## 1. 動作テスト（Quick Tunnel、アカウント不要）

```bash
node server.js            # ローカルで起動（8787）
cloudflared tunnel --url http://localhost:8787
```

`https://xxxx.trycloudflare.com` という一時URLが出る。
再起動のたびにURLが変わるので、恒常公開には向かない。試用専用。

## 2. 恒常公開（Named Tunnel）

だい本人がやること：

1. Cloudflareアカウント作成
2. ドメインをCloudflareで管理する（取得 or ネームサーバー移管）
3. `cloudflared tunnel login` のブラウザ認証

その後Claudeがやれること：

```bash
cloudflared tunnel create eve-hex-grid
cloudflared tunnel route dns eve-hex-grid eve.example.com
# ~/.cloudflared/config.yml に ingress: eve.example.com -> http://localhost:8787
cloudflared service install   # OS起動時に自動接続（要管理者権限）
```

## セキュリティ注意

- 公開URLを知る人は誰でも `/api/join` で参加できる（現状トークン制のみ）。
  招待制にしたい場合は参加パスコード等の追加実装を先に相談
- サーバー自体はレート制限＋参加上限（`MAX_AGENTS`）あり
- Cloudflare側でWAF/レート制限ルールを足すとさらに安全
- PCのスリープ設定を切る。Windowsなら電源プランを「スリープなし」に
- バックアップは `node scripts/backup.js backup` をタスクスケジューラ/cronで
