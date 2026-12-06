---
name: setup-doctor
description: >-
  Check whether this machine can author Zebra BI reports in Power BI, and say what it can and
  cannot verify. Run it before authoring, and again after installing a dependency. It
  reports Power BI Desktop, the .pbip project shape, Zebra visual registration, licence state,
  Node and git, the validator, the Desktop Bridge, the resulting verification tier, and any conflict with
  the user's own instruction files. Use when the user says "check my setup", "is this machine
  ready", "why is the validator not running", "which tier am I on", "zebra bi doctor", or when
  authoring has just failed for a reason that looks environmental.
---

# Setup doctor

Work out what this machine can do, say so plainly, and leave a record. Ten checks. Each returns
**pass**, **fail** or **capability**, and every failure carries one sentence on how to fix it.

**Run all ten before reporting**, not stopping at the first failure: they cost seconds, ten round
trips through a human cost an afternoon. **This runs with nothing installed**, which is why the
doctor is a skill rather than a tool: a tool could not report that Node is missing.

## The three states, and why the third exists

| State | Means |
|---|---|
| **pass** | Works. Say nothing beyond the tick. |
| **fail** | Authoring will not work, or will produce a wrong report. Give the fix. |
| **capability** | The machine is missing something optional. A smaller product, not a broken one. |

A missing capability is not an error: without Node the plugin authors without the validator, as
before it existed. **Say which of the two products is running**, because a user on the smaller one
reads its gaps as defects.

## The checks

### 1. Power BI Desktop present — *capability*

Windows only. Look for the exe or the Store build:

```
%LOCALAPPDATA%\Microsoft\WindowsApps\PBIDesktopStore.exe
%ProgramFiles%\Microsoft Power BI Desktop\bin\PBIDesktop.exe
```

Absent means no local render, screenshot or bridge. Authoring still works; the service can render:
report-publishing's `references/service-verify.md` covers that route and what it cannot prove.
Point at AppSource or the Microsoft Store. On macOS or Linux, report a capability and name the
service route.

**Both builds present: give each version on this line** (`Get-AppxPackage
Microsoft.MicrosoftPowerBIDesktop` for the Store build, whose alias exe carries none). Seen once:
a 2024 build opened a `compatibilityLevel` 1606 model as a blank white window (no title, no
`msmdsrv`, no dialog), which reads as a broken model. Say the launch recipe starts the Store
build, and that a double-clicked `.pbip` may open the other.

### 2. The `.pbip` project shape — *fail*

Check the named project holds a `.pbip` file, one `*.Report` and one `*.SemanticModel` directory.
If `validate_report` is available, let it answer this along with everything else it checks. If no
project is named, list the candidate `.pbip` files and the project open in Desktop (its window
title), check the open one, and **say which you checked**. A model with no tables yet is a
scaffold: report it as such, checks 5 and 6 not run, never as fails.

More than one `*.Report` or `*.SemanticModel` in a directory is worth saying out loud: tooling
tends to inspect only the first.

### 3. Zebra visuals available, and by which mechanism — *fail*

Read `definition/report.json` and any existing visual. Three mechanisms, never mixed:

| | Mechanism | Where it lives |
|---|---|---|
| 1 | AppSource / public | `publicCustomVisuals: ["<GUID>"]` |
| 2 | Embedded / file-import | a `resourcePackages` entry of type `CustomVisual` |
| 3 | Organizational store | a `resourcePackages` entry of type `OrganizationalStoreCustomVisual` |

**If the report already uses Zebra visuals, copy that shape exactly**, and report which mechanism
is in use. None present is fine on a fresh report.

Nothing needs installing: Desktop fetches an AppSource visual by GUID, even one never added. If one
comes back unresolved (*"add it to this report first"*), **restart Desktop** first (its registry
loads at startup), then *Get more visuals → Zebra BI → Add*; the seed only for org-store-only tenants.

### 4. Licence state — *routed, not pass/fail*

Answered by a render: an unlicensed visual shows a **Free** footer with *"Enter license key"*.

| State | What to do |
|---|---|
| Licensed | Carry on |
| Free, user has a key | Write into every Zebra visual, render once, keep it — `references/licence-and-trial.md` |
| Free, no key | Offer the trial (UTM link; EULA and privacy links first) — same reference |

Never tick a consent box or author a key the user did not give you.

### 5. Scenario measures present — *fail*

If `profile_project` is available, call it and read `scenarios`: it pairs structurally, so
`Revenue` + `Revenue PY` counts. Without the tool, look for a measure per scenario (AC, PL, PY)
**or** a base measure with a PY, PL or FC twin. Naming the actual `Revenue` is not a fail.

Without a pair, no variance: `Values` and `Plan` are separate wells needing separate fields, a
single `Scenario` column cannot feed both, and every variance column ends up empty **while the page
still looks finished**, which is why this is a fail. The fix is three lines of DAX; offer to write
them or let the user.

