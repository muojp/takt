# Copilot Provider 実装サマリー

## やったこと

### 新規ファイル

| ファイル | 内容 |
|---------|------|
| `src/infra/copilot/types.ts` | `CopilotCallOptions` インターフェース定義 |
| `src/infra/copilot/client.ts` | `CopilotAgentClient` — SDK ラッパー本体 |
| `src/infra/copilot/index.ts` | バレルエクスポート |
| `src/infra/providers/copilot.ts` | `CopilotProvider` — `Provider` インターフェース実装 |
| `src/__tests__/copilot-client.test.ts` | クライアント単体テスト（7件） |
| `src/__tests__/copilot-provider.test.ts` | プロバイダー単体テスト（8件） |
| `vitest.config.e2e.copilot.ts` | E2E テスト設定 |

### 既存ファイル変更

| ファイル | 変更内容 |
|---------|---------|
| `package.json` | `@github/copilot-sdk` 依存追加、`test:e2e:copilot` スクリプト追加 |
| `src/infra/providers/types.ts` | `ProviderType` に `'copilot'` 追加 |
| `src/agents/types.ts` | `provider` / `stepProvider` に `'copilot'` 追加 |
| `src/core/models/persisted-global-config.ts` | `PersonaProviderEntry`, `PersistedGlobalConfig`, `ProjectConfig` に追加 |
| `src/core/models/piece-types.ts` | `PieceMovement.provider` に追加 |
| `src/core/models/provider-profiles.ts` | `ProviderProfileName` に追加 |
| `src/core/models/schemas.ts` | 全 `z.enum([...])` 7 箇所 + `ProviderPermissionProfilesSchema` に `copilot` キー追加 |
| `src/core/piece/types.ts` | `ProviderType` に追加 |
| `src/core/piece/agent-usecases.ts` | `DecomposeTaskOptions.provider` に追加 |
| `src/infra/config/types.ts` | `ProjectLocalConfig.provider` に追加 |
| `src/infra/providers/index.ts` | `CopilotProvider` をレジストリに登録 |
| `src/core/piece/permission-profile-resolution.ts` | `copilot: { defaultPermissionMode: 'edit' }` を追加 |
| `src/app/cli/program.ts` | `--provider` ヘルプに `copilot` 追加 |
| `src/__tests__/cli-provider-option.test.ts` | `copilot` がヘルプに含まれることを確認するアサーション追加 |

---

## アーキテクチャ概要

```
CopilotProvider (Provider インターフェース)
  → callCopilot() / callCopilotCustom()
    → CopilotAgentClient.call()
      → getOrCreateClient()  ← 共有 CopilotClient シングルトン
        → client.createSession() または sessionMap.get(sessionId)
          → session.send() + session.on() でストリーミング収集
            → AgentResponse を返す
```

---

## Special Points — Copilot SDK 特有の注意点

### 1. 認証は GitHub CLI に委譲

他プロバイダー（Codex: `OPENAI_API_KEY`、OpenCode: `opencode_api_key`、Cursor: `CURSOR_API_KEY`）と異なり、
Copilot SDK は **API キーを一切必要としない**。
認証は SDK が内部的に GitHub CLI (`gh auth`) を参照して処理する。

```typescript
// API キーフィールドなし — CopilotCallOptions に copilotApiKey は存在しない
const client = new CopilotClient({ cliUrl });  // cliUrl のみオプション
```

### 2. CopilotClient はプロセスを spawn する

`CopilotClient` はインスタンス化時に内部で `copilot` CLI バイナリを spawn し、
stdio 経由の JSON-RPC でセッション管理を行う。
OpenCode（HTTP サーバー）や Codex（SDK ダイレクト）とは異なる方式。

- `useStdio: true` がデフォルト（TCP も選択可）
- `cliUrl` を渡すと既存の headless サーバーに接続（spawn しない）
- `client.stop()` でプロセスを終了

このため、TAKT 側では **シングルトン `CopilotClient`** を維持し、
呼び出しのたびに新しいプロセスを立ち上げないようにしている。

```typescript
let sharedClient: SharedClient | null = null;

function getOrCreateClient(cliUrl?: string): CopilotClient {
  if (sharedClient && sharedClient.cliUrl === cliUrl) {
    return sharedClient.client;  // 既存クライアントを再利用
  }
  // ...新規作成
}
```

### 3. セッションはオブジェクト参照で管理（ID ではなく）

