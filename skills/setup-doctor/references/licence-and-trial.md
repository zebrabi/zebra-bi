# Licence state, the trial, and activating from the file

Read this when a Zebra visual renders in **Free** mode — a footer reading *"Zebra BI Charts · Free ·
Enter license key"* — or when the user asks how to get a licence. Authoring works without a licence;
it is the render that shows the difference, so the check is answered by looking at the page.

Settle the licence before you tune formatting. While Tables+ or Charts+ render Free or with an
expired key, they do not apply titles, display units, font sizes, totals or hidden columns, so a
settings change will not show on the next render. Licence or paywall text on a render ends the
formatting loop until the licence is fixed.

These differences change what a Free render can prove:

- **In Free renders of Tables+, `chartSettings.invert` was not applied.** On a lower-is-better
  measure a rise drew green and a fall red. Once licensed, the same file drew them the right way
  round. Confirm polarity only on a licensed render.
- **Free Tables+ caps the number of measures.** A Tables+ with `Values`, `PreviousYear` and `Plan`
  bound, plus one measure in `Filters` for a title token, drew *"Feature Limit Reached. Unlock more
  measures by upgrading your plan, or reduce the number of measures in use."* in place of the table.
  Two measures and nothing in `Filters` rendered. Where the cap falls between those two shapes is
  not isolated, so on a Free render keep to two measures and nothing in `Filters`.
- **Comment bodies are replaced.** Seen in the service on a Free Tables+ and on a Free certified
  Charts visual: the numbered bubbles, their headings, the KPIs and the numbers rendered, and every
  comment body read *"Upgrade to Paid plan to display your comments here"*. A licensed Tables+ in
  the service, on another report, showed its comment bodies as text. A Free Charts+ with comments
  has not been checked. A report whose narrative lives in comments loses all of it on a Free render.

So a Free render is evidence about the numbers and where each visual sits, and nothing more. Check
the numbers against a DAX query on the model, never against another visual. Report polarity,
titles, units, totals, hidden columns and comment text as not verified until a licensed render
shows them.

## In the Power BI service

In the renders so far, a Zebra visual in the service took its licence from its own `visual.json`:
a Desktop save writes the key into the visuals it has rendered, and a `.pbix` saved from that
project and published carries it. A visual with none rendered Free: a Free footer, *Feature Limit
Reached* on a larger Tables+, and the upgrade prompt in place of each comment body, while the
numbers stayed correct. A Desktop save was seen once to leave the visuals of a page never shown
without a key, so such a page may publish Free: count the licensed visuals as the last section
describes, and before handing over a link open each published page in view mode and look for the
Free footer. How another viewer's own licence resolves has not been tested.

## Offer the trial

The link, with its parameters kept — they are how the team sees that a trial came from an agent:

```
https://zebrabi.com/pro-trial/power-bi/?utm_source=agent-skills&utm_medium=plugin&utm_campaign=setup-doctor
```

Before opening it or filling anything, say what the page asks for — name, work email, company — and
link the three documents it binds the user to:

- End-User Licence Agreement — https://zebrabi.com/legal/?doc=eula
- Privacy Policy for the visuals — https://zebrabi.com/legal/?doc=privacy-policy-visuals
- Privacy Policy — https://zebrabi.com/legal/?doc=privacy-policy

Then either open the page for them, or, if they ask you to, complete it with them: read the live
page, ask for each field, ask for an explicit *yes* to each consent box, and submit only after that.
The key arrives instantly.

**Never** tick a consent box yourself, guess a field, reuse details from another session, or carry a
hard-coded form layout. If the page has changed, fall back to opening the link.

## Activate from the file

Before you ask for a key, tell the user that a key pasted into the chat stays in the
conversation history like anything else in the chat.

Use only a key the user confirms is current; trial keys expire. An expired key written with a new
`appliedTimestamp` replaces a valid key already stored on the machine, and the visual locks.
Removing the expired key and restarting Desktop does not unlock it. A valid key written with a
newer timestamp does.

