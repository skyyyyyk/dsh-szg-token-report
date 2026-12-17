# dsh-szg-token-report

Token usage and account-quota reporting for DeepSeek Harness: it scans DSH session logs for
token usage and aggregates it, and queries provider subscription quotas / API balances. It ships a
**Settings → Usage report** page, CSV export, and a `token_report` tool.

- Host: `dsh` >= 0.2.0-rc.2 (verified on 0.3.0-rc.2)
- Plugin version: 0.1.0
- License: MIT

## Two data planes

| Plane | Authoritative source | Question it answers |
|---|---|---|
| Local usage analysis | `assistant/message.usage` in session logs | Where tokens went on this machine: by day, channel, model, source, session; requests, estimated cost, cache savings |
| Accounts | Provider quota / balance APIs | What is left in an account: subscription window remaining, API balance, granted / topped-up split |

The two are not interchangeable: local token counts are not account-wide quota, and estimated
cost does not imply a balance. A subscription card's "remaining value" is a scale reference, not a
bill.

## Entry points

- **Settings → Usage report**: today / 7 days / 30 days / all; CSV export; account cards and card
  management; one-click price sync.
- **`token_report(range?, models?, accounts?)` tool**: returns Markdown (usage section + account
  quota section + model breakdown + unpriced-model warning + index metadata). It reads existing
  report data and the last account-query cache; calling it does not trigger upstream requests.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | When off, no routes, tools or event subscriptions are registered |
| `dshHome` | `''` | Empty means `DSH_HOME`, then `~/.dsh` |
| `ttlMs` | `20000` | Index freshness window: reuse the last scan inside it |
| `days` | `30` | Daily-trend length |
| `weeks` | `12` | Weekly-trend length |
| `sessionTop` | `20` | Session leaderboard size |
| `toolUsageDb` | `''` | Optional SQLite of auxiliary tool-bridge usage; empty = not read |
| `usdToCny` | `7.2` | USD→CNY conversion rate |
| `warmupMs` | `8000` | Delay before warming the index after start; `0` = no warmup |

Account refresh intervals, timeouts and thresholds live in the `defaults` section of the account
catalog file `$DSH_HOME/szg-token-report/accounts.json` (mtime hot-reloaded).

## Data files

All under `$DSH_HOME/szg-token-report/`:

| File | Nature |
|---|---|
| `usage-cache.json` | Derived acceleration cache (keyed by log `size+mtime`); deleting it only forces a full rescan |
| `pricing.overrides.json` | Price overrides, higher priority than the built-in table; hot-reloaded |
| `openrouter-models.json` | Price-fetch cache (still usable when offline) |
| `accounts.json` | Account catalog overrides (account / alias / credential refs / thresholds / intervals) |
| `account-cards.json` | Card layout (order / hidden / display name / card type / cards added in the UI) |
| `account-cards.json.bak` | Pre-write snapshot of the layout |

Account query results live **only in the host process memory**; after a restart the first refresh
queries again.

## Data plane

| Endpoint | Method | Purpose |
|---|---|---|
| `/szg-token-report/report?range=today\|7d\|30d\|all&refresh=1` | GET | Report JSON (`refresh=1` forces a rebuild) |
| `/szg-token-report/report.csv?range=…` | GET | CSV export (nine sections: total/today/yesterday/month/by day/by channel/by model/by source/by session) |
| `/szg-token-report/refresh` | POST | Rebuild the index and return the report |
| `/szg-token-report/accounts` | GET | Account snapshot (cache only, no upstream request) |
| `/szg-token-report/accounts/refresh` | POST | Refresh account quota / balance (`{ ids?, force? }`) |
| `/szg-token-report/accounts/layout` | POST | Card layout operations (hide / restore / reorder / add / update / remove / reset) |
| `/szg-token-report/pricing` | GET | Price table status (path / updatedAt / entry count) |
| `/szg-token-report/pricing/sync` | POST | One-click price sync for models in use that are not priced yet |

Write endpoints use the host's named-route authentication and a same-origin check.

## Accounts: provider → account → channel

Billing belongs to an **account**; a channel is just a reference to it. One provider can have
both a subscription account and a metered account, and several channel routes may point at the
same paid account. The built-in account catalog includes these adapters:

