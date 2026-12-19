# Anti-Anti-Debug Chrome拡張 計画

作成: 2026-12-19
状態: Phase 1（MVP）v0.1.0、Phase 2（検知回避）v0.2.0、
Phase 3（CDPモード＋Worker）v0.3.0、Phase 4（設定ページ・プリセット・
import/export・権限失効時の自動解除・パッケージング）v0.4.0 として
GitHub公開済み。CIワークフロー（unit + e2e、Chrome for Testing）も
push済み。Phase 5（CDP子ターゲット対応: sandboxed/opaqueフレーム・
Service Worker・Workerの自動アタッチ＋自動resume、Chrome 125+、
minimum_chrome_versionは111のまま劣化許容）v0.5.0として公開済み。
実測: sandboxトラップ302.9ms→1.5ms、SWトラップ302.0ms→1.4ms
（外部CDPクライアント共存下、e2e 62/62）。
動的生成sandboxed iframeの初回スクリプト内トラップも検証済み
（2026-12-19）: 外部クライアントを実DevTools相当
（waitForDebuggerOnStart: true＋Debugger.enable＋解放、pauseは300ms保持）
に寄せ、両クライアント接続後に生成する試行を15回実施し全て100ms未満
（大半0.0〜0.1ms＝拡張側が先に解放し外部pause自体が発生しない。
外部pauseが観測された1回も3.2msでresume）。実DevToolsフロントエンド
そのものではないが、プロトコル手順は等価。e2e 63/63。

Phase 3のPoC結果と実装:
- CDP自動resume: インライン `debugger` のpauseを約2msでresume
  （ソース行確認＋キャッシュ後）。時刻計測型検知の閾値（100ms前後）には
  十分収まる。
- `setSkipAllPauses` / `setBlackboxPatterns` は自セッションにしか効かず、
  DevTools側のpauseは止められないことを実測で確認し、不採用。
  DevToolsを閉じていれば `debugger` は元々pauseしないため無意味。
- DevToolsで設定したブレークポイントは拡張セッションの
  hitBreakpointsに見えない。pause位置のソース行が `debugger` 文か
  確認してからresumeすることで、他行のブレークポイントを維持。
  同一行のブレークポイントは区別できずresumeされる（限界として明記）。
- 外部CDPクライアント（DevTools相当）と拡張の同時アタッチは共存可能。
- Worker: Worker/SharedWorkerコンストラクタをラップし、ブートストラップ
  前置＋importScripts/動的import/data URLインラインで本来のスクリプトを
  読む。ネストWorker、相対importScripts解決、BroadcastChannel経由の
  検知カウントに対応。sanitize関数は自己完結化してソース埋め込み可能にした。
- e2e 50/50通過（Chrome for Testing 159）。

Phase 2で実装したもの:
- detectガード（デフォルトON、個別トグル）: outerWidth/outerHeight偽装、
  console引数の検知プローブgetter無害化、HTMLIFrameElement
  contentWindow/contentDocument getter経由のrealmパッチ。
- 実測: about:blank/srcdoc/blob iframeにはcontent script自体が注入される
  ため、getterパッチは多層防御（届かなかったrealm用）。
- hookをrealm単位（installGuards(win)）に再構成し、iframe realmにも
  同じガード一式を適用できるようにした。
- e2e 35/35通過（Chrome for Testing 159）。

MVPで確定した事項:
- 配布形態: GitHub公開（MIT）。リリースzipを添付。
- ホスト権限は `<all_urls>` ではなく、オリジン単位の
  optional host permission（有効化時に要求、無効化時に返却）。
- デフォルトモード: standard（consoleロックあり）。選択/コピーガードのみ
  デフォルトOFF。
- e2eで実証済み: MAIN world document_start フック、captureシールド、
  consoleロック、Function/eval/timer の debugger 除去、検知カウント、
  無効化で元に戻ること（Chrome for Testing 159）。

## 目的

サイト側の anti-debug 対策（F12ブロック、右クリック禁止、`debugger` トラップ、
コンソール潰し、DevTools検知）を無効化し、DevTools / コンソール / 右クリックを
通常どおり使えるようにする。サイト本来の動作を壊さないことを優先し、
対策の種類ごとに個別ON/OFFできるようにする。

前提（要確認）: 個人利用の unpacked 拡張（またはGitHub配布zip）を想定。
Chrome Web Store 公開は `<all_urls>` + `debugger` 権限の審査が重いため後回し。

## 設計方針

1. **デフォルトOFF、オリジン単位で有効化**する。全サイト常時パッチは
   サイト破壊と検知（後述）のリスクが高いため。
2. **ページJSより先に仕掛ける**。`world: "MAIN"` + `run_at: "document_start"` の
   content script でページの実行環境そのものを先にパッチする。
   ISOLATED world ではページ側の `console` や `Function` に触れない。
3. **層を分ける**: MAIN world フック（通常モード）→ CDPモード（`chrome.debugger`、
   任意）→ ソース書き換え（実験）。強い層ほど副作用も大きいので段階投入する。
4. 検知されにくさ（stealth）と確実さ（force）はトレードオフ。モードで切り替える。

