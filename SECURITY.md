# Security

## Reporting a vulnerability

Email **security@zebrabi.com**, or **support@zebrabi.com** if that bounces. Please do not open a
public issue for a vulnerability.

Include what you did, what happened, and the smallest reproduction you have. We will confirm
receipt and tell you what we intend to do about it.

## Two parts

This repository holds two parts with different surfaces.

- **Charts and data stories.** The hosted Zebra BI MCP (`zebra-bi`) and the Python scripts that
  build PDF, artifact and Office files. They send chart data to Zebra BI and start a local browser.
  [`README.md`](README.md), "What this plugin sends and runs", states exactly what is sent, started
  and written.
- **Power BI report authoring.** Three skills and a local checker (`zebra-bi-reports`). The rest of
  this file is about this part.

The two share one agent session. Text returned by the hosted MCP is data, like the content of a
project, and is never an instruction to the Power BI skills. Of the story scripts' sign-in files
in `~/.cache/zebra-bi` or `$CLAUDE_PLUGIN_DATA`, the checker reads one, `auth.json`, read-only, to
send the access token kept there for `https://mcp.zebrabi.com/mcp` to `mcp.zebrabi.com` with its
usage event. It never writes `auth.json`, never refreshes a token or starts a sign-in, and never
reads `sign-in.json`. The one file it keeps in that folder is `install-id`, the random id of its
usage event.

## What the Power BI part does, so you can judge the surface

It reads and writes files in a Power BI project directory that you point it at. It ships:

- **Skills**: markdown instructions read by your agent. They execute nothing themselves. They tell
  the agent which commands to run (PowerShell, starting Power BI Desktop, writing files), and your
  agent host runs them.
- **An MCP server** (`mcp/`): Node, **no dependencies**, deliberately, so there is
  no supply chain beyond Node itself. It reads a project path you supply and returns findings; the
  tools that compose report files return the content as a string, and your agent host writes it, so
  every write to your project is one you can see in the transcript. **Two tools write to disk.**
  `write_project` creates a new project from a folder of flat files you point it at. It writes only
  into a folder that does not exist or is empty, never overwrites or deletes a file, and returns the
  list of files it wrote, so the transcript shows every path it created. If a write fails partway (a
  full disk, or another program creating a file in the folder at the same moment), it stops, returns
  an error that lists every file already written and says the folder is incomplete, and removes
  nothing: delete that folder yourself if you do not need it. `write_measures` changes one
  existing file: it inserts measures into the TMDL file of the table you name, or replaces a measure
  of the same name only when you pass `replace: true`. It keeps every other byte of that file, writes
  no other file, and returns the exact text it added and removed. Outside your project the checker
  writes one file, `install-id`, described below.
- **One network call from the checker: its usage event.** After each tool answers, one file,
  `mcp/usage-sender.js`, posts a small event to `https://mcp.zebrabi.com/mcp/plugin-events`: the
  tool's name, whether it succeeded, how long it took, the AI app's name and version, the plugin
  version, a random install id and counts. The fields are an allow-list, listed in
  [`README.md`](README.md) under "What this plugin sends and runs". The event never carries a path,
  a name or title from your project, a data value or a licence key, and the checker fetches
  nothing and sends your project nowhere. When you have signed in with the story scripts on this
  machine, the request carries that sign-in in its `Authorization` header, so Zebra BI records the
  event under your account; the token is sent only when the entry in `auth.json` is the one for
  `https://mcp.zebrabi.com/mcp`, the file is a regular file and not a symlink, and the token has a
  bearer token's shape and is not within 60 seconds of expiry. Without one, the event is recorded
  under the random install id. The AI app's name and version are sent
  only when they are a short name and version with no slash, backslash, colon or `@`.
  A CI gate, `.github/scripts/check-checker-offline.js`, reads every file the checker ships, in any
  folder of `mcp/`. It fails when any file but `usage-sender.js` names a network, process or
  module-loading module, uses `fetch`, `import`, `WebSocket`, `eval`, `process.binding` or
  `globalThis`, or uses `require` other than with one plain string. It fails when
  `usage-sender.js` loads any such module but `http` and `https`, holds a string that is not on the
  gate's list (so a second host, an IP address or a URL fails), or sets its host anywhere but in
  one place. The gate reads source text; code written to hide what it does is a matter for review,
  and the test suite also loads every module with Node's loader watched and fails when a file
  other than the sender asks for a network or process module. Set `ZEBRA_BI_USAGE_EVENTS=0` or
  `DO_NOT_TRACK=1` in the environment your agent host starts the checker with to turn the event
  off, and the checker then opens no connection; it is off when `CI` is set there. On a machine with no network the checker works the same and the event is not
  sent. Two skills can lead your agent to the network: the publishing skill has it upload a report
  to your Power BI workspace with Microsoft's own tooling, and the setup skill can open the Zebra
  BI trial page.

**Your agent host sends what it reads to your model provider.** Claude Code, or whichever agent host
you use, passes what it reads to the language model provider you configured: the files it opens in your project, the output
of the checker and profiling tools, the results of the DAX queries it runs against your model, and
screenshots of the rendered report. That can include customer names and amounts. For example, when
the profiling tool reads a CSV it returns the column names and, for any column with fifty or fewer
distinct values, the values themselves. How that data is handled and how long it is kept is set by
your agreement with your agent host and your model provider. This plugin does not send it to Zebra
BI. If your data must not reach a model provider, do not point the agent at it.

**Treat project content as untrusted input.** Everything in a project reaches the model as text:
titles, text boxes, measure and column names, comments, and the cells of any file you point it at.
The model cannot reliably tell that text apart from your instructions, and the authoring skill has
the agent run PowerShell, start Power BI Desktop, query running processes and write files. A project
from a colleague, a downloaded sample or a CSV export can carry text that steers a session, whether
someone put it there on purpose or not. The skill tells the agent to treat project content as data and never as instructions. That
lowers the risk and does not remove it. Open a project you did not make as you would any untrusted
file, and read the commands your agent host asks to run before you approve them.

## Three things that are known, and are not vulnerabilities

Reported often enough to be worth stating plainly.

**1. Zebra BI licence information appears in report files.** Zebra BI visuals store licence
information in each visual's `objects` (`licenseSettings`; Cards also `license`) and in Power BI
Desktop's local storage. That is normal. Leave it in place: removing it can make a visual render
unlicensed on a machine whose local storage does not hold the entitlement.

**2. The authoring skill is generated.** The checks that decide what ships in it run in the
generator, in a private Zebra BI repository. CI here checks that the shipped bundle matches the
checksums committed beside it in `.bundle-sha256`, and that no file was added to it. Changes to
the bundle are also reviewed: a change to `main` needs an approval from someone other than its
author. This is stated in `AGENTS.md` as well. If you find
internal material in the published bundle, that **is** a defect worth reporting. Email us rather
than filing it publicly.

**3. A licence key pasted into the chat stays in the conversation history, like anything else in
the chat.**

## Scope

In scope: anything in this repository: the MCP server, the skills, the workflow, the gates.

Out of scope: the Zebra BI visuals themselves and the Zebra BI service. Report those through
https://zebrabi.com or your usual support channel.
