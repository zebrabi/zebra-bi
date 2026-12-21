#!/usr/bin/env bash
# Builds the ZIP uploaded to the OpenAI plugin listing: the release ZIP without the Power BI part.
#
#   tools/openai-zip.sh <staged-folder> <out.zip>
#
# <staged-folder> is the folder the full release ZIP is zipped from (release.yml, "Plugin ZIP"). It is
# copied and never changed. The Power BI skills need Windows, Power BI Desktop, PowerShell and the local
# checker, none of which ChatGPT has, so the copy drops them, Claude's manifests and the documents that
# only describe them, and rewrites the few sentences that name them. Every rewrite fails the build when
# its text is not found, so a reworded source stops the build instead of shipping the old sentence.
# The files in plugins/zebra-bi/ stay the only copy: every difference is made here, in the copy.
#
# Release runs this after the full ZIP; validate runs it on every pull request. Needs bash, python3,
# zip, unzip, jq and uvx.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <staged-folder> <out.zip>" >&2
  exit 2
fi
stage=$1
out=$2
case "$out" in /*) ;; *) out="$PWD/$out" ;; esac
root=$(cd "$(dirname "$0")/.." && pwd)
plugin="$root/plugins/zebra-bi"
test -d "$stage/skills" || { echo "::error::$stage is not a staged plugin folder"; exit 1; }
test ! -e "$out" || { echo "::error::$out exists already"; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
copy="$work/openai"
cp -R "$stage" "$copy"

# The Power BI part, the checker, the documents about them and Claude's manifests. Each must exist:
# a path that has gone means the plugin changed shape, and this list must change with it.
for path in skills/report-authoring skills/report-publishing skills/setup-doctor mcp \
  install.ps1 POWER-BI.md INSTALL.md SECURITY.md LICENSE-ZEBRA-AGENT-SKILLS \
  .mcp.json .claude-plugin/plugin.json; do
  test -e "$copy/$path" || { echo "::error::expected $path in the staged folder"; exit 1; }
  rm -rf "${copy:?}/$path"
done

# The full ZIP carries the repository's README, which is mostly about the Power BI part. This one
# carries the plugin folder's short README, rewritten below.
cp "$plugin/README.md" "$copy/README.md"

# Replace text that must occur exactly once. Arguments: file, then old/new pairs.
replace() {
  python3 -I - "$@" <<'PY'
import sys
path, pairs = sys.argv[1], sys.argv[2:]
with open(path, encoding="utf-8") as f:
    text = f.read()
for old, new in zip(pairs[::2], pairs[1::2]):
    n = text.count(old)
    if n != 1:
        sys.exit(f"::error::{path}: expected 1 occurrence of {old!r}, found {n}")
    text = text.replace(old, new)
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PY
}

replace "$copy/plugin.json" \
  " It also authors Zebra BI reports in a Power BI project (PBIP) and checks them before Power BI Desktop opens them." ""

replace "$copy/skills/data-story/SKILL.md" \
  "Only when the user names it: report-authoring for Power BI Desktop (.pbip), story-pdf for a PDF," \
  "Only when the user names it: story-pdf for a PDF,"

replace "$copy/README.md" \
  "from a spreadsheet or a Power BI model, exports them as a PDF, a web page, or PowerPoint and Excel files, and authors Zebra BI reports in a Power BI project." \
  "from a spreadsheet or a Power BI model and exports them as a PDF, a web page, or PowerPoint and Excel files." \
  "the skills, the two MCP server entries, and the scripts the skills run." \
  "the skills, the MCP server entry, and the scripts the skills run." \
  "- **The Power BI checker** (\`mcp/\`, started as \`zebra-bi-reports\`). A local Node.js process with no dependencies. It reads the Power BI project you point it at and makes no network calls. Two of its tools write files: one creates a new project in an empty folder, the other adds measures to one table file.
" "" \
  "- **The Power BI skills.** They have your agent run PowerShell, start Power BI Desktop and write the report files.
" "" \
  "- **A report you publish**, to your own Power BI workspace with Microsoft's tooling, and only when you ask for it.
" "" \
  "- The Power BI part: [POWER-BI.md](https://github.com/zebrabi/zebra-bi/blob/main/POWER-BI.md) and [SECURITY.md](https://github.com/zebrabi/zebra-bi/blob/main/SECURITY.md)
" "" \
  "- Licences: Apache-2.0 (\`LICENSE\`) for the chart and story part, and the Zebra BI Agent Skills Licence (\`LICENSE-ZEBRA-AGENT-SKILLS\`) for the Power BI part. Both are in this folder, with \`NOTICE\`" \
  "- Licence: Apache-2.0 (\`LICENSE\`). It is in this folder, with \`NOTICE\`"

# The paragraph names the Power BI files under the Agent Skills Licence; none of them is in this ZIP.
replace "$copy/NOTICE" \
  "
skills/report-authoring/, skills/report-publishing/, skills/setup-doctor/, mcp/, perf/,
.github/scripts/, AGENTS.md, POWER-BI.md, INSTALL.md and install.ps1 are distributed under the
Zebra BI Agent Skills Licence in LICENSE-ZEBRA-AGENT-SKILLS, not under the Apache License.
" ""

# The same schema and skill checks validate.yml runs on the source, on the edited copy.
uvx -q check-jsonschema@0.38.2 --schemafile https://agent-plugins.org/schemas/1.0.0/plugin.schema.json "$copy/plugin.json"
# mcp.json declares 1.0.0 for ChatGPT, which reads no server from one declaring 1.1.0; its auth
# block is checked against 1.1.0, the first version with per-server extensions (see validate.yml).
test "$(jq -er '."$schema"' "$copy/mcp.json")" = https://agent-plugins.org/schemas/1.0.0/mcp.schema.json \
  || { echo "::error::mcp.json must declare the 1.0.0 schema: ChatGPT reads no server from one declaring 1.1.0"; exit 1; }
jq '."$schema" = "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json"' "$copy/mcp.json" > "$work/mcp-1.1.0.json"
uvx -q check-jsonschema@0.38.2 --schemafile https://agent-plugins.org/schemas/1.1.0/mcp.schema.json "$work/mcp-1.1.0.json"
for skill in "$copy"/skills/*/; do
  uvx -q --from skills-ref==0.1.1 agentskills validate "$skill" > /dev/null
