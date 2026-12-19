# Field Atlas (Browser Field Guide)
# Field Atlas（ブラウザ版 現地撮影ガイド）

Standalone HTTPS Progressive Web App (PWA) for wild-bird photography field navigation.
野鳥撮影の現地移動・ポイント確認のための独立 HTTPS PWA（ブラウザ版現地ガイド）です。

- **Zero Server / サーバー不要:** Pure static HTML/CSS/JS hosted on GitHub Pages. No user accounts, no backend, no analytics.
  GitHub Pages 等で配信する純粋な静的 HTML/CSS/JS 構成です。アカウント・サーバー・解析ツールは一切ありません。
- **Privacy First / プライバシー優先:** All GPX tracks, photo pins, and photos are stored strictly inside your own device's browser (`IndexedDB` / `CacheStorage`). Nothing is ever uploaded.
  すべての GPX 軌跡・写真付きピン・写真は、ご自身の端末のブラウザ内（`IndexedDB` / `CacheStorage`）だけに保存され、外部へ送信されません。
- **Offline Ready / 圏外対応:** Add to iPhone Home Screen (`ホーム画面に追加`) via Safari over HTTPS. App shell and user-selected GSI map tiles are cached locally.
  HTTPS で開いて iPhone の「ホーム画面に追加」をしておくと、Service Worker により圏外でも起動・地図表示が可能です。

---

## Core Features / 主な 5 つの機能

1. **Current Location & Heading + GSI Tiles / 現在地と方角・地理院タイル**
   - Live GPS dot + accuracy circle, `方角をオン` compass permission button, Follow / Heading-Up toggle, 4 GSI layers (`std`, `pale`, `seamlessphoto`, `hillshademap`), and permanent attribution.
2. **Photo Pins / 写真付きのポイント**
   - 5 pin types (`shooting`, `bird`, `parking`, `trailhead`, `next_try`), tap-and-hold or current-GPS placement, drag-lock (`位置を直す` opt-in), in-page camera/photo picker, and JSON/GPX export for PC `Field_Atlas`.
   - Day folders in the `ピン` tab: photos, pins and GPX routes grouped by day. `👁` shows or hides a folder, a route or a single photo on the map without deleting it; folder and item choices are kept separately. A pin taken while a route was recorded goes with that route's day. Parking and trailhead pins stay in `いつも使う場所`. What guidance is using stays on the map until guidance ends.
   - 「ピン」タブは日ごとのフォルダ。写真・ピン・GPX のルートを日でまとめ、`👁` でフォルダごと・1 件ごとに地図へ出す・隠すを選ぶ（消えない。フォルダと 1 件ずつの選択は別に覚える）。ルートの記録中のピンはそのルートの日に入る。駐車と入口は「いつも使う場所」。案内に使っているものは、案内が終わるまで地図に出したまま。
3. **Follow Previous Track / 前の軌跡をたどる**
   - Load `.gpx` from iPhone Files (`ファイル`), view along-track progress & remaining distance, distance from track (`軌跡から ○ m`), off-track color alert, and remaining distance to a selected target pin.
4. **External Map Handoff / 外の地図への受け渡し**
   - 1-tap handoff to Apple Maps or Google Maps for driving navigation to `parking` / `trailhead` pins.
5. **Offline Map Cache / 圏外の地図**
   - Pre-cache a user-selected area & zoom range over home Wi-Fi with a storage cap and oldest-first eviction.

---

## GSI Tiles Notice / 地理院タイルの利用について

- Map tiles are loaded from the Geospatial Information Authority of Japan (`国土地理院`, [地理院タイル一覧](https://maps.gsi.go.jp/development/ichiran.html)).
- Realtime display with attribution is application-free. Before distributing the user-selected offline tile-caching feature widely, confirm with GSI whether pre-caching falls under Surveying Act approval.
- 地理院タイルは国土地理院サーバーから取得しています。リアルタイム表示は出典明示のみで申請不要ですが、事前キャッシュ機能を広く配布する場合は測量法上の承認要否を事前にご確認ください。

---

## Local Testing / ローカル動作確認

```powershell
# Serve over localhost (Service Worker & Geolocation work on localhost)
python -m http.server 8090
```
Open `http://localhost:8090/` in your browser.
