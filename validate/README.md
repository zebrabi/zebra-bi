# Directory validation test

Three small copies of the Zebra BI plugin, built to answer three questions with the **Validate** button of the Claude plugin directory. Nothing here is released, and nothing here is to be submitted. Delete this branch when the test is done.

| Folder | What it holds | The question |
| --- | --- | --- |
| `validate/a-baseline` | Four skills as Markdown, the remote MCP server, the icon, a README and a licence | Does the shape we plan to submit pass? |
| `validate/b-curl` | The baseline plus draft `story-pdf` and `story-artifact` skills that upload and download files with `curl` | Is the `curl` wording accepted? |
| `validate/c-excel` | The baseline plus `excel-visual`, with its Office.js script as a code block in a Markdown file | Can the Excel script ship as Markdown? |

The draft skills in `b-curl` describe a server export (`start_export`) that does not exist yet. Validation reads the text and does not run it.

## Steps for the organization Owner

For each of the three folders:

1. Open https://claude.ai/directory/manage and select **Submit new**, then **Plugin bundle**.
2. On the **Source** step enter:
   - Repository: `zebrabi/zebra-bi`
   - Plugin path: the folder, for example `validate/a-baseline`
   - Branch or tag: `test/directory-validate`
3. Select **Validate**. Note roughly how long the report takes.
4. Expand every finding and take a screenshot of the whole report.
5. Stop there. Do not continue to **Listing details** or **Review and submit**.

Afterwards, open each draft from **Submissions** and select **Delete draft**.

All three folders use the plugin name `zebra-bi`. A finding about the name on the second or third folder may only mean the first draft holds it.