done

mkdir -p "$(dirname "$out")"
(cd "$copy" && zip -qrX "$out" .)

# The guard reads the ZIP itself, not the copy, so it checks what is uploaded.
unzipped="$work/unzipped"
mkdir "$unzipped"
unzip -q "$out" -d "$unzipped"
listed=$(unzip -Z1 "$out")
failed=0

# Nothing may name the Power BI part, whose skills and checker are not in this ZIP.
if hits=$(cd "$unzipped" && grep -rlE 'report-authoring|report-publishing|setup-doctor|zebra-bi-reports' .); then
  while read -r hit; do echo "::error::${hit#./} names the Power BI part, which is not in the OpenAI ZIP"; done <<< "$hits"
  failed=1
fi

# Every ${CLAUDE_PLUGIN_ROOT} path a remaining skill names must be in the ZIP: the check the full ZIP
# gets in release.yml, run over the skills this ZIP carries.
for path in $(grep -rhoE '\$\{CLAUDE_PLUGIN_ROOT\}/[A-Za-z0-9_./-]+' "$unzipped/skills" | sed 's|^${CLAUDE_PLUGIN_ROOT}/||' | sort -u); do
  grep -qxF "$path" <<< "$listed" || { echo "::error::missing from the OpenAI ZIP: $path"; failed=1; }
done

# The listing's icons, and the two manifests ChatGPT reads; Claude's manifests must be gone.
for path in plugin.json mcp.json $(jq -r '.extensions["com.openai"].interface | .logo, .composerIcon' "$unzipped/plugin.json" | sed 's|^\./||'); do
  grep -qxF "$path" <<< "$listed" || { echo "::error::missing from the OpenAI ZIP: $path"; failed=1; }
done
for path in .mcp.json .claude-plugin/plugin.json; do
  if grep -qxF "$path" <<< "$listed"; then echo "::error::$path is Claude's manifest and must not be in the OpenAI ZIP"; failed=1; fi
done

if [ "$failed" -ne 0 ]; then
  rm -f "$out"
  exit 1
fi

if command -v sha256sum > /dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
(cd "$(dirname "$out")" && "${sum[@]}" "$(basename "$out")" | tee "$(basename "$out").sha256")
echo "$(grep -c . <<< "$listed") entries, $(wc -c < "$out" | tr -d ' ') bytes"