Claude SDK のセッションは `sessionId` 文字列でファイルシステム上に永続化されるが、
Copilot SDK のセッションは **`CopilotSession` オブジェクト参照** で管理される。
プロセスが死ぬとセッションも消える。

TAKT の 3-Phase 実行（Phase1 → Phase2 → Phase3 でセッション継続）に対応するため、
`Map<string, CopilotSession>` でオブジェクトをインメモリ保持する。

```typescript
const sessionMap = new Map<string, CopilotSession>();

// Phase 1: 新規作成 → sessionId を返す
const session = await client.createSession({ ... });
sessionMap.set(session.sessionId, session);

// Phase 2/3: sessionId で引き直す
const session = sessionMap.get(options.sessionId);
await session.send({ prompt: nextPrompt });
```

### 4. システムプロンプトはセッション作成時に一度だけ設定できる

Claude SDK の場合、`system` パラメーターをメッセージごとに渡せる。
Copilot SDK の場合、`systemMessage` は **`createSession()` 時のみ** 設定可能で、
後から変更できない。

- `mode: 'replace'` で SDK 管理のシステムメッセージを完全に置き換え
- `mode: 'append'` で SDK 管理メッセージに追記（デフォルト）

TAKT では persona = システムプロンプト全体とみなすため `replace` を使用:

```typescript
await client.createSession({
  systemMessage: { mode: 'replace', content: systemPrompt },
  // ...
});
```

これにより、**セッション再利用（Phase2, Phase3）時は systemPrompt を再設定できない**。
同一セッション内での persona 変更には非対応（他プロバイダーも同様）。

### 5. ストリーミングは `session.on()` のイベントドリブンで実装

Copilot SDK のストリーミングは `streaming: true` をセッション設定に渡したうえで、
`session.on()` でイベントをサブスクライブする方式。

TAKT の `StreamCallback` への変換:

| SDK イベント | TAKT StreamCallback |
|-------------|---------------------|
| `assistant.message_delta` | `{ type: 'text', data: { text: deltaContent } }` |
| `session.idle` | `{ type: 'result', data: { success: true, ... } }` |
| `session.error` | `{ type: 'result', data: { success: false, ... } }` |

`session.on()` は unsubscribe 関数を返すため、完了・エラー時に確実に解除する。

### 6. パーミッション処理は `approveAll` で自動承認

Copilot SDK では `onPermissionRequest` ハンドラーが必須（型的に required）。
TAKT のパーミッションモード（`readonly`/`edit`/`full`）は TAKT レイヤーで制御されるため、
SDK レベルでは `approveAll`（常に `{ kind: 'approved' }` を返す関数）を使用。

```typescript
import { approveAll } from '@github/copilot-sdk';

await client.createSession({
  onPermissionRequest: approveAll,
  // ...
});
```

### 7. `allowedTools` / `mcpServers` は未サポート

Copilot SDK 自体は MCP サーバー設定や利用可能ツールの制限をサポートしているが、
TAKT の `Provider` インターフェース経由では渡す経路がないため、
**ログ警告を出して無視**（Cursor プロバイダーと同じ方針）。

将来的には `CopilotCallOptions` に `mcpServers` を追加して `createSession()` に渡すことで対応可能。

### 8. Zod は SDK と TAKT で異なるバージョン

Copilot SDK は `zod@^4.3.6`（`zod/v4`）を使用。
TAKT も同じ `zod@^4.3.6` を使用しているため競合はなかった。

ただし Copilot SDK 内で `defineTool()` の `parameters` に Zod スキーマを渡す際、
SDK は `schema.toJSONSchema()` を呼ぶ独自インターフェース（`ZodSchema`）を定義しており、
標準的な Zod の型とは若干異なる。今回は Tool 機能を使わないため影響なし。

---

## 動作確認コマンド

```bash
# ビルド
npm run build

# 単体テスト
npx vitest run src/__tests__/copilot-client.test.ts
npx vitest run src/__tests__/copilot-provider.test.ts

# 全テスト（回帰確認）
npm run test

# lint
npm run lint

# 実機テスト（copilot CLI 認証済みの場合）
./bin/takt --pipeline --skip-git --provider copilot --model gpt-4.1 --task "Output exactly: hello world"

# headless サーバーに接続する場合
copilot --headless --port 4321 &
# (globalConfig に copilot_cli_url: localhost:4321 を追加するか、将来の cliUrl オプション経由)
```
