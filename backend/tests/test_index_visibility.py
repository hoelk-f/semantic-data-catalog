"""Public indexing must distinguish expected exclusions from unreadable RDF."""
import json
from unittest.mock import patch

import pytest
from rdflib import URIRef

from semantic_fetch import FetchError, PublicRdfFetcher
from semantic_indexer import Indexer
from semantic_search import INDEX_GRAPH, SEARCH
from test_semantic_search import (
    MODEL, PREFIXES, REG_A, MemoryStore, client, fixtures, settings, titles,
)

ALICE_DATASET = "https://example.org/alice/catalog/ds/item.ttl"
BOB_DATASET = "https://example.org/bob/catalog/ds/item.ttl"
OPENAPI_URL = "https://example.org/openapi/forecast.yml"
OPENAPI = b"openapi: '3.1.0'\ninfo:\n  title: Forecast API\n"


def mock_http(docs):
    def get(url, headers, **options):
        assert "Authorization" not in headers
        document = docs[url]
        if isinstance(document, tuple):
            return document
        if isinstance(document, int):
            return document, {}, b""
        return 200, {"Content-Type": "text/turtle"}, (PREFIXES + document).encode()
    return patch("semantic_fetch.bounded_http_request", side_effect=get)


@pytest.mark.parametrize("code", [401, 403])
def test_private_documents_removed_counted_once_and_not_reported_as_errors(code):
    docs, store = fixtures(), MemoryStore()
    indexer = Indexer(settings(), store)
    docs[ALICE_DATASET] += ' <#it> dct:conformsTo <' + MODEL + '#other>.'
    with mock_http(docs) as read:
        assert indexer.run_once()["datasetCount"] == 2
        docs[MODEL] = code
        docs[BOB_DATASET] = code
        read.reset_mock()
        indexer.run_once()
        state = client(store).get("/api/semantic-search/status").json()
        assert state["status"] == "ready" and state["errorCount"] == 0
        assert state["restrictedCount"] == 2 and state["errors"] == []
        assert state["modelCount"] == 0 and titles(store) == {"alice"}
        assert MODEL not in json.dumps(state) and BOB_DATASET not in json.dumps(state)
        assert [c.args[0] for c in read.call_args_list].count(MODEL) == 1
        assert MODEL not in indexer.fetcher.cache and BOB_DATASET not in indexer.fetcher.cache
        docs.update(fixtures())
        restored = indexer.run_once()
        assert restored["restrictedCount"] == 0 and restored["modelCount"] == 1
        assert titles(store) == {"alice", "bob"}


def test_inaccessible_distribution_does_not_hide_other_valid_model_links():
    docs = fixtures()
    docs[ALICE_DATASET] += " <#it> dcat:distribution <extra.ttl#one>, <extra.ttl#two>."
    docs[ALICE_DATASET.replace("item.ttl", "extra.ttl")] = 401
    with mock_http(docs):
        graphs, state = Indexer(settings(), MemoryStore()).build()
    assert state["restrictedCount"] == 1 and state["errorCount"] == 0
    assert (URIRef(ALICE_DATASET + "#it"), SEARCH.modelGraph, URIRef(MODEL)) in graphs[INDEX_GRAPH]


def test_denied_membership_is_still_fatal():
    docs, store = fixtures(), MemoryStore()
    indexer = Indexer(settings(), store)
    with mock_http(docs):
        original = indexer.run_once()
        docs[REG_A + "member-alice"] = 401
        with pytest.raises(FetchError):
            indexer.run_once()
        assert store.state() == original


def test_acl_topics_and_redirects_never_fetched():
    docs = fixtures()
    docs[ALICE_DATASET] += " <#it> dct:conformsTo <policy.ttl%2Eacl#fragment>, <via-redirect>."
    docs[ALICE_DATASET.replace("item.ttl", "via-redirect")] = 302, {"Location": "private.acl"}, b""
    docs[BOB_DATASET] = "<#it> a dcat:CatalogRecord; foaf:primaryTopic <item.ttl.acl>."
    with mock_http(docs) as read:
        graphs, state = Indexer(settings(), MemoryStore()).build()
    assert state["status"] == "ready" and state["excludedAclCount"] == 3
    assert state["restrictedCount"] == state["errorCount"] == 0
    assert not any(c.args[0].endswith("acl") for c in read.call_args_list)
    assert not any(str(g).endswith(".acl") for g in graphs)


@pytest.mark.parametrize("media,body", [
    ("text/plain; charset=utf-8", OPENAPI),
    ("application/octet-stream", b'\xef\xbb\xbf# API\n---\nopenapi: "3.0.1" # generated\n'),
    ("text/plain", b"swagger: '2.0'\npaths: {}\n"),
])
def test_plain_openapi_skips_rdf_parser_and_still_preserves_model_reference(media, body):
    docs = fixtures()
    for url in [ALICE_DATASET, BOB_DATASET]:
        docs[url] += f" <#it> dct:conformsTo <{OPENAPI_URL}#/paths/forecast>."
    docs[OPENAPI_URL] = 200, {"Content-Type": media}, body
    with mock_http(docs) as read:
        graphs, state = Indexer(settings(), MemoryStore()).build()
    assert state["status"] == "ready" and state["nonRdfModelCount"] == 1
    assert state["modelCount"] == 1 and state["errorCount"] == 0
    assert [c.args[0] for c in read.call_args_list].count(OPENAPI_URL) == 1
    assert URIRef(OPENAPI_URL) not in graphs
    assert (URIRef(ALICE_DATASET + "#it"), SEARCH.model, URIRef(OPENAPI_URL + "#/paths/forecast")) in graphs[INDEX_GRAPH]
    with mock_http(docs), patch("semantic_fetch.Graph.parse") as parse:
        with pytest.raises(FetchError) as failure:
            PublicRdfFetcher().get(OPENAPI_URL)
        assert failure.value.kind == "non-rdf"
        parse.assert_not_called()


def test_preserve_rdf_served_at_yaml_url_and_report_malformed_rdf():
    docs = fixtures()
    docs[ALICE_DATASET] += f" <#it> dct:conformsTo <{OPENAPI_URL}>."
    docs[OPENAPI_URL] = 200, {"Content-Type": "text/plain"}, b"<urn:a> <urn:b> <urn:c> ."
    with mock_http(docs):
        graphs, state = Indexer(settings(), MemoryStore()).build()
        assert URIRef(OPENAPI_URL) in graphs and state["modelCount"] == 2
        docs[OPENAPI_URL] = 200, {"Content-Type": "text/turtle"}, OPENAPI
        docs[MODEL] = 200, {"Content-Type": "text/plain"}, b"not valid Turtle"
        docs[BOB_DATASET] = 403
        _, state = Indexer(settings(), MemoryStore()).build()
    assert state["status"] == "partial" and state["errorCount"] == 2
    assert state["restrictedCount"] == 1 and state["nonRdfModelCount"] == 0
    assert all("Invalid Turtle" in e["message"] for e in state["errors"])


@pytest.mark.parametrize("status", [404, 429, 500])
def test_unexpected_http_errors_still_partial(status):
    docs = fixtures()
    docs[MODEL] = status
    with mock_http(docs):
        state = Indexer(settings(), MemoryStore()).run_once()
    assert state["status"] == "partial" and state["errorCount"] == 1
    assert state["restrictedCount"] == state["nonRdfModelCount"] == 0