⚠️ **Presence is not correctness.** With Desktop open, check they evaluate:
`EVALUATE ROW("ac", [AC], "py", [PY])`. A broken measure still lists; it fails only on the page,
as *"Something's wrong with one or more fields"*, taking the whole visual with it. An error is a
**fail** naming the measure. Desktop closed means the check could not run, not a pass. Needs no
Node and no Bridge; recipe in the authoring skill's `references/verify-loop.md`.

### 6. Calendar marked as the date table — *fail*

The model needs a date table, marked: in TMDL `dataCategory: Time` on the table **plus** a column
carrying `isKey`. Either alone does not do it.

Without it, `PreviousYear` and `Forecast` are silently meaningless: prior year equals actual, the
delta reads a flat 0.0%, and nothing on screen says so. If a table looks like the calendar but
is not marked, say that: it is a different fix from "there is no calendar".

### 7. Node.js and git — *capability*

`node --version`. Node 20 or later.

Absent is not an error. It gates two optional things: our validator and Microsoft's modelling
server. Report a capability and what is unavailable. **Do not install anything and do not retry.**

**Not on PATH is not absent.** If `validate_report` is in your tool list, Node is running. A
shell started before a winget install has a stale PATH, so before reporting absent search with no
depth limit under `%LOCALAPPDATA%\Microsoft\WinGet\Packages\OpenJS.NodeJS*` and
`%ProgramFiles%\nodejs`; a hit is *installed, not on this shell's PATH*.

Git: `git --version` passes in Git Bash even when the host's own PATH has no git, so check that a
folder on the Machine or User `Path` holds `git.exe`. If none does and
`%ProgramFiles%\Git\cmd\git.exe` exists: *git installed, not on PATH; marketplace add fails*, fix
in INSTALL.md. No git anywhere: INSTALL.md's release zip.

### 8. The Zebra validator — *capability*

Is `validate_report` in your tool list? If yes, say so: it changes what the agent catches before a
render. **Report the rule count the tool returns, not one from this page.** Node present but the
tool missing means the server is not starting, a different problem from Node absent. Say which.

### 9. The Desktop Bridge — *capability, with a second act*

Call `application.state.get/v1` over the named pipe:

```
\\.\pipe\pbi-desktop-bridge-<PBIDesktop pid>
```

A healthy call answers in well under a second. **Time out generously and report "did not answer"
rather than "not available"**: a tired Desktop can look absent when it is not.

If it is missing, do not just report it. It is an official Microsoft preview feature, *"Enable
external tool access to Power BI Desktop through secure local APIs"*, on by default since June
2026. Show where the setting is, ask the user to restart Desktop, then **check again**.

### 10. Instruction-file conflicts — *fail, and the one that can do harm*

Read the user's instruction files, global and project, for anything that contradicts this skill,
such as a rule never to write files, or a different report convention.

**Never write to those files without explicit approval.** Show the exact change and wait: this is
the only check that can modify work that is not ours.

## The verification tier

Derive it from checks 8 and 9 only:

| Tier | Requires | What you can verify |
|---|---|---|
| 1 | Microsoft's modelling MCP server | DAX through the supported path |
| 2 | The bridge answers | Bridge verification, about a second per round trip |
| 3 | Neither | Cold restart per page, structural checks only |

With no Desktop there is no local tier: name the service route instead.

**Probe tier 1, never infer it.** `fabric-skills` and `powerbi-authoring` are separate bundles, so
a user with the general Fabric bundle has neither.

**Report the validator separately from the tier**: it changes what the agent knows while
authoring, not how the result is verified.

**Announce a downgrade.** A tier the plugin states reads as a platform difference; one it quietly
drops to reads as our bug.

## Reporting

One line per check, failures with the fix, then the tier and which product is running.

```
Power BI Desktop        pass
.pbip project shape     pass    Sales.pbip, open in Desktop
Zebra visuals           pass    AppSource GUIDs
Licence                 trial   see references/licence-and-trial.md
Scenario measures       FAIL    no AC/PL/PY measures — variance will be empty. Fix: 3 lines of DAX.
Calendar date table     FAIL    Calendar exists, not marked. Add dataCategory: Time + isKey.
Node.js and git         pass    node v22.22.3, git on PATH
Zebra validator         pass    79 rules
Desktop Bridge          pass    answered in 0.2s

Tier 2. Validator running.
```

Keep a short record for support: checks passed and failed, plugin version, tier, whether the
validator ran. **No report content and no file paths outside the project.**

## Two rules for the whole run

**Do not claim what you did not check.** If a check could not run, say it could not run. "Pass"
and "not looked at" are different answers. A probe the host's permission mode refused is *not run: blocked by permission*, with
the command to approve; it is neither a fail nor "did not answer".

**Re-run after any change.** The answer moves when the user installs Node or enables the preview
feature.
