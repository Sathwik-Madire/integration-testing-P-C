# Fallbacks when the search script cannot run

## Contents

- Raw Algolia request
- llms.txt index
- llms-full.txt corpus

## Raw Algolia request

Take the application id, index name, endpoint and public search-only key from the constants at the top of `scripts/docs-search.sh` (they are the single copy), then POST:

```bash
curl -sS -f -X POST "<endpoint from the script>" \
  -H "X-Algolia-API-Key: <key from the script>" \
  -H "X-Algolia-Application-Id: <application id from the script>" \
  -H "Content-Type: application/json" \
  -d '{"query":"<query>","hitsPerPage":10,"facetFilters":[["version:<major.minor>"]]}'
```

Use the facet `current` for the unreleased `next` docs, and omit `facetFilters` for all versions. Useful fields per hit: `url`, `hierarchy.lvl0..lvl5`, `content`. Without `curl`, any HTTP client that can POST JSON works (Python `urllib`, Node `fetch`, PowerShell `Invoke-RestMethod`).

## llms.txt index

Fetch `https://docs.camunda.io/llms.txt`, an index of `- [Title](url): description.` lines for every Camunda 8 docs page. Never read the whole file into context: cache it locally, search it for the term, then fetch the matching page.

## llms-full.txt corpus

Only if the index does not surface the page: `https://docs.camunda.io/llms-full.txt`, every docs page concatenated and very large. Never read it whole: cache it locally and search with surrounding context.
