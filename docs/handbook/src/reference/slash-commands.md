# Slash commands

Slash commands run inside an interactive Veyyon session. Type `/` in the composer to open the
picker. Commands below are the **builtin** set; extensions may add more.

A command nothing can handle is rejected, not sent to the model. If you mistype a name, or type a
command your installed build does not have, you get:

```text
Unknown command "/secrt". Nothing handled it, so it was not sent to the model. Type / to see the
commands this build has, or drop the leading slash to send it as a message.
```

The refusal states the command and never repeats what followed it, because the tail of a mistyped
`/secret` is a credential. The rule reaches further than one mistyped word: in a terminal the whole
argument line of `/secret` is the credential, whatever it happens to spell, so there is no tail
there that is safe to echo back.

A message that merely begins with a filesystem path is prose, not a command, and is sent as usual:

```text
/etc/hosts is broken
```

The separator selects the reading. A command name is one segment of letters, digits, underscores and hyphens
starting with a letter, so anything holding a slash is a path.

## Every argument is a plain word

No slash command takes an option. Nothing is spelled with a dash. A word means something for one of two reasons: the POSITION
it sits in, or a CLOSED SET or SHAPE it belongs to.

Plenty of commands take a single argument, listed with them in the tables below. These are the ones
with a grammar:

```text
/mcp add <name> [http|sse] [url <url>] [token <token>] [run <command...>]
/mcp remove <name>
/mcp smithery-search <keyword...> [<limit 1-100>] [semantic]
/ssh add <name> <host> [user <user>] [<port>] [key <keyPath>] [desc <description>] [compat]
/ssh remove <name>
/stats [<port>]
```

`/secret` has its own grammar and its own page: see [Secrets](../features/secrets.md).

Position covers every required word, so `/mcp remove project` removes a server named
`project`. Where meaning is taken from a word's shape instead, the sets cannot overlap: on
`/ssh add` a port is digits and nothing else the command reads is, `user`, `key` and `desc` are
keywords, each taking the word after it, and `compat` is a word on its own. A word the command
cannot use is rejected, not ignored.

### A spelling that was an option

Each of these commands rejects its former option spellings and states the plain word that
replaced each one:

```text
/ssh add box example.com --port 2222
--port is gone: write the port as a plain integer.
Usage: /ssh add <name> <host> [user <user>] [<port>] [key <keyPath>] [desc <description>] [compat]
```

The plain word gets the same answer as the dashed one. `/stats port 8080` is rejected the way
`/stats --port 8080` is, and `/mcp add srv project` the way `/mcp add srv --scope project` is.
The set of those words is read from the same table as the rejection text, so the two spellings
cannot drift apart.

A word that never was an option is rejected more briefly, since there is no replacement to state:
`Unknown argument: <word>`, or `Invalid port: <word>` where a port was the only thing the command
reads.

`/mcp smithery-search` is the exception: its trailing words are search terms, arbitrary text with
no closed set, so in ACP and `--print` mode a plain `project` there is a keyword and is searched
for. Only the dashed spellings are rejected. In the terminal, picking a result adds the server, so a
trailing `scope`, `project` or `user`, which used to choose where the server was written, is
rejected with its replacement instead.

## A bare command that has subcommands

Some commands take a subcommand: `/account status`, `/account manager`, `/usage reset`. Typing the
command on its own opens a picker listing every subcommand it has, with what each one does. Move
with the up and down arrows, click a row, press enter to run it, or press escape to close and run
nothing. Choosing a row runs the same command as typing that subcommand. When the list is longer than
the picker, type to filter it; escape clears the filter before it closes the picker. The picker
widens to show every usage and description whole; on a terminal too narrow for that, the usage
column narrows first and a usage that still does not fit is cut after a whole word.

A subcommand that takes an argument, such as `/account name <text>`, does not run straight away.
The picker writes `/account name ` into the composer and leaves the cursor after it, so you type
the argument and press enter.

Outside a terminal, in ACP and `--print` mode, there is no picker to open. A bare command prints
the same list instead.

A few commands mean something on their own rather than standing for a subcommand, and those still
act on a bare invocation: `/yolo`, `/fast`, and `/browser` flip a switch, `/goal` enters goal mode,
`/todo` shows the list, `/secret` opens the masked value field, `/setup` opens the wizard,
`/plugins` lists plugins, and `/compact` compacts.

