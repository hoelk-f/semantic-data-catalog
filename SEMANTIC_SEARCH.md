# Semantic Search

The search index is a derived, public-only copy of the configured registry's
catalog metadata and semantic models. Solid Pods remain the source of truth.
Each configured registry has its own search database. The backend maps
a selected registry URL to its preconfigured store.

## Deployment

The standalone Compose file builds the API, indexer and Apache Jena Fuseki image.
Set these values in `.env` before starting it (example: DACE):

```dotenv
CATALOG_DATASPACE_ID=dace
CATALOG_REGISTRY_URL=https://solid-community-server.tmdt.info/semanticdatacatalog/public/dace/
CATALOG_INDEX_INTERVAL_SECONDS=300
CATALOG_INDEX_MAX_AGE_SECONDS=900
```

```sh
docker compose up -d --build
docker compose logs --tail=100 semantic-data-catalog-indexer
```

The integrated deployments configure `CATALOG_DATASPACE_ID` from `DATASPACE_ID`
and an explicit per-instance registry URL. Their Fuseki database is isolated on
a project-local, internal `catalog-search` network and the `semantic_search_data`
volume. Use a different Compose project for each instance. Never connect Fuseki
to the shared dataspace network or publish its port. The PLASMA store is separate.

The backend workflow publishes `son1i/semantic-data-catalog-fuseki:6.2.0`
alongside the backend image. The Fuseki image downloads the official Maven Central
artifact and checks a pinned SHA-512 checksum. Its query endpoint disables remote
`SERVICE` calls and ARQ property functions. Only the backend gateway is exposed
through the existing `/api/*` reverse proxy. The internal `/catalog/update`
endpoint is for the indexer; it is intentionally not exposed by the API.

## Indexing and removal

One `python -m semantic_indexer` process runs per instance. It reads membership
documents, member WebIDs, linked catalogs, datasets/series, and all model links
from distribution-level `dcterms:conformsTo`, with compatibility for older
model links directly on the dataset, where the Explorer also looks up
field descriptions for automatic integration. It follows `dcat:record` and
`foaf:primaryTopic` as well as `dcat:dataset`, `dcat:datasetSeries` and
`dcat:seriesMember`. Distribution descriptions are metadata; the files linked
by downloadURL/accessURL are never downloaded. Non-RDF schema references
remain in the manifest without being imported as RDF model graphs. For example,
some servers return OpenAPI YAML as plain text. The reader recognizes the
version declaration in a YAML file served as plain text or binary data. An
explicit RDF content type still requires valid RDF, regardless of the filename.
Publicly readable metadata can describe a restricted distribution; this does not
make the distribution public or import its contents.

Only anonymous Turtle/N-Triples reads are supported in this version. Redirects
are revalidated, public IP addresses are pinned for requests, and downloads are
bounded. Background requests have a 20-second connect and read timeout.
No service credentials, remote JSON-LD contexts, ontology imports, or
inference are used. A model URL with a fragment is fetched once at its document
URL, preserving original RDF IRIs and the final URL as the parser base.

Conditional HTTP reads reuse unchanged documents. One indexer per store compares
the new source digests and membership links with the last committed manifest.
Digests for redirected documents include the final base IRI. The indexer replaces
only changed source graphs, drops missing graphs and updates the manifest in one
TDB2 transaction. Unchanged passes renew the status and expiry while keeping
the same revision. A restart or ambiguous write timeout triggers the same
comparison against the persisted manifest. Removed members, removed
links, deleted metadata and inaccessible models therefore disappear on the next
completed pass. A shared model remains while another eligible dataset references
it. A failed read never retains the previous content. HTTP 401 and 403
responses outside the membership boundary count as protected documents.
The reader skips links to WAC policy documents ending in `.acl`, including
redirects to those documents. Other failures, such as invalid Turtle, HTTP
404, timeouts or rate limits, produce a partial index.

An incomplete registry read aborts the pass rather than treating missing entries
as departures. The API refuses to serve the prior snapshot after its
`expiresAt` time. The default maximum age is 15 minutes. A stopped
indexer therefore cannot leave an indefinitely searchable old index. Monitor the
status endpoint and indexer logs. The default interval between the starts
of two passes is five minutes. Longer crawls delay the next pass.
Run exactly one writer per store.

For a manual refresh, stop the scheduled indexer before using the one-shot mode:

```sh
docker compose stop semantic-data-catalog-indexer
docker compose run --rm semantic-data-catalog-indexer python -m semantic_indexer --once
docker compose up -d semantic-data-catalog-indexer
```

Defaults bound each RDF document to 4 MB, discovery to 2,048 attempted documents,
total source content to 64 MB, and the
stored snapshot to approximately 200,000 triples. Sources exceeding a limit are
reported; an incomplete registry cannot publish a replacement snapshot.

## Controlling TDB2 disk use

TDB2 can retain allocated space after data is replaced, even for small status
updates. The catalog Fuseki image loads an in-process maintenance module. It
measures the allocated size of the active generation in each local catalog
store. It skips unrelated services and checks the location against the service
name. No administrative endpoint or shared database process is required.

| Fuseki environment variable | Default | Purpose |
| --- | ---: | --- |
| `CATALOG_COMPACT_INTERVAL_SECONDS` | 3600 | Delay until the first check and between checks |
| `CATALOG_COMPACT_THRESHOLD_MIB` | 512 | Minimum allocated MiB per active generation to trigger compaction |

