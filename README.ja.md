# Anti-Anti-Debug

有効化したサイトで、F12 / DevToolsショートカット / 右クリックのブロック、
`debugger` トラップ、コンソール改変といった anti-debug 対策を無効化する
Chrome拡張機能です。

[English README](README.md)

## 機能

保護は**デフォルトOFF**で、ポップアップからオリジン単位に有効化します。
対抗策ごとに個別ON/OFFできます。

- **F12 / DevToolsショートカット / 右クリック** — ページスクリプトより先に
  登録した capture フェーズのリスナが、保護対象キー（F12、
  Ctrl/Cmd+Shift+I/J/C/K、Ctrl/Cmd+U）と `contextmenu` をサイト側
  ハンドラに渡さず、ブラウザのデフォルト動作だけを残します。
- **テキスト選択 / コピー**（デフォルトOFF） — `selectstart`/`copy`/
  `cut`/`dragstart` ハンドラを止め、`user-select: text` を復元します。
- **コンソール改変** — 本来の `console` を、上書き試行を無視する
  アクセサでロックし、`console.clear()` を no-op 化します。コンソールへの
  `Object.defineProperty`/`freeze` 試行は例外を投げずに握り潰します。
- **`debugger` トラップ** — `Function`、`AsyncFunction`、
  `GeneratorFunction`、間接 `eval`、タイマー/rAFコールバックが動的生成
  するコードから `debugger` 文を除去します。除去処理は小さなスキャナで、
  文字列リテラル・コメント・テンプレートリテラル・正規表現リテラルは
  触りません。

- **DevTools検知** — `outerWidth`/`outerHeight` は内側サイズを返し
  （ドック型DevToolsの寸法比較対策）、検知プローブ用getter
  （`id`/`toString`等）を持つconsole引数は、本来のconsoleが整形する前に
  安全な代替物へ置換します。`HTMLIFrameElement` の
  `contentWindow`/`contentDocument` getterは、content scriptが届かなかった
  同一オリジンrealmを、ページコードが未パッチの `Function` を借りる前に
  パッチします。パッチ済み関数の `Function.prototype.toString` は
  `[native code]` を返します。

ポップアップには、そのサイトで迎撃したもの（コンソール上書き試行、
`Function("debugger")` 生成など）の件数も表示されます。

## 仕組み

有効化したオリジンに対して、service worker が MAIN world の content
script を `document_start` で動的登録し、ページスクリプトが動く前に
ページ自身の環境をパッチします。機能フラグは小さな `config/*.js` を
フックより前に登録して渡します（MAIN world では `chrome.storage` が
使えず、非同期取得ではページスクリプトに間に合わないため）。

拡張機能は**広いホスト権限を持ちません**。サイト有効化時にそのオリジン
だけの optional host permission を要求し、無効化時に返却します。
データがブラウザ外に出ることはありません。

## インストール

### リリースzipから

1. [Releases](https://github.com/nharu-0630/anti-anti-debug/releases) から
   `anti-anti-debug-vX.Y.Z.zip` をダウンロードして展開します。
2. `chrome://extensions` を開き、**デベロッパーモード**を有効化して
   **パッケージ化されていない拡張機能を読み込む**から展開先フォルダを
   選択します。

### ソースから

```sh
git clone https://github.com/nharu-0630/anti-anti-debug.git
```

クローンしたフォルダを上記手順で読み込んでください。

## 使い方

1. サイトを開き、拡張機能アイコンから**このサイトで有効化**をONにし、
   ホスト権限プロンプトを許可します。
2. ページを再読み込みします。変更は再読み込み後に反映されます。
3. サイトが壊れる場合は、対抗策を個別にOFFにするかサイト自体を無効化
   してください。どちらもポップアップからワンクリックです。

## 限界（正直な一覧）

- インライン／外部スクリプトに直書きされた `debugger` 文と直接 `eval` は
  content script からは書き換えられません。CDP（`chrome.debugger`）を
  使うモードを計画中です（[PLAN.md](PLAN.md)）。
- パッチは原理的に検知可能です（プロパティdescriptor、タイミング、
  スタックトレース）。パッチ済み関数の `Function.prototype.toString` は
  `[native code]` を返しますが、本気のサイトには見抜かれます。
- Worker内のトラップと、content scriptが実行できない
  sandboxed/opaque-originフレーム内のトラップは未対応です（計画中）。
- サーバー側検知、WASM内部、`chrome://` ページ、PDFビューアは対象外です。
- `debugger` を含むタイマーコールバックは無害化したソースから再構築
  するため、そのコールバックのクロージャは失われます。

## 開発

依存パッケージなし。テストには Node 20+ が必要です。

```sh
npm test          # unitテスト（sanitizer）
npm run test:e2e  # 実Chromiumでのe2e。必要なら CHROME_BIN を指定
```

e2eはヘッドレスChromium（Chrome for Testing / Chromium。ブランド版
Chromeは `--load-extension` 非対応）に拡張を読み込み、ローカルの
anti-debugテストページに対してポップアップUI経由で有効化し、各手口が
無効化されることと、無効化で元の挙動に戻ることをassertします。

## ロードマップ

[PLAN.md](PLAN.md) を参照してください。インライン `debugger` 用の任意
CDPモード、Workerトラップ、設定プロファイルを予定しています。

## ライセンス

[MIT](LICENSE)
