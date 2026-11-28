# oekaki3d で作業するときの約束

最初に docs/roadmap.md（マイルストーン、これまでの判断、未決事項）と README.md を読む。返答と文書は日本語。

## 確認
- `npm test`、`npm run typecheck`、`npm run check:browser`（Chromium、Firefox、WebKit がすべて MATCH）、`npm run check:app`。
- ブラウザが無ければ `npm install && npx playwright install-deps chromium firefox webkit && npx playwright install chromium firefox webkit`。
- テストは、壊したときに実際に失敗することを確かめてから信用する（境界を外したテストやタイミング依存のテストが過去に見つかった）。収束の検証には、検証が意味を持つことを示す陰性対照を付ける。

## 方針
- 環境の都合でプロジェクトの実装を変えない。環境側で解決する。
- コミットは main に直接 push する。ブランチは作らない。強制 push はしない。
- 同期方式の確定やスコープの変更は、ユーザーに判断を仰ぐ。区切りごとに、ユーザーに分かる言葉で報告する。

## 試作の公開
- claude.ai の Artifact https://claude.ai/artifact/11TrtebbKVU9C5qS1i7W5e。ユーザーはスマホ（iPhone 14 Pro）で触って確認する。
- 更新：`npm run build:artifact` で dist/oekaki3d.html を作り、この URL を read してから同じ URL に publish する。
- 端末で何かを計測・表示してユーザーに結果を送ってもらう機能には、結果をクリップボードにコピーするボタンを付ける（端末名と日時も含める）。
- パネルなど縦に伸びうる UI は、PC でもスマホでも画面からはみ出さずスクロールできるようにする。
