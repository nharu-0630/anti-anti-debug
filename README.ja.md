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

- **Workerトラップ** — `Worker`/`SharedWorker` コンストラクタをラップし、
  本来のスクリプトが `importScripts` / 動的 `import()` / インライン化した
  data URLで読み込まれる前に、ブートストラップがWorkerグローバル
  （Function/eval/タイマー/console、ネストWorker）をパッチします。
- **CDPモード**（タブ単位、ポップアップから開始） — content scriptでは
  書き換えられない、ページスクリプト直書きの `debugger` 文用です。
  `chrome.debugger` でアタッチし（Chromeのデバッグ中バナーが表示）、
  `debugger` 文によるpauseを自動resumeします（実測約2ms/回）。自分の
  ブレークポイントは維持されます。DevToolsで設定したブレークポイントは
  拡張側セッションからは見えないため、resume前にpause位置のソース行を
  確認しています。`debugger` 文と同一行のブレークポイントは区別できず
  resumeされます。CDPモードは、content scriptが届かない子ターゲット
  （sandboxed/opaque-origin iframe、dedicated/shared Worker、ページの
  Service Worker）にも自動アタッチし、同様にトラップを自動resumeします
  （flat sessions、Chrome 125+。それ以前はタブ本体のみ）。新規子
  ターゲットはデバッガ有効化まで保留されるため、初回スクリプト内の
  トラップが先にpauseすることはありません。

ポップアップには、そのサイトで迎撃したもの（コンソール上書き試行、
`Function("debugger")` 生成など）の件数も表示され、標準／フル／最小の
プリセットと設定ページへのリンクがあります。設定ページでは有効化済み
サイト一覧とサイト別トグル、新規サイトのデフォルト対抗策、JSON
エクスポート／インポート（インポート時は対象オリジンのホスト権限を
まとめて要求し、拒否されたものはスキップ）ができます。Chrome側で
サイトのホスト権限を取り消すと、そのサイトは自動で削除されます。

## 仕組み

有効化したオリジンに対して、service worker が MAIN world の content
script を `document_start` で動的登録し、ページスクリプトが動く前に
ページ自身の環境をパッチします。機能フラグは小さな `config/*.js` を
フックより前に登録して渡します（MAIN world では `chrome.storage` が
使えず、非同期取得ではページスクリプトに間に合わないため）。

拡張機能は**広いホスト権限を持ちません**。サイト有効化時にそのオリジン
だけの optional host permission を要求し、無効化時に返却します。
データがブラウザ外に出ることはありません。CDPモード用の `debugger`
権限は宣言しています（optionalにできないため）。インストール時にChromeが
表示しますが、アタッチ自体はポップアップで開始したときだけ行われます。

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
  content script からは書き換えられません。その場合はCDPモードを使って
  ください。CDPモードはタブごとに開始が必要で、有効中はChromeの
  デバッグ中バナーが表示されます。
- パッチは原理的に検知可能です（プロパティdescriptor、タイミング、
  スタックトレース）。パッチ済み関数の `Function.prototype.toString` は
  `[native code]` を返しますが、本気のサイトには見抜かれます。
- Service Workerとsandboxed/opaque-originフレーム内のトラップは、
  CDPモード有効中のみ対応します（content scriptが実行できないため）。
  子ターゲット対応にはChrome 125+が必要です。ラップしたWorkerの
  `location.href` はblob URLになり、`blob:` Workerを禁止するページCSPが
  あるとラップ済みWorkerがブロックされます。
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

[PLAN.md](PLAN.md) を参照してください。設定プロファイルとさらなる
堅牢化を予定しています。

## ライセンス

[MIT](LICENSE)