Jena copies the current data to a new generation and retires the previous
generation after a successful switch. Reads continue during compaction and
writes may wait. The check requires free space of twice the active size plus
256 MiB. A failed check logs a warning and backs off for six hours per store.
The next threshold after success is at least twice the compacted size.
Backoff and adjusted thresholds reset on restart. Storage can grow above
the threshold between checks. Monitor the volume and the Fuseki maintenance
log, especially after configuration changes. The indexer logs changed, removed
and unchanged graph counts per registry.

To verify a built image with temporary databases, run
`python3 fuseki/test-maintenance.py IMAGE`. Never point a second Fuseki or
offline TDB2 tool at a running store. Keep the public search stores separate
from PLASMA and from the Solid Pods.

## Query contract

`GET /api/semantic-search/status` returns the fixed registry, dataspace ID,
`disabled|initializing|ready|partial|stale|unavailable`, timestamps, counts, and up
to 100 public source errors. The following counts are per distinct document
after removing URL fragments. These expected exclusions do not make a
completed pass partial.

- `restrictedCount` counts anonymous requests denied with HTTP 401 or 403.
  This differs from the number of datasets tagged as restricted. Their
  descriptive metadata may be public.
- `excludedAclCount` counts skipped access policy references.
- `nonRdfModelCount` counts schema and specification documents that cannot
  supply a Turtle or N-Triples graph.

The status API omits source URLs for these exclusions. `errorCount` counts
genuine indexing failures. Registry membership must still be fully readable
for a pass to publish.

`POST /api/semantic-search/query` accepts only
`{"query":"..."}`. When `CATALOG_REGISTRIES_JSON` is set, both endpoints
require a `registry` query parameter matching one configured registry URL.
Clients cannot choose a Fuseki endpoint. A single fixed store also supports
requests without a registry parameter.

Supported query forms: SELECT and ASK (SPARQL Results JSON), CONSTRUCT and
DESCRIBE (Turtle). Queries are limited to 32,000 characters, 15 seconds in Fuseki,
two concurrent gateway queries per API process, and 4 MB of response data. Larger
results fail explicitly; they are not silently truncated. The UI shows at most
1,000 returned rows and exports the complete response. Use LIMIT and narrower
patterns. UPDATE, FROM, SERVICE and extension functions are rejected by parsing
the query. The gateway never calls a service-account reader.

Each source document uses its document URL as a named graph. The provenance
graph `<urn:solid-dataspace:semantic-search:index>` connects dataset IRIs through
`https://w3id.org/solid-dataspace/search#` properties:

| Property | Meaning |
| --- | --- |
| `metadataGraph` | Source graph containing dataset DCAT metadata |
| `catalogGraph` | Source catalog graph |
| `modelGraph` | Loaded semantic model document graph |
| `model` | Original model reference, including any fragment |
| `owner` | Member WebID from registry discovery |
| `registry` | The configured registry |
| `digest` | Source content SHA-256 |

The default graph is a union for exploratory queries. For dataset matching,
always scope the **entire model pattern** to its model graph; otherwise identical
IRIs in unrelated models could create false joins:

```sparql
PREFIX dct: <http://purl.org/dc/terms/>
PREFIX search: <https://w3id.org/solid-dataspace/search#>

SELECT DISTINCT ?dataset ?title ?class WHERE {
  GRAPH <urn:solid-dataspace:semantic-search:index> {
    ?dataset search:metadataGraph ?metadata ; search:modelGraph ?model .
  }
  GRAPH ?metadata { ?dataset dct:title ?title . }
  GRAPH ?model { ?node a ?class . }
}
LIMIT 100
```

Replace class/property IRIs in the UI's model-pattern example with IRIs from
actual models. Finding a model that describes a price column does not query
individual CSV prices. RDF conversion of distribution values is a separate task.

## Frontend integration

Standalone: the header switches between catalog and search; `?view=semantic-search`
supports reload and browser history. Integrated: the manager's `/semantic-search`
route mounts the new `SemanticSearchEmbed` export and the sidebar entry is last
under Consume and Provide. The catalog header is suppressed when embedded.

```jsx
import { SemanticSearchEmbed } from '@hoelk-f/semantic-data-catalog/embed';
<SemanticSearchEmbed language="en" onOpenDataset={openDataset} />
```

The component defaults to same-origin `/api/semantic-search`; `apiBaseUrl` may be
provided for development. Bindings named `dataset` open catalog details through
the callback. `CatalogEmbed` now accepts `datasetUrl` to open a public document
independently of the user's currently selected registries. Publish the updated
catalog package before building the updated manager; the workspace versioning
script updates the manager dependency and release order.

## Validation

```sh
cd backend
python -m pip install -r requirements-test.txt
python -m pytest tests -q
```

For the real Fuseki integration test, start two **disposable** stores with this
image and set `SEARCH_TEST_FUSEKI_A` and `SEARCH_TEST_FUSEKI_B` to their respective
`http://localhost:PORT/catalog` URLs. That test replaces their entire contents.
It covers independent memberships, shared models, source changes and removals.

References: [Fuseki configuration](https://jena.apache.org/documentation/fuseki2/fuseki-config-endpoint.html),
[TDB2](https://jena.apache.org/documentation/tdb2/),
[SERVICE control](https://jena.apache.org/documentation/query/service.html).
