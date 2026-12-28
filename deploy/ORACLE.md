# Oracle Cloud Always Free VPS で動かす

無料枠のVMにNodeを常駐させる構成。費用は基本0円だが、
**アカウント作成時にクレジットカード登録が必要**で、無料枠インスタンスは
リージョンによって空きが無いことがある（作成エラーが続く場合は時間帯や
リージョンを変えて再試行）。スペックはこのゲームには十分すぎる。

## だい本人がやること

1. Oracle Cloudアカウント作成（カード登録・本人確認）
2. VM作成：Ubuntu 24.04、Always Free対象シェイプ、SSH鍵登録
3. （任意）ドメイン取得とDNS AレコードをVMの公開IPへ向ける
4. セキュリティリスト／NSGで 80・443 のみ開放（8787は開けない）

## その後Claudeがやれること（SSHアクセスをもらえれば）

```bash
# Node 22 + Caddy インストール後
sudo useradd -r -m -d /var/lib/eve-hex-grid eve
sudo mkdir -p /opt/eve-online-server /var/lib/eve-hex-grid
sudo chown eve:eve /var/lib/eve-hex-grid
# プロジェクトを /opt/eve-online-server へ配置（git clone or rsync）
sudo cp deploy/eve-hex-grid.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now eve-hex-grid
curl -s http://127.0.0.1:8787/healthz
```

HTTPSは [Caddyfile.example](Caddyfile.example)（自動証明書）か
[nginx.example.conf](nginx.example.conf) + certbot。
サーバーは `HOST=127.0.0.1` で待ち受けるので、外からはプロキシ経由のみ。

## 運用メモ

- 更新：コード差し替え → `sudo systemctl restart eve-hex-grid`
  （SIGTERMでworld.jsonをフラッシュしてから終了するので巻き戻りなし）
- バックアップ：`DATA_DIR=/var/lib/eve-hex-grid node scripts/backup.js backup`
  をcronで毎日。復元はサービス停止中に `restore`
- OS更新・再起動後も systemd が自動で世界を再開する
- 無料枠の条件は変わることがある。作成時にAlways Free表示を必ず確認