| Account | Type | Adapter / endpoint |
|---|---|---|
| OpenCode Go | Subscription quota | `GET https://opencode.ai/zen/go/v1/usage` |
| Command Code | Subscription quota | `GET https://api.commandcode.ai/alpha/billing/credits` + `/subscriptions` |
| OpenAI Codex (ChatGPT plan) | Subscription quota | `GET https://chatgpt.com/backend-api/wham/usage` (period from `limit_window_seconds`) |
| Grok (X subscription) | Subscription quota | `cli-chat-proxy.grok.com` REST + grok.com gRPC-web cross-check |
| Volcengine Ark Agent Plan | Subscription quota (AFP credits) | `POST ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage` (AK/SK signed) |
| Ollama Cloud | Subscription + top-up | `GET https://ollama.com/api/balance` |
| DeepSeek official | API balance | `GET https://api.deepseek.com/user/balance` |
| Kimi (Moonshot CN) | API balance | `GET https://api.moonshot.cn/v1/users/me/balance` |
| OpenRouter | API balance | `GET https://openrouter.ai/api/v1/credits` (plus `/api/v1/key`) |
| Zhipu GLM | API balance | `GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report` |
| Volcengine Ark (API metered) | API balance | `POST billing.volcengineapi.com/?Action=QueryBalanceAcct` (Volcengine account balance, AK/SK signed) |
| OpenDesign Cloud | Subscription window + wallet | Console `workspaces/current` → `billing/preflight` → `billing/summary`; needs a control key or console session cookie, not the inference key |

Notes:

- **Merge rule**: only merge when two channels are proven to share the same paid account (same key,
  or the measured `account_id` matches). Never guess from a name. Merging avoids counting one quota
  twice.
- **Credentials**: accounts declare credential reference names only (e.g. `OPENCODE_GO_API_KEY`);
  values are resolved by the host's credential service / environment. The browser receives the
  reference names, never the values. AK/SK accounts also declare `secretRefs`.
- **OAuth accounts** (Codex, Grok …) read the `access` field from the authorization record
  (`recordKey` + `recordField`).
- **Failures never become zero**: missing credential → `unconfigured`; unsupported → `unsupported`;
  403 / 429 / timeout have their own states; stale data is kept as `stale`; shape mismatch is
  `malformed`.
- Providers without a quota cap can only be judged by an explicit `probe` (a minimal request).
  `exhausted` is true / false / null and is shown separately from window percentages.

`accounts.json` can override the catalog (add / disable / change credential refs / thresholds).
The management page can add cards; one channel creates one card; family/address matching only
produces candidate suggestions, never a guessed adapter.

## Pricing

- The built-in table (`src/pricing-data.ts`) carries input / output / cache-write / cache-read /
  reasoning prices for common models.
- Overrides live in `pricing.overrides.json` with the highest priority and are hot-reloaded.
- One-click price sync fetches public prices (OpenRouter catalog) for models in use that are not
  priced yet; the result is cached in `openrouter-models.json`.
- Unpriced models are listed explicitly in an "unpriced warning" — never silently counted as zero.
- Subscription-account calls are not recorded as metered spend; their reference value is shown
  separately.

## Install

```bash
dsh plugin --profile web add github:skyyyyyk/dsh-szg-token-report
```

Restart DSH after installation. After client changes run `pnpm run bundle` to rebuild
`lib/client.js`, then refresh the page.

## Development

```bash
pnpm install
pnpm test          # vitest: aggregate / pricing / scan / accounts (80 cases)
pnpm run test:xai  # node:test: Grok quota adapter (5 cases)
pnpm run bundle    # esbuild build of lib/client.js (with source map)
```

The tests run offline: adapter parsing uses structural samples in
`tests/fixtures/real-payloads.json`; fetch and the clock are injectable.

## Known limits

- **Scope is this machine's session logs**: only model calls DSH itself records are covered.
  Auxiliary tool calls require configuring `toolUsageDb`; without it the report does not claim to
  cover them.
- **Accounts depend on provider APIs**: endpoint changes, rate limits or anti-bot blocks show up
  as real failure states, not estimates.
- **Account results are not cached across processes**: the first refresh after a restart queries
  again.
- **No token refresh**: an expired OAuth grant shows "log in again"; the plugin reads credentials
  and never writes them.
- **Some providers have no quota-cap endpoint**: exhaustion can only be decided by an explicit
  probe; without a probe it stays unknown.

## License

MIT. See [LICENSE](LICENSE).
