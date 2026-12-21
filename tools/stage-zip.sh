#!/usr/bin/env bash
# Stages the folder the full release ZIP is zipped from, and tools/openai-zip.sh cuts the OpenAI ZIP from.
#
#   tools/stage-zip.sh <commit> <new-folder>
#
# The repository keeps the plugin in parts, because the Anthropic directory reviews one folder:
# plugins/zebra-bi/ (charts and stories), plugins/zebra-bi-power-bi/ (the Power BI skills and the
# checker) and report-builder/ (the report builder's server and pages). The ZIPs carry them as one
# plugin, laid out as it was before the parts were separated, so this script puts them back together:
#
#   plugins/zebra-bi/                 everything, at the top
#   plugins/zebra-bi-power-bi/        skills/, mcp/ and LICENSE-ZEBRA-AGENT-SKILLS
#   report-builder/                   scripts/ and assets/ (not its skill)
#   the repository root               install.ps1 and the user documents; its README replaces the folder's
#   .mcp.json                         both plugins' servers in one file
#   plugin.json, .claude-plugin/      the chart and story plugin's, with the Power BI part named again
#
# Release and validate both run this, so the ZIP a pull request checks is the ZIP a release builds.
# Needs bash, git, tar and jq.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <commit> <new-folder>" >&2
  exit 2
fi
rev=$1
stage=$2
main=plugins/zebra-bi
power_bi=plugins/zebra-bi-power-bi
cd "$(dirname "$0")/.."
mkdir "$stage" # fails when it exists: the stage starts empty

git archive "$rev:$main" | tar -x -C "$stage"

# No part may replace a file another part put there: a clash would ship one of the two silently.
overlay() { # <tree> <path>...
  local tree=$1 path
  shift
  for path in $(git ls-tree -r --name-only "$rev:$tree" -- "$@"); do
    test ! -e "$stage/$path" || { echo "::error::$tree/$path would replace $path from another part"; exit 1; }
  done
  git archive "$rev:$tree" -- "$@" | tar -x -C "$stage"
}
overlay "$power_bi" skills mcp LICENSE-ZEBRA-AGENT-SKILLS
overlay report-builder scripts assets

# Extracted last on purpose: the full root README replaces the folder's short one.
git archive "$rev" -- install.ps1 README.md POWER-BI.md INSTALL.md SECURITY.md | tar -x -C "$stage"

# Claude's server list for the one plugin: the hosted server, then the checker. Both entries use paths
# under ${CLAUDE_PLUGIN_ROOT}, which is the top of the ZIP.
jq -s '{mcpServers: (.[0].mcpServers + .[1].mcpServers)}' \
  <(git show "$rev:$main/.mcp.json") <(git show "$rev:$power_bi/.mcp.json") > "$stage/.mcp.json"
test "$(jq -r '.mcpServers | keys_unsorted | join(",")' "$stage/.mcp.json")" = "zebra-bi,zebra-bi-reports" \
  || { echo "::error::the staged .mcp.json must list zebra-bi and zebra-bi-reports"; exit 1; }

# The manifests come from plugins/zebra-bi/, which no longer describes the Power BI part. This ZIP
# carries it, so say so, in the words the manifests used while the plugin was one folder.
# tools/openai-zip.sh removes the same sentence from plugin.json and fails when it is not there.
power_bi_sentence=" It also authors Zebra BI reports in a Power BI project (PBIP) and checks them before Power BI Desktop opens them."
for manifest in plugin.json .claude-plugin/plugin.json; do
  jq --arg s "$power_bi_sentence" '.description += $s' "$stage/$manifest" > "$stage/$manifest.tmp"
  mv "$stage/$manifest.tmp" "$stage/$manifest"
done
jq '.keywords += ["power-bi", "pbip", "report-authoring"]' "$stage/.claude-plugin/plugin.json" > "$stage/.claude-plugin/plugin.json.tmp"
mv "$stage/.claude-plugin/plugin.json.tmp" "$stage/.claude-plugin/plugin.json"
