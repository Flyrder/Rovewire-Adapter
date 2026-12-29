# @rovewire-labs/common

This Node.js ESM package provides the Gateway wire protocol, transport and Host
Session R3 and R4 helpers. It uses only Node built-ins at runtime. Node 22.14
or newer is required.

From the repository root, run `node scripts/build-common.mjs` to install the
locked development tools and run type checking, build and tests. To run each
step separately from this package directory use the following commands.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
```

Only the registry, request and response schemas, and test fixtures in the
parent directory are needed alongside this package. The build generates
`src/contract-data.ts`. Edit the JSON inputs to change the contract.

```js
import { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { validRequest } from '@rovewire-labs/common/manifest';
```

The root exports the same API as the nine subpaths `gateway-transport`,
`gateway-wire`, `json`, `manifest`, `session-exchange`, `live-window`, `launch-contract`,
`workspace` and `contract-data`. Hosts can import `journal` and `server` separately.
The journal uses the built-in SQLite module.

## Gateway session negotiation

The default Hello uses revision `"1"`, requires `host_session_v1_r3` and
offers `host_session_v1_r4` as optional. A peer accepting only R3 keeps the
R3 exchange. To offer only R3, set `optionalCapabilities: []`. Each connection
negotiates independently. `session.revision` is the Hello revision.

```js
import { hostSessionRevision } from '@rovewire-labs/common/gateway-wire';

const linkedSession = await transport.connect();
const revision = hostSessionRevision(linkedSession.capabilities);
const page = await transport.hostExchange({
  op: 'history.page', request_id, target: { session_id, binding_id }, body: { limit: 50 },
}, { linkedSession });
// page.revision matches revision. R4 also returns page.projection.
```

Pass the operation fields to `hostExchange` and let the transport supply
`method` and numeric `revision`. A pinned call fails if the link changes.
An unpinned call can establish a new link before dispatch. The transport
never resends a dispatched operation or retries it at another revision.
After an uncertain write, use `request.lookup` with `original_request_id`.

For raw frames, `validR4Request(request)` checks the complete `host_exchange`
request. `validR4Reply(request, data)` checks the corresponding `body.data`,
including the revision, operation, request ID and closed R3 payload shape.
`hostExchange` returns the validated success data intact and throws the
validated host error with its original code, stage, effect and retryability.

Only four successful R4 operations include a top-level `projection`. Its
exact fields are `version: 1`, the request target's `binding_id` and
`session_id`, and `source`. Reset results also carry this projection.

| Operations | Source | Continuation |
| --- | --- | --- |
| `history.page`, `sync.pull` | `gateway` | Keep the original view and cut when paging backwards. Pass the previous page's `next` as the exclusive `before` and its `cut` as `through`. Pull forward from the last contiguous cursor. |
| `live.baseline`, `live.pull` | `connector` | Start with an active baseline. Pass its `epoch` and `after`, then advance to each validated `next`. |

Preserve decimal cursors as strings. On `resync_required`, discard the old
view, pending reads and live baseline before loading history again. On
`rebaseline_required` or a new link, fetch a fresh live baseline. Live frames
carry turn and attempt IDs. Check them against the active baseline and
discard any late result after a view or grant change.

The connector RPC, manifest helpers, stored records and integration archive
continue to use their existing R3 contract.

## Request timeouts

The default session timeout is 115 seconds for operations that can open
or restore a session, including a queue edit or settings change. Other session
calls allow 35 seconds, including long polls of up to 25 seconds.
`requestTimeoutMs` sets a connection-wide override. A call's `timeoutMs`
takes precedence. After a write times out, check the original request ID
before submitting another write.

## Integration archive

From a clean repository checkout, run `node scripts/build-integration.mjs`.
The build uses Git, Node and npm. It verifies the frozen catalog, all 15
discovery rules and all entry points from a fresh extraction with
filesystem reads restricted to that extraction. The ZIP and its SHA-256 sidecar
are written to `dist/` at the repository root.

```sh
cd dist
sha256sum -c rovewire-integration-v*.zip.sha256
unzip rovewire-integration-v*.zip -d integration
```

Keep the extracted common directory intact. Load `common/dist/index.js` by file
URL or install the directory as a local package. No adapter or npm install is
needed to load the file directly. The Apache license is under `licenses/`.

`integration.json` identifies the source commit, package version and host
session revision. To reproduce `r3_contract_sha256`, parse operations.json,
host-session-r3-request.schema.json and host-session-r3-response.schema.json
in that order. Hash the UTF-8 bytes of `JSON.stringify([registry, requests, responses])`
with SHA-256, preserving object key order and omitting the trailing newline.