## 対策の分類と対抗策

### 1. 入力ブロック
- 手口: `keydown` で F12 / Ctrl+Shift+I,J,C / Ctrl+U（Mac: Cmd+Opt+I,J,C）を
  `preventDefault`、`contextmenu` 禁止、`selectstart`/`copy` 禁止、
  インライン `oncontextmenu="return false"`、CSS `user-select: none`
- 対抗: MAIN world で window に capture フェーズのリスナを最速登録し、
  対象キー／`contextmenu` のイベントを `stopImmediatePropagation` して
  サイト側ハンドラに渡さない（デフォルト動作＝DevTools起動・メニュー表示は残る）。
  選択・コピー禁止は個別トグル＋CSS上書き（`user-select: text !important`）。
- 注意: サイト独自の右クリックメニューやショートカットも止まるため個別トグル必須。
  強モードでは `addEventListener` 自体をラップし、anti-debug らしいハンドラ登録を
  落とす方式も検討（ソース文字列マッチは脆いので補助扱い）。

### 2. debugger トラップ
- 手口: `setInterval(() => { debugger; }, 100)`、`Function("debugger")()`、
  `(function(){}).constructor("debugger")()`、`eval`、無限ループ＋`debugger`、
  `debugger` 前後の時刻差で検知
- 対抗（通常モード）:
  - `Function` コンストラクタと間接 `eval` をラップし、コード文字列から
    `debugger` 文を除去してからコンパイルする。
  - `Function.prototype.constructor`（および AsyncFunction / GeneratorFunction の
    prototype 経由）もラッパに差し替え、`[].filter.constructor` 経由の迂回を塞ぐ。
  - `setInterval` / `setTimeout` をラップし、コールバックのソースに `debugger` を
    含む場合は無害化または破棄する（クロージャを失う再構築は避け、
    「`debugger` だけの関数」は破棄、それ以外は要判定）。
- 限界: インライン `<script>` や外部JSファイルに直接書かれた `debugger` 文、
  直接 `eval` は MAIN world フックでは書き換えられない → CDPモードで対処。

### 3. コンソール潰し
- 手口: `console.log` 等を no-op に上書き、`console.clear()` 連打、
  `Object.defineProperty` で固定
- 対抗: ページJSより先に本来の `console` メソッドを退避し、
  `console` と各メソッドを `writable: false, configurable: false` でロックする
  （force）。`console.clear` は no-op 化を個別トグルに。
  サイトが `defineProperty` で再定義を試みて例外で落ちないよう、
  保護対象への再定義は握り潰すラッパも併用する。
- stealth モードではロックせず、定期チェックで書き換えを検出して復元する
  （descriptor を見られる検知を避ける代わりに一瞬書き換わる）。

### 4. DevTools検知
- 手口:
  - `outerWidth - innerWidth` 等のウィンドウ寸法差
  - `console.log` した要素の `id` / `className` getter が DevTools表示時に発火
  - オブジェクトの `toString` getter、RegExp の `toString` 検知
  - 関数の `toString` が `[native code]` でないことによる改変検知
    （javascript-obfuscator の selfDefending / debugProtection 系）
  - `debugger` 実行時間の計測
- 対抗:
  - `outerWidth` / `outerHeight` の getter を `innerWidth` / `innerHeight` と
    同値に差し替え（個別トグル、レイアウト判定を壊す可能性あり）。
  - `console.*` ラッパで引数を検査し、`id` 等に getter を仕込んだオブジェクトは
    安全な複製／プレースホルダに置換してから本来のメソッドへ渡す。
  - パッチした関数は WeakMap に登録し、`Function.prototype.toString` ラッパで
    `[native code]` 形式の文字列を返して偽装する。
  - 時刻計測系は `debugger` 自体を止めれば（CDPモード）差が出ない。
    `performance.now` / `Date.now` の偽装は破壊が大きいので原則やらない。

### 5. 迂回経路（後段で対処）
- **iframe の新規 realm**: `iframe.contentWindow.Function("debugger")()` で
  未パッチの `Function` が取れる。`contentWindow` / `contentDocument` getter を
  ラップし、返す前にその realm へも同じパッチを適用する。
  content script は `all_frames: true`、`match_about_blank` 等も検討。
- **Worker**: Worker 内の `debugger` や検知。`Worker` コンストラクタをラップして
  Blob URL 経由でサニタイザを前置する方式は CSP 等の制約が多く、Phase 3 以降。
- **処罰系**: 検知時に `location.replace("about:blank")`、画面blank化、blur強制。
  `location` は差し替え困難なため、まず検知自体を潰す方針。個別事例が出たら追加。

## アーキテクチャ

