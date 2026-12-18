# trmnl-letterboxd

Fetch Letterboxd diary information for display on a TRMNL.

Set `LETTERBOXD_USERNAME` as a GitHub Actions repository variable (or in a local
`.env` file) and run `node fetch.js`. The scheduled workflow runs daily.

Each run merges the available RSS diary entries into `letterboxd-history.json`
by their Letterboxd GUID. The workflow commits this archive along with
`letterboxd.json`, which retains the existing TRMNL format: current-year
monthly totals and the five most recent films. The archive retains previous
years; the display rolls over automatically using the UTC calendar year.

The archive starts with entries available in RSS on the first run; older films
are not automatically backfilled. RSS is a limited feed, so entries can be
missed if too many are added between successful runs. Changes are picked up
while an entry remains in the feed, but older edits and deletions are not
automatically synchronized. Do not delete the archive, and use a separate
archive for each Letterboxd username.

