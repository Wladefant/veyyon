# Browser extension bridge (`app.extension`)

The `browser` tool can drive the operator's real, signed-in Chrome without a remote-debugging port and without the `chrome://inspect` "Allow remote debugging" prompt.
It uses the Apache-2.0 [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) and a relay that runs inside Veyyon.

Routine work still uses the headless backend.
Open `app.extension` only when a session needs the operator's own Chrome.

## Contract (pinned)

| Item | Value |
|---|---|
| Extension | Playwright Extension 0.4.0 |
| Extension id | `mmlmfjhmonkocbjadbfplnigmagldckm` |
| Connect page | `chrome-extension://<id>/connect.html?protocolVersion=2&mcpRelayUrl=<ws url>&token=<token>&client={"name":"veyyon"}` |
| Protocol version | `2` (the connect page refuses any other value) |
| Transport | One WebSocket from the extension to the relay on `127.0.0.1` |
| Wire format | JSON. Request `{id, method, params[]}`. Reply `{id, result}` or `{id, error}`. Event `{method, params[]}` |
| Methods the relay calls | `chrome.tabs.create`, `chrome.tabs.remove`, `chrome.debugger.attach` (`[{tabId}, "1.3"]`), `chrome.debugger.detach`, `chrome.debugger.sendCommand` (`[{tabId}, method, params]`), and optionally `chrome.tabs.query` (`[{}]`) when supported by the connected extension |
| Events the extension sends | `chrome.debugger.onEvent`, `chrome.debugger.onDetach`, `chrome.tabs.onCreated`, `chrome.tabs.onRemoved`, and optionally `chrome.tabs.onAttached`, `chrome.tabs.onDetached`, `chrome.tabs.onUpdated`, `chrome.tabs.onReplaced` |
| Known quirk | `chrome.tabs.remove` never replies. The relay sends it and does not wait. |

If a Web Store update changes the protocol version, the connect page refuses the connection.
The relay then reports the version it expected.
The fallback is an own MV3 extension with native messaging.

## What the relay does

The relay serves puppeteer a browser-level CDP endpoint.
It turns each CDP command into the extension calls above.
The `tab.*` helpers, `observe`, `screenshot` and the rest of the `browser` tool run unchanged on top.

The connect page is a handshake tab, not first-run onboarding.
The relay owns only the exact connect URL that it generated for this session.
It gates that tab, navigates it to `about:blank`, and reuses it for the first browser tab.
Closing the browser tab removes it. A failed open removes the tab that the session created.
The relay records ownership before registration starts. Cancellation or timeout removes that pending tab before the relay closes its transport.
Existing Chrome tabs remain untouched.

## Lane inventory and cleanup

`browser` with `action: "inventory"` queries live browser tabs through `chrome.tabs.query` when the connected extension supports it, reporting explicit coverage (`live`, `partial`, or `unavailable`), metadata access (`full`, `partial`, `metadata-denied`, or `unavailable`), structural `window_tab_counts`, `total_live_tabs`, `hidden_foreign_tab_count`, and visible rows. Each row includes its Chrome tab ID, its current window ID (kept up to date by `chrome.tabs.onAttached`, `chrome.tabs.onDetached`, `chrome.tabs.onUpdated`, and live `tabs.query`), origin-redacted URL, redacted title, Veyyon tab name when tracked by the supervisor, and ownership (`owned`, `attached`, or `untracked`). Tabs owned by other lanes are excluded before metadata is returned. When the pinned Playwright Extension 0.4.0 rejects or omits `chrome.tabs.query`, inventory explicitly reports `partial` coverage with relay-tracked tabs only rather than presenting a partial view as complete.

The relay authenticates lanes at the CDP transport boundary (`cdpUrlForLane`). Every tab created by an authenticated lane—and every popup adopted from it—is bound to that lane's identity on the relay before exposure. Foreign lanes and unscoped CDP clients cannot discover, inspect, attach to, navigate, evaluate on (including child iframe/worker sessions), or close another lane's tab through `Target.closeTarget`, `Page.close`, or any other relay route.

Closing an ownerless or untracked tab from an authenticated lane requires an exact, single-use, short-lived approval grant (`issueCloseApproval`) bound to the current extension connection generation, lane identity, exact tab ID, optional expected window ID, and expiry. Replayed, expired, wrong-lane, wrong-tab, or post-reconnect stale grants are refused. Approving one closure never marks an operator tab as lane-owned.

When `chrome.tabs.query` is supported, every close (`Target.closeTarget`, `Page.close`, `closeLaneTab`, `closeApprovedTab`, `cleanupLaneTabs`, and `disconnect`) serializes through a relay close queue, re-queries live window membership immediately before each removal, refuses stale/moved-window/unknown-window/foreign candidates, preserves at least one live tab per window (`retained-last-tab`), and aborts remaining closes in a window if a conflicting external tab removal is observed. Because Chrome's `tabs.remove` has no atomic last-tab precondition, this contract serializes agent-initiated closes and detects external changes between re-queries, while documenting that concurrent human removal in the narrow window after the final re-query cannot be locked.

