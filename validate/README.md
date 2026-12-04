# Directory validation test

Three small copies of the Zebra BI plugin, built to answer three questions (plus a control run on the repository root) with the **Validate** button of the Claude plugin directory. Nothing here is released, and nothing here is to be submitted. Delete this branch when the test is done.

| Folder | What it holds | The question |
| --- | --- | --- |
| `validate/a-baseline` | Four skills as Markdown, the remote MCP server, the icon, a README and a licence | Does the shape we plan to submit pass? |
| `validate/b-curl` | The baseline plus draft `story-pdf` and `story-artifact` skills that upload and download files with `curl` | Is the `curl` wording accepted? |
| `validate/c-excel` | The baseline plus `excel-visual`, with its Office.js script as a code block in a Markdown file | Can the Excel script ship as Markdown? |

The draft skills in `b-curl` describe a server export (`start_export`) that does not exist yet. Validation reads the text and does not run it.

## Steps for the organization Owner

Four validations, each its own run of the form. Run the control first.

| Run | Plugin path | Branch or tag | What we expect |
| --- | --- | --- | --- |
| 0, the control | leave empty (the repository root) | the branch submitted before, `main` | The same two refusals as the rejected v1.2.0: a local MCP server and files outside the allowed list |
| 1 | `validate/a-baseline` | `test/directory-validate` | Nothing blocking |
| 2 | `validate/b-curl` | `test/directory-validate` | To find out |
| 3 | `validate/c-excel` | `test/directory-validate` | To find out |

The control tells us whether **Validate** applies the rules that refused v1.2.0. If it comes back clean, the other three results prove nothing. For the control, the portal may open the existing rejected submission instead of a new one; validate it there.

For each run:

1. Open https://claude.ai/directory/manage and select **Submit new**, then **Plugin bundle**.
2. On the **Source** step enter the repository `zebrabi/zebra-bi` and the plugin path and branch from the table.
3. Select **Validate**. Note roughly how long the report takes.
4. Expand every finding and take a screenshot of the whole report.
5. Stop there. Do not continue to **Listing details** or **Review and submit**.

Afterwards, open each new draft from **Submissions** and select **Delete draft**. Leave the rejected v1.2.0 submission as it is.

All three folders use the plugin name `zebra-bi`. A finding about the name on the second or third folder may only mean the first draft holds it.

## Round 2

Round 1 flagged one thing: `skills/story-artifact/SKILL.md` in `validate/b-curl`, for a download-and-run pattern (it downloaded an archive and unpacked it). The skill now downloads one HTML page and unpacks nothing. The icon in `validate/b-curl` also moved to `.claude-plugin/icon.png`, as the report asked.

One run is enough: **Validate** `validate/b-curl` on `test/directory-validate` again, at the newest commit. We expect the download-and-run warning and the icon note to be gone.