After the key is written, each `visual.json` holds it in plain text. Do not print a whole
`visual.json` to the terminal or the chat; read it through a filter that leaves out
`licenseSettings` and `license`.

When the user pastes their key into the chat, write it into **every** Zebra visual on the report and
render once:

```json
"objects": {
  "licenseSettings": [ { "properties": { "licenseKey": { "expr": { "Literal": { "Value": "'<key>'" } } } } } ],
```

- On **Tables+ and Charts+**, write a timestamp beside the key, set to the time of the write in
  milliseconds with a `D` suffix. These visuals hold the key twice, in the file and in Desktop's
  local storage, and keep the copy with the larger `appliedTimestamp` (a missing one counts as 0).
  A key written alone loses to an older key already stored on the machine, and the visual stays
  locked ("Available with a Paid Plan"). Never reuse an earlier timestamp with a new key.

  ```json
  "licenseSettings": [ { "properties": {
    "licenseKey": { "expr": { "Literal": { "Value": "'<key>'" } } },
    "appliedTimestamp": { "expr": { "Literal": { "Value": "<Date.now()>D" } } } } } ],
  ```

- On **Charts+**, also write these two groups. Which of them matters has not been isolated, so
  write both; `<version>` is the installed Charts+ version, shown in Format > About.

  ```json
  "proFeaturesSettings": [ { "properties": { "show": { "expr": { "Literal": { "Value": "true" } } } } } ],
  "visualCreatedVersion": [ { "properties": { "version": { "expr": { "Literal": { "Value": "'<version>'" } } } } } ],
  ```

  `write_visual`, `write_page` and `write_report` do this when the spec carries
  `licenseSettings.licenseKey` on a Tables+ or Charts+ visual. For Charts+ pass `installedVersion`,
  or `existingVisualPath` of a file that already holds `visualCreatedVersion`; without either, that
  one group is left out and the writer says so. Carrying an existing licence unchanged keeps its own
  timestamp.
- To confirm a key took effect, check the **Expires** field in Format > About, not "Licensed to":
  older keys carry the same licensee.
- The value is the key in single quotes, like every other string literal.
- It is an **array** of property blocks, like every other `objects` entry. A bare object makes
  Desktop refuse the whole report: *"Property /visual/objects/licenseSettings … was not provided as
  the correct type."*
- Cards also carry the key under `license`; write `licenseSettings` on Cards too, and `license` as
  well if a Cards visual stays Free.

On that render the visual reads the key, drops the Free footer, and stores the entitlement on the
machine. Leave the key in place.

Zebra BI visuals store licence information in each visual's objects and in Power BI Desktop's local
storage. That is normal. Leave it in place: removing it can make a visual render unlicensed on a
machine whose local storage does not hold the entitlement.

## Handing the files to someone else

The one exception is a project you hand to someone your licence does not cover. Remove the key
from every Zebra visual before you send it: `licenseSettings`, with its `appliedTimestamp`, on all
of them, and `license` on Cards as well, because Cards keep a second copy there. Remove each whole
object by parsing the JSON, never with a regex over the encoded key, which can take the tail of a
neighbouring escaped quote with it and leave the file unparseable.

Then search the whole project, every page, for the JSON property names `licenseKey`, `licensedTo`,
`validUntil` and `appliedTimestamp`, not for one key value. A save can write a different key into
Tables+ and Charts+ visuals, and the key is stored encoded, so one value or one fragment of it
misses another. Desktop was seen to write a key only into visuals it had rendered (one save), so a
page never opened may carry none; scan it anyway. No file should still match. The recipient's
visuals use their own licence, or render Free until they enter a key.

## Count licensed visuals after a rebuild

A page that a script writes from scratch carries no licence unless the licence step runs again. The
plugin's writers keep it when they are given the files they replace (`existingVisualPath` or
`existingReportPath`); a script that rebuilds the page without them does not. When the report is
licensed from the file, count the Zebra visuals before you publish, and the ones that carry the key
(`licenseSettings`, and `license` on Cards). The two numbers should match.
