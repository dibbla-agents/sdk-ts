# Changelog

## 0.5.0

### Breaking

- **Zod 4** (DIB-2842). The SDK now depends on Zod 4 and the `z` it re-exports
  is Zod 4. Function schemas written with Zod 3 are refused with an error
  naming the function. Most schemas work unchanged; the common edits are:
  - `z.record(value)` is now `z.record(z.string(), value)`
  - `z.string().pipe(z.coerce.number())` needs `z.coerce.number<string>()`
  - error options `required_error` and `invalid_type_error` are now `error`
  - the texts of validation errors differ

  See [Zod's migration guide](https://zod.dev/v4/changelog). Schemas may now
  also come from your own `zod` 4 install.

### Security

- **Large invalid payloads no longer exhaust memory** (CVE-2023-54404,
  GHSA-mrhx-c7xc-m3w5). One 4 MB call with a list of invalid elements could
  kill the worker, even when the list had a `.max()`. A `.max()` is now
  checked before the elements, and any list, set, map or record stops being
  checked after 1000 validation errors. Versions 0.4.0 and earlier are
  affected and have no fix on Zod 3.

## 0.4.0

### Added

- **Confirm** (DIB-3294). `annotations: { confirm: true }` says the person
  must say yes before each call, even when the function is not destructive.
  Connector MCP then shows a decision card (Run or Cancel) before the call.
  It is sent as the `confirm` key of the annotations object. The conformance
  profile gains `send` and the scenario `function_confirm`, and the Go
  reference worker moves to sdk-go v0.0.31, which has `WithConfirm`.

## 0.3.0

### Added

- **Server description** (DIB-3292). `serverDescription` (or
  `SERVER_DESCRIPTION`) says what the whole Connector is for. It is sent as
  `meta.server_description` on the function list, and Dibbla shows it as the
  Connector's description in the user's assistant. A worker without one
  registers exactly as before. The conformance profile gains the scenario
  `server_description`, and the Go reference worker moves to the sdk-go
  version that has `WithServerDescription`.

## 0.2.0

### Added

- **Function annotations** (DIB-3290). A function can declare what a call
  does with `annotations: { readOnly, destructive, idempotent, orgOnly }` on
  `newFunction` and `newSimpleFunction`. Connector MCP turns them into the
  tool's MCP annotations, so an assistant runs a read without an approval
  prompt and still asks before a delete. Only declared keys are sent, as an
  `annotations` object on the function definition; a function that declares
  nothing registers exactly as before. The conformance profile gains
  `lookup`, `upsert` and `purge` and the scenario `function_annotations`,
  and the Go reference worker moves to sdk-go v0.0.29, which has the same
  declarations.

## 0.1.1

### Added

- **The platform's own gRPC address** (DIB-1430). On the Dibbla platform a
  worker now connects to the install it is deployed on, with no
  configuration: when `GRPC_SERVER_ADDRESS` is unset, the SDK uses
  `DIBBLA_GRPC_SERVER_ADDRESS`, which the platform sets on every deployment,
  and its TLS hint `DIBBLA_GRPC_USE_TLS`. Before, an unconfigured worker on a
  self-hosted install dialled `grpc.dibbla.com`. The `grpcServerAddress`
  option and `GRPC_SERVER_ADDRESS` still win, and the platform's TLS hint
  never applies to an address you chose. A blank address counts as unset.

## 0.1.0

**The package is now `@dibbla/sdk-ts`**, published by the `dibbla` npm
organization. It replaces `@dibbla-agents/sdk-ts`; update the dependency and
imports.

The TypeScript SDK brought to parity with sdk-go v0.0.24 (DIB-1018). A
cross-SDK conformance suite (`conformance/`) now pins the wire behaviour, and
this release passes all of it.

**0.0.1 could not connect.** It loaded its protocol definition from a path
that was not in the published package, so every connection attempt failed and
the worker retried forever. The definition is now built in.

### Added

- **Workload identity.** On the Dibbla platform a worker authenticates with
  the projected identity token (`DIBBLA_IDENTITY_TOKEN_FILE`) with no
  configuration, re-reading it on every connect. `SERVER_ORG_ID` pins the
  organization (`x-org-id`).
- **Jobs.** `newJob`, `server.registerJob`, `JobContext` and `JobLogger`
  (logs, tasks, progress), plus `originHeaders` for run-origin stamping.
- **Capability providers.** `toolSearchProvider` and `memoryProvider`, with
  extra ports and cancellation, registered with
  `server.registerCapabilityProvider`.
- **Verified caller.** Simple handlers receive `{ caller, signal, event }`;
  `callerFromEvent(event)` for advanced handlers.
- `server.stop()`, `setLogLevel` / `SDK_LOG_LEVEL`, HTTP/2 keepalive
  settings (`GRPC_KEEPALIVE_TIME_SEC`, `GRPC_KEEPALIVE_TIMEOUT_SEC`),
  `GRPC_TLS_INSECURE_SKIP_VERIFY`.
- `{ timeoutMs, signal }` on store, cache, OAuth and RPC requests;
  `TimeoutError` and `OAuthError` are exported.
- ES module build alongside CommonJS, with an `exports` map.

### Changed

- **Reconnects** use jittered exponential backoff (5s doubling to 5 minutes,
  reset after a healthy minute). A rejected credential waits 5 minutes
  instead of retrying every 5 seconds. The worker registers everything again
  after each reconnect, which it previously did not do at all.
- **Published schemas** follow sdk-go #14: an array is declared under the key
  callers send (`"tags": "[]string"`) instead of `"tags[]"`, and type names
  use Go's spelling (`interface {}`).
- **Responses** match sdk-go: function responses and errors no longer carry
  `server`, errors read `Function execution failed: handler error: <message>`,
  and output keys outside the output schema are dropped.
- **Cache keys** hash payload bytes, matching sdk-go for non-ASCII payloads.
  The TTL is sent in whole seconds, truncated. A failing cache is a miss.
- **Responses no longer queue behind busy handlers.** Store, cache, OAuth and
  RPC responses reach waiting handlers even when every handler slot is taken.
  A full queue fails new requests at once ("Worker overloaded").
- `store.get` throws `TimeoutError` when no answer arrives, instead of
  returning `null` as if the key were empty. `isProviderConnected` reports
  errors instead of `false`.
- `start()` rejects if no connection is made within 30 seconds (it used to
  continue unconnected), and resolves when `stop()` is called.
- A worker only counts as connected once the transport is up, so `start()`
  fails against an unreachable server instead of reporting success. Sends
  pending when a connection dies now fail instead of hanging.
- Schemas of intersections and object unions publish their fields.
  `bigint`, `date`, `set` and `map` fields decode from and encode to JSON.
  A cached value must match the output schema. A blank string is no longer
  read as 0. A timeout of 0 expires at once.
- Payloads are no longer written to the log.
- Requires Node.js 20 or later.
- Deep imports into `dist/` are no longer possible; import from the package root.