```
manifest.json (MV3)
├─ service worker
│   ├─ オリジンごとの有効化状態を管理し、content script を動的登録/解除
│   │   (chrome.scripting.registerContentScripts)
│   ├─ 設定変更時は登録を更新（反映にはリロードが必要な旨をUI表示）
│   └─ CDPモード: chrome.debugger attach / コマンド送信 / detach
├─ MAIN world フック (document_start)
│   ├─ input-guard   : キー / contextmenu / 選択・コピー
│   ├─ console-guard : console ロック・clear無効化・getter引数の無害化
│   ├─ code-guard    : Function / eval / timer の debugger 除去
│   ├─ detect-guard  : outer寸法偽装・toString偽装
│   └─ 検知ログを CustomEvent で ISOLATED 側へ送る
├─ ISOLATED world ブリッジ
│   └─ 検知ログ受信 → service worker へ転送（件数・種類をポップアップ表示）
└─ popup / options
    ├─ このサイトで有効化トグル、機能別トグル、モード切替
    ├─ 検知した対策の一覧（例: console上書き試行 3回、Function("debugger") 1回）
    └─ CDPモード開始/停止ボタン
```

設定の受け渡し問題: MAIN world では `chrome.storage` が使えず、ISOLATED 側からの
非同期取得ではページJSに間に合わない。そこで「有効化されたオリジンにだけ
フック自体を登録する」ことで登録の有無を設定として使い、モード差分は
`config-*.js`（グローバルに設定を置くだけの小ファイル）→ `hook.js` の順で
登録して渡す。

## CDPモード（Phase 3、要PoC）

`chrome.debugger` でタブに attach し、CDP の Debugger ドメインを使う。
権限警告が重く、attach 中は「拡張機能がデバッグ中」のバナーが出る。

候補を PoC で比較する:
1. **`Debugger.setSkipAllPauses(true)`**: `debugger` 文も含め全 pause をスキップ。
   最強だが自分のブレークポイントも止まらなくなる。
2. **pause イベントの自動 resume**: `Debugger.paused` のうち
   `debugger` 文起因（hitBreakpoints が空など）だけ即 `Debugger.resume` する。
   自分のブレークポイントは維持できるが、pause/resume の遅延は時刻計測で
   検知されうるし、画面のちらつきも出る。
3. **`Debugger.setBlackboxPatterns`**: 対象スクリプトURLを blackbox 化して
   pause をスキップ。ただし anti-debug コードとアプリ本体が同一バンドルだと
   本体もステップ実行できなくなる。
4. **Fetch ドメインでスクリプト応答を書き換え**: 外部JSから `debugger` を除去して
   返す。ブレークポイントは維持できるが SRI ハッシュ不一致でスクリプトが
   ブロックされる、ソースマップがずれる、インラインスクリプトには効かない。

PoCで確認すること:
- DevTools を開いた状態で attach できるか／attach 後に DevTools を開くと
  セッションがどうなるか（Chrome 63 以降は複数クライアント共存が原則だが要実測）
- 自動 resume の遅延が時刻計測型検知（閾値 100ms 前後が多い）をすり抜けるか
- `Page.addScriptToEvaluateOnNewDocument` で MAIN フックをさらに早く・
  全フレームへ入れられるか

## テスト計画

- ローカルに手口ごとの再現ページを用意する（テストハーネス）:
  F12ブロック / 右クリック禁止 / interval debugger / Function debugger /
  console上書き＋clear連打 / 寸法差検知 / id getter検知 / toString検知 /
  iframe経由Function / javascript-obfuscator 相当の debugProtection 再現
- Playwright で unpacked 拡張を読み込み、各ページで
  「ハンドラが呼ばれない」「console.log が本来のまま」「検知が発火しない」を
  自動assertする。
- DevTools 実機確認は手動チェックリスト化（F12で開く、pauseしない、
  自分のブレークポイントが効く、右クリックメニューが出る）。

## フェーズ

- **Phase 0（PoC）**: MAIN world document_start の実行順序、capture シールドで
  F12／右クリックが復活するか、CDP共存可否の実測。
- **Phase 1（MVP）**: オリジン単位有効化＋popup、input / console / code ガード、
  テストハーネス＋自動テスト。unpacked で日常使用できる状態にする。
- **Phase 2**: 検知回避（寸法偽装、getter無害化、toString偽装）、iframe realm
  パッチ、検知ログ表示。
- **Phase 3**: CDPモード（自動resume vs skipAllPauses の比較結果で採用決定）、
  Worker 対応の検討。
- **Phase 4**: 設定画面、サイト別プロファイル、import/export、配布用zip整備。

## 限界・リスク（正直な前提）

- インライン／外部JS直書きの `debugger` 文と直接 `eval` は通常モードでは止められない。
- パッチは原理的に検知可能（descriptor、タイミング、スタックトレース）。
  完全な stealth は保証せず、よくある検知を潰すところまでを目標にする。
- サーバー側の検知（リクエストパターン等）、WASM 内の処理、`chrome://` ページや
  PDFビューア、他拡張のページには効かない。
- 強くパッチするほどサイト破壊の可能性が上がる。機能別トグルと
  「このサイトでは無効化」を常にワンクリックで戻せるようにする。

## 未決事項

- 配布形態: 個人用 unpacked のみか、GitHub 公開までやるか
- デフォルトモード: standard（ロックあり）か stealth 寄りか
- CDPモードを最初から入れるか、通常モードで足りるか実サイトで見てから決めるか
