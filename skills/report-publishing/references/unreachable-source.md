<!-- Summary: Publishing a model whose source the service cannot reach — embedded rows that refresh with no gateway, the .pbix Imports route, and why the published dataset is a snapshot. -->
# When the service cannot reach the model's source

Read this when section 3 of the skill sent you here: the report is correct, the data is real on your
machine, and the source behind it is a personal OneDrive or SharePoint workbook, a path on your own
disk, or a database with no gateway.

## Why the definition route fails here

A report definition is text. It describes visuals and a model; it contains no rows. The service
loads the rows by running the model's source, and it cannot run a source it cannot reach. So the
publish succeeds, the report renders its layout, every visual is empty, and a refresh call fails on
the source rather than on anything you wrote. Nothing in the definition is wrong, so a definition
diff costs an hour and finds nothing.

## Embed the rows

A project that `write_project` created from flat files already holds its rows, as calculated
`DATATABLE` partitions, and needs nothing from this section: publish it and refresh as in section 3.

When the data is small and changes only when you rebuild the model, put the rows in the model
itself, the way Power BI Desktop's Enter data does. The model then has no external source: the
service refreshes it with no gateway, and the definition route works unchanged, `updateDefinition`
included.

Each table gets an M partition over its own rows, stored as a JSON array of arrays, compressed with
raw deflate and encoded as base64:

```
	partition Sales = m
		mode: import
		source =
				let
				    Rows = Json.Document ( Binary.Decompress ( Binary.FromText ( "<base64>", BinaryEncoding.Base64 ), Compression.Deflate ) ),
				    Source = Table.FromRows ( Rows, { "Period", "Scenario", "Amount" } ),
				    Typed = Table.TransformColumnTypes ( Source, { { "Period", type text }, { "Scenario", type text }, { "Amount", type number } }, "en-US" )
				in
				    Typed
```

The payload, in Python:

```python
raw = json.dumps(rows, separators=(",", ":")).encode("utf-8")
co = zlib.compressobj(9, zlib.DEFLATED, -15)   # -15: raw deflate, no zlib header
payload = base64.b64encode(co.compress(raw) + co.flush()).decode()
```

Indent the query as in this example, two levels below `source =`. Then publish through the
definition route, refresh as in section 3, and prove the data with one `executeQueries`. A model of
about 5,000 rows in 13 tables was published this way twice, refreshed with no gateway, and its
published figures matched the source.

## Publish the `.pbix`

A `.pbix` carries the loaded model beside the report, so it needs no source at the far end:

```
POST https://api.powerbi.com/v1.0/myorg/groups/{workspaceId}/imports
     ?datasetDisplayName=<name>.pbix&nameConflict=CreateOrOverwrite
Content-Type: multipart/form-data     -- the .pbix as the single part
```

Measured at about three seconds for a 20,000-row model. A Fabric-scope token was accepted by
`api.powerbi.com`, so the Fabric CLI substitute in the skill covers this call too.

Then prove the data the same way as any other publish: one `executeQueries` against the **published**
model, compared against the source file rather than against another visual.

## The same route when Microsoft's plugin cannot be installed

An organisation that allows only the official marketplace, or a machine with no
`~/.claude/plugins/repos/` at all, refuses `/plugin marketplace add microsoft/skills-for-fabric`.
Do not stop there: the Imports call above needs no plugin and has been run end to end with data
(the published model's `COUNTROWS`, revenue and prior-year figures matched the local oracle
exactly). The token is the Fabric CLI's own — `pip install ms-fabric-cli`, `fab auth login`, then
read the cached token rather than asking for a second sign-in. **Git integration is not the
fallback**: the GitHub provider is commonly off at tenant level while Azure DevOps is on, and the
Items API rejects a `byPath` dataset reference, so a PBIP pushed through git arrives as a report
with no model it can bind to.

Two things block the GitHub connection before that, so do not retry it blind. Fabric refuses the
GitHub CLI's OAuth token for the connection (*"Unexpected PAT detected"*, asking for a classic or
fine-grained personal access token) and accepts a classic personal access token, which the person
has to create. With that token, `git/connect` can answer `403` *"The tenant administrator has not
enabled the specified Git provider type"*. The tenant setting behind it is **Users can sync
workspace items with GitHub repositories**, which Microsoft documents as off by default and as
delegable to capacity and workspace admins, so a narrower grant may be enough. The same call with
the Azure DevOps provider gets past that gate, so the `403` names the provider, not git integration
as a whole. That the setting clears the `403`, and whether git sync keeps a `byPath` reference, are
not confirmed; check both before relying on this route.

## Two things to say when you hand over the URL

- **It is a snapshot.** The published dataset has no reachable source, so it will not refresh on a
  schedule and a refresh call against it fails. Someone will otherwise find that out at month end.
  Embedded rows refresh, but they change only when the model is rebuilt and published again.
- **Only Desktop writes a `.pbix`.** There is no API that turns a project folder into one. It is
  File > Save as with the file type set to `.pbix`.