## Session and navigation

| Command | Purpose |
| --- | --- |
| `/new`, `/fresh` | New session (fresh may reset provider stream state) |
| `/resume` | Resume another saved session |
| `/fork`, `/branch`, `/tree` | Branching and session tree UI |
| `/rename <title>` | Rename session |
| `/move <dir>` | Relocate the session (including its saved session file) to another working directory and re-root path-scoped settings, secrets, capabilities, and the system-prompt project framing there |
| `/cwd [path]` | Bare prints the current session cwd; with a path, re-roots the live session at that directory after validating it exists. Reloads the same cwd-scoped state as `/move` (path-scoped settings, secrets, capabilities, the ssh tool, system-prompt framing) but does not relocate the session file. Session-scoped only; does not write profile `session.workdir` |
| `/export [path]` | Export the session as a standalone HTML file |
| `/dump` | Dump debug artifacts |
| `/session info`, `/session delete` | Session metadata or delete |
| `/profile [name]`, `/profiles` | Bare opens the profile picker (switch, rename, create, delete); `/profile <name>` switches (relaunches as a fresh session); `/profile new <name>` opens the copy picker; `/profile <name> rename to <new>` sets a display name; `/profile rm <name>` deletes after a confirmation |
| `/welcome` | Show the full welcome screen (actions, recent sessions) |
| `/exit`, `/quit`, `/q`, `/pause` | Leave or pause |

## Model, modes, and behavior

| Command | Purpose |
| --- | --- |
| `/model [query]`, `/models` | Select the **interactive** model only (helper models live in settings). In the terminal, `/model <query>` opens the picker with `<query>` in its search field. Over ACP and in print mode, `/model <id>` switches to that model and a bare `/model` prints the current one |
| `/switch` | Try a model for this session only, without saving it as default (same as alt+p) |
| `/fast on\|off\|status` | Fast mode |
| `/effort [level]` (`/thinking`) | Set reasoning effort; no argument opens the picker |
| `/cpu-limit [status\|lift\|reset]` (`/cpu`) | Report the machine and session resource limits and what is enforcing them, or lift this session's CPU cap. Sets nothing: limits are configured in `/settings` under Resources |
| `/permissions [rung]` (`/approval`) | Set how much the agent does unasked, for this session only: `ask`, `ask-command`, `auto`, `yolo`, or `plan`. `/permissions status` reports the rung in force and where it came from; `reset` drops the session override and returns to the saved default from Settings. A bare `/permissions` opens the picker |
| `/yolo on\|off\|status` | Remove this session's permission prompts (a blatantly destructive command, an explicit deny, and plan mode still block; needs confirmation) |
| `/plan` | Toggle plan mode |
| `/plan-review` | Re-open plan review |
| `/goal …` | Goal set/show/pause/resume/drop/budget |
| `/guided-goal` | Guided goal wizard |
| `/loop` | Loop mode controls; Esc suspends the ongoing loop, a new manual prompt resumes it, and `/loop` again disables it |
| `/prewalk [model]` | Arm the prewalk switch for this session: the agent moves to the cheap model at its next edit or write, once the todo list exists. The target comes from the argument or `prewalk.cheapModel`; with neither, the command fails naming the setting |
| `/secret` | Store a credential the agent uses by placeholder and never receives. A command comes first on every surface and every argument after it is a plain word: `/secret add <value>` stores it in a terminal, `/secret add` alone opens a hidden field, `/secret from-env <VAR>` reads it out of the environment, and the name is prompted afterwards, with Enter accepting the generated one. The commands are `add`, `from-env`, `list`, `rm`, `clear`, `rename`, `value`, `scope`, `copy`, `extend`, `log`, `discard`, `help`; a first word that is none of them is rejected and nothing is stored. See [Secrets](../features/secrets.md) |
| `/settings`, `/setup` | Settings UI; `/setup` opens first-run provider sign-in |
| `/providers`, `/account manager` | Open the account manager: every stored account per provider, with its email, plan, health, and usage. See [Authentication](../using/authentication.md) |
| `/account status` | Show which account each provider is serving this session with. A bare `/account` opens the picker |
| `/account name <text>` | Name the account this session is using, so rows read `work` instead of an email |
| `/account switch <provider>` | Open the manager focused on one provider, to move that provider to another of your accounts |
| `/statusline` | Settings UI, jumped to Status Line (preset/segments/separator) |
| `/reload-plugins` | Reload extensions |
| `/reload-config`, `/reload` | Reload model and effort defaults, the spawn ceiling for new subagents, loaded extensions, rule files, and skills |
| `/trust` | Decide whether this project's code may run; `approve`, `deny`, `forget`, or a path ([Project trust](./project-trust.md)) |
| `/force <tool> [prompt]` (`/force:`) | Force the next turn to use a specific tool |