Lane-exit cleanup (`cleanupLaneTabs` and the session resource disposer) stops admitting new operations for the exiting lane, processes only positively owned tabs of the current generation under a bounded deadline and retry budget, handles already-closed tabs and `chrome.tabs.onReplaced` cleanly without claiming replacement tabs, and returns a per-tab receipt (`closed`, `already-closed`, `retained-last-tab`, `retained-owner-conflict`, `retained-identity-unknown`, `retained-window-moved`, `retained-external-conflict`, or `retryable-error`). Extension disconnect/reconnect increments the connection generation, invalidates old grants, and treats unreconciled live tabs as unowned without inferring ownership from URL or title.

Inventory URLs are redacted to origin-only (`http`/`https`/`chrome-extension`) or scheme placeholders (`file://[redacted]`, `data:[redacted]`), stripping credentials, paths, queries, encoded values, and fragments. Any non-empty inventory title is redacted to `[redacted]`. Live Chrome extension verification and before/after process-tree RAM measurements remain separate from headless relay tests.

## Security

1. The relay listens on `127.0.0.1` only. Any other host is refused.
2. Requests with a foreign `Host` or `Origin` header get `403`.
3. Three random secrets guard three paths: the extension path, the CDP path and the control path. Each is 32 random bytes. The comparison is timing-safe. A secret never appears in a log line, an error, or tool output.
4. The extension token is per Chrome profile. It lives in `~/.veyyon/profiles/<name>/agent/browser-extension/` with mode `0600`.
5. Navigation allows HTTP and HTTPS origins by default. `about:blank` is allowed.
6. These hosts are refused even when reached by navigation: any host containing `zaraprptkegxqpvnsubu`, any host containing `akamai-iad-prod`, and `polysimulator.com` with its subdomains.
7. A page that reaches a refused origin by redirect is sent back to `about:blank`.
8. Commands that export profile data are blocked: `Page.printToPDF`, `Network.getAllCookies`, `Network.getCookies`, `Storage.getCookies`.
9. The relay logs the origin of each navigation decision. It logs no path, no query, no page content.
10. `Browser.close` never closes the operator's Chrome. It only drops the client socket.

### Popup guard: best effort
Chrome loads a popup tab before the debugger can attach to it. The relay therefore installs a guard in every controlled document. `window.open` returns `null`. `form.submit()`, `form.requestSubmit()`, submit events and `formtarget` are forced to the same tab. A `<base target>` is rewritten. Links open in place, also inside shadow DOM and on ctrl, meta, shift or middle click. Same-tab requests then pass the request gate before they leave Chrome.
The relay ties isolated-world guard status and creation order to the Chrome tab, not to a single CDP client session. A second root session for the same tab therefore cannot bypass a failed guard.
The guard is still best effort. A path with no script hook can open a tab, such as a native browser gesture. The relay removes a refused tab and never attaches to it, but one request can still go out before attachment. Keep protected hosts in the production refusal list.
The guard is not the only layer. The extension offers no browser-level target, so the relay cannot pause a new tab before it loads. Instead, for the top-level document of a controlled tab on a public host, the Fetch gate asks for the response, then answers it itself with `Content-Security-Policy: sandbox …` added and `allow-popups` left out. Chrome then refuses every popup from that document, including `noopener` ones and forms inside shadow roots, so no new tab starts and no request reaches a refused host. `allow-scripts`, `allow-same-origin`, forms, downloads and top navigation stay on; the request gate still judges each navigation. Sub-frames inherit the sandbox and are not intercepted, because intercepting a cross-site sub-frame response makes Chrome fail the navigation. A live negative control (real click, guard removed, public-looking host) measured 2 requests to a refused host before the sandbox and 0 after, for `_blank` and `noopener` popups. A popup that Chrome opens anyway is still removed after the relay attaches.
Limit: a page on loopback, a private range, `.local` or `.localhost` is not sandboxed. A response the relay answers itself loses its address space, and Chrome's local network access check then blocks that page from reaching other local origins, which would break a local frontend that calls a local API. Such a page keeps only the guard script, so the guard limits above still apply to it.

## Operator install steps (one time)

1. Open Chrome with the profile you want Veyyon to use.
2. Open the Playwright Extension page in the Chrome Web Store: https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm
3. Click "Add to Chrome".
4. Click the puzzle-piece icon. Pin the extension.
5. Click the extension icon. Click "Status".
6. Copy the token that the status page shows.
7. In a terminal, run `veyyon browser-extension set-token`. Paste the token. Press Enter.
8. Run `veyyon browser-extension status`. It prints the token state and running relay. It never prints the token.

After this, a session that opens `browser` with `app: {"extension": true}` connects by itself.
Chrome still shows its "started debugging this browser" bar on the controlled tab.
That is expected.

## Commands

| Command | Effect |
|---|---|
| `veyyon browser-extension set-token` | Store the token (read from stdin). |
| `veyyon browser-extension status` | Show token state and the running relay. |
| `veyyon browser-extension clear-token` | Delete the stored token. |

Add `--instance <name>` to use a second Chrome profile.

## Disconnect

`veyyon browser-extension disconnect` and closing the `browser` session detach every controlled tab.
Teardown never waits for `chrome.tabs.remove`.
