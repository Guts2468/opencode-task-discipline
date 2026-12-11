# Task Discipline for OpenCode

Task Discipline keeps OpenCode's todo list visible during a session, restores items silently dropped from partial todo updates, and resumes an idle session with unfinished work. It pauses on a question or an abort and cancels a pending continuation when a new user turn begins. With the default settings, three accepted continuations without a reduction in unfinished todos trigger a reconciliation prompt. Other tools are gated while the session is stalled. `todowrite` remains available.

## Install

Tested with OpenCode 1.19.0 in a persistent server session. The plugin uses the server hooks. A one-shot `opencode run` can exit before the continuation delay expires.

Clone this repository and copy the plugin into OpenCode's global plugin directory, then restart OpenCode.

```sh
mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugin"
cp task-discipline.ts "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugin/"
```

If you already use an automatic todo continuation hook, disable one of the two hooks to avoid duplicate continuations.

## Configure

Optional settings go in `~/.config/opencode/task-discipline.json`. Restart OpenCode after editing the file. The values below are the defaults.

```json
{
  "enabled": true,
  "anchor": true,
  "repair": true,
  "continue": true,
  "skipWhenQuestion": true,
  "stallBlock": true,
  "maxContinuations": 3,
  "idleDelayMs": 1200,
  "logEnabled": true
}
```

`maxContinuations` is a positive integer and counts consecutive accepted attempts without todo progress. Set `stallBlock` to `false` to stop auto-continuation at the limit while keeping tools available. Set `continue` to `false` to keep anchoring and repair without automatic turns. Set `enabled` to `false` or remove the plugin file to disable the plugin.

Progress is measured by the number of unfinished todos. Question detection checks for a trailing question mark. Automatic turns can use model credits. Hooks log activity to `~/.local/share/opencode/log/task-discipline.log` when logging is enabled. The plugin honors `XDG_CONFIG_HOME` for settings and `XDG_DATA_HOME` for logs.

## Test

Run the hook regression tests with Bun.

```sh
./tests/run.sh
```