## Tools, context, and jobs

| Command | Purpose |
| --- | --- |
| `/compact [summary] [focus]` | Summarize older context in place; optional focus string |
| `/shake elide\|images` | Shake tool-result bulk. A bare `/shake` opens the picker |
| `/handoff [focus]` | Explicitly transfer context into a new session |
| `/context` | Context usage report |
| `/tools` | Tools visible to the model |
| `/jobs` | Background async jobs |
| `/todo …` | Todo list CRUD |
| `/browser …` | Browser tool mode |
| `/memory …` | Memory backend view/stats/clear/enqueue |
| `/copy` | Pick text or code from the conversation to copy |
| `/rephrase` | Ask for the last reply again, in plainer prose. Needs a finished reply to work from |
| `/lsp` | Show language server status |

## Auth and usage

| Command | Purpose |
| --- | --- |
| `/login [provider\|url]` | OAuth / API key login |
| `/logout [provider]` | Log out |
| `/usage show\|reset` | Provider rate limits (see [Non-interactive reset-credit listing](#non-interactive-reset-credit-listing)) |
| `/stats [<port>]` | Open the usage dashboard in a browser. The port is a plain integer and defaults to 3847; `veyyon stats` opens the same dashboard from a shell |
| `/changelog` | Open the release notes on the web |

### Non-interactive reset-credit listing

To inspect saved rate-limit resets without opening the terminal UI or starting a model turn, run the
bare `/usage reset` command in print mode with `--no-session`:

```sh
veyyon -p "/usage reset" --no-session
```

This read-only invocation queries OpenAI Codex and Anthropic accounts and consumes the input locally
without prompting the model. Passing an account selector after `reset` (an email, account ID, or
`active`, optionally prefixed with `openai-codex` or `anthropic`) attempts to **spend** a saved
reset credit instead of listing; keep scheduled read-only checks strictly bare.

For structured parsing, add `--mode json` to emit newline-delimited JSON (JSONL) on stdout:

```sh
veyyon -p "/usage reset" --no-session --mode json | jq -r 'select(.type == "command_output") | .text'
```

In `--mode json`, print mode may emit a session header line first (when the session manager has one)
and emits the slash command result as a single `{ "type": "command_output", "text": "..." }` record.
Text in `--mode json` passes through the provider payload redaction scrubber before it is written.
Because the command is consumed locally, no `agent_end` event is emitted.

Do not rely on exit code `0` alone in scripts or scheduled watchers: load failures, missing
accounts, and per-account lookup errors are all reported inside `command_output` text while the
command still returns consumed. Inspect `text` explicitly for:

- `Saved rate-limit resets:` followed by `- <Provider> <label>: <N> available` (or `unavailable (<error>)`), with ` (active)` on the session's active account
- `No OpenAI Codex or Anthropic accounts found. Sign in with /login in an interactive veyyon session to add one.`
- `Could not load saved resets: <reason>`

For OpenAI Codex accounts specifically, the `veyyon usage` subcommand also exposes JSON-formatted
reset-credit flags (`{ "accounts": [...] }` on list):

```sh
veyyon usage --reset-credits --provider openai-codex --json
```

Those subcommand flags reject other providers (only `openai-codex` is accepted) and cannot be
combined with `invalidate`, `--history`, or `--redeem`.

> **Redemption policy disclaimer:** This documentation describes CLI syntax and output handling
> only; it does not authorize spending or redeeming saved rate-limit resets. Earlier redemption
> thresholds or rules mentioned in historical issue text (including the original body of issue #974)
> are **not** current authorization for automated or scheduled redemption. Confirm current operator
> policy and obtain explicit authorization before enabling any redemption path.

## Extensions

| Command | Purpose |
| --- | --- |
| `/mcp …` | MCP server management |
| `/mcp notifications` | Show notification capabilities and subscriptions |
| `/plugins …` | Plugin browser |
| `/extensions`, `/status` | Extension Control Center dashboard. `/status` is an alias for it, not a session-status view |
| `/agents` (aliases `/cockpit`, `/hub`) | Open the agent dashboard: live agent roster and the agent-to-agent comms stream |
| `/ssh …` | SSH host setup. `add` takes the name and host by position, then `user <user>`, a plain port, and `key <keyPath>` in any order: see [Every argument is a plain word](#every-argument-is-a-plain-word) |
| `/hotkeys` | Active keybinding chords |
| `/collab …`, `/join`, `/leave` | Live collab sessions |
| `/share` | Share the session via an encrypted link (share server or secret gist) |

## Side agents and misc

| Command | Purpose |
| --- | --- |
| `/btw` | Ephemeral side question |
| `/tan` | Run a full background agent on tangential work |
| `/advisor …` | Show, configure, start or stop the advisor that reviews each turn |
| `/omfg` | Forge a TTSR rule from a complaint to stop a recurring behavior |
| `/vibe` | Toggle vibe mode (director + `vibe_*` worker tools) |
| `/retry` | Retry failed turn |
| `/debug` | Debug overlays |
| `/queue` | Queue follow-up message |
| `/drop` | Delete the current session and start a new one (dequeuing a queued message is the `alt+up` chord, not a slash command) |

## Every subcommand

The tables above write `…` where a command takes a subcommand. This is the full set, so a name is
findable without opening the picker. What each one does is on the picker row and in that feature's
own page; typing the bare command lists them with their descriptions.

| Command | Subcommands |
| --- | --- |
| `/setup` | `providers` |
| `/account` | `status`, `manager`, `switch`, `use`, `name`, `refresh`, `usage`, `login`, `logout` |
| `/goal` | `set`, `show`, `pause`, `resume`, `drop` |
| `/fast` | `on`, `off`, `status` |
| `/permissions` | `status`, `ask`, `ask-command`, `auto`, `yolo`, `plan`, `reset` |
| `/yolo` | `on`, `off`, `status` |
| `/cpu-limit` | `status`, `lift`, `reset` |
| `/secret` | `add`, `from-env`, `list`, `rm`, `clear`, `rename`, `value`, `scope`, `copy`, `extend`, `log`, `discard`, `help` |
| `/collab` | `start`, `view`, `status`, `stop` |
| `/browser` | `headless`, `visible` |
| `/todo` | `edit`, `copy`, `export`, `import`, `append`, `start`, `done`, `drop`, `rm`, `pending`, `reset` |
| `/session` | `info`, `delete` |
| `/usage` | `show`, `reset` |
| `/mcp` | `add`, `list`, `remove`, `test`, `reauth`, `unauth`, `enable`, `disable`, `smithery-search`, `smithery-login`, `smithery-logout`, `reconnect`, `reload`, `resources`, `prompts`, `notifications`, `help` |
| `/ssh` | `add`, `list`, `remove`, `help` |
| `/compact` | `summary` |
| `/shake` | `elide`, `images` |
| `/memory` | `view`, `stats`, `diagnose`, `clear`, `reset`, `enqueue`, `rebuild`, `mm list`, `mm show`, `mm refresh`, `mm history`, `mm seed`, `mm delete`, `mm reload` |
| `/plugins` | `list` |
| `/trust` | `approve`, `deny`, `forget` |
| `/advisor` | `status`, `configure`, `on`, `off`, `dump` |

Extension packages (for example swarm) register additional commands when installed. The live set is whatever the session registers; use `/help` or the command palette in the TUI. Status line: `/statusline` opens the Status Line settings group (see [Multi-agent monitoring](../features/cockpit.md)). Keybindings: `/hotkeys`. Memory: `/memory` and settings under the active memory backend.
