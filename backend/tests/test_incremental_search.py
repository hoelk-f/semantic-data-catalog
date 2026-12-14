"""Regression cases for incremental publishing into a dedicated Fuseki store."""
import json
import os
from dataclasses import replace
from unittest.mock import patch

import pytest
from rdflib import Graph, Literal

from semantic_fetch import PublicRdfFetcher
from semantic_indexer import Indexer
from semantic_search import INDEX_GRAPH, SEARCH, STATE, FusekiStore
from test_semantic_search import FixtureFetcher, MODEL, REG_A, fixtures, settings, titles


def previous(graphs, state):
    index = Graph()
    index += graphs[INDEX_GRAPH]
    index.add((STATE, SEARCH.state, Literal(json.dumps(state))))
    return index.serialize(format="nt").encode()


def update(store, docs, manifest):
    graphs, state = Indexer(store.settings, store, FixtureFetcher(docs)).build()
    with patch.object(store, "request", side_effect=[manifest, b""]) as request:
        store.publish(graphs, state)
    read, write = request.call_args_list
    assert read.args[0] == "/query"
    assert write.args[0] == "/update"
    assert "DROP ALL" not in write.args[1]
    return write.args[1], state, previous(graphs, state)


def test_heartbeat_after_restart_does_not_rewrite_data_or_blank_nodes():
    docs = fixtures()
    docs[MODEL] += " ex:beam ex:part [ ex:weight 12 ] ."
    initial, first, manifest = update(FusekiStore(settings()), docs, b"")
    assert MODEL in initial
    heartbeat, later, _ = update(FusekiStore(settings()), docs, manifest)
    assert later["revision"] == first["revision"]
    assert later["checkedAt"] != first["checkedAt"]
    assert later["expiresAt"] > first["expiresAt"]
    assert "DROP" not in heartbeat and "DELETE DATA" not in heartbeat
    assert MODEL not in heartbeat and str(SEARCH.digest) not in heartbeat
    assert str(SEARCH.state) in heartbeat


def test_single_change_retirement_and_owner_links_without_data_change():
    store = FusekiStore(settings())
    docs = fixtures()
    _, first, manifest = update(store, docs, b"")
    docs[MODEL] += " ex:beam ex:color 'red' ."
    change, second, manifest = update(store, docs, manifest)
    assert second["revision"] != first["revision"]
    assert change.count("DROP SILENT GRAPH") == 1
    assert f"DROP SILENT GRAPH <{MODEL}>" in change
    assert "red" in change and "dcat#Dataset>" not in change
    # A different registry WebID can reference an unchanged catalog.
    docs[REG_A + "member-alice"] = "<> foaf:member <https://example.org/alice/profile/card#alias> ."
    docs["https://example.org/alice/profile/card"] = "<#alias> sdp:catalog <https://example.org/alice/catalog/cat.ttl#it> ."
    links, third, manifest = update(store, docs, manifest)
    assert third["revision"] != second["revision"]
    assert "DROP" not in links and "DELETE DATA" in links and "#alias" in links
    del docs[MODEL]
    removal, last, _ = update(store, docs, manifest)
    assert f"DROP SILENT GRAPH <{MODEL}>" in removal and "red" not in removal.split("INSERT DATA", 1)[1]
    assert last["status"] == "partial" and last["modelCount"] == 0


def test_same_body_different_redirect_target_changes_digest():
    url = "https://example.org/model"
    body = (200, {"content-type": "text/turtle"}, b"<#beam> <#p> <#obj> .")
    docs = []
    for path in ["/a/", "/b/"]:
        fetcher = PublicRdfFetcher()
        with patch.object(fetcher, "_read", side_effect=[(302, {"location": path}, b""), body]):
            docs.append(fetcher.get(url))
    assert docs[0].digest != docs[1].digest


def test_manifest_read_failure_never_erases_index():
    store = FusekiStore(settings())
    with patch.object(store, "request", side_effect=TimeoutError) as request:
        with pytest.raises(TimeoutError):
            Indexer(settings(), store, FixtureFetcher(fixtures())).run_once()
    assert request.call_count == 1 and request.call_args.args[0] == "/query"


@pytest.mark.skipif(not os.getenv('SEARCH_TEST_FUSEKI_A'), reason='Requires disposable Fuseki')
def test_real_incremental_restart_and_retry():
    config = replace(settings(), fuseki_url=os.environ["SEARCH_TEST_FUSEKI_A"])
    docs = fixtures()
    docs[MODEL] += " ex:beam ex:part [ ex:weight 12 ] ."
    store = FusekiStore(config)
    first = Indexer(config, store, FixtureFetcher(docs)).run_once()
    store = FusekiStore(config)
    indexer = Indexer(config, store, FixtureFetcher(docs))
    with patch.object(store, "request", wraps=store.request) as wire:
        later = indexer.run_once()
    assert "DROP" not in wire.call_args_list[-1].args[1]
    assert later == store.state() and later["revision"] == first["revision"]
    assert len(json.loads(store.query("SELECT ?x WHERE { ?x <https://example.org/weight> 12 }"))["results"]["bindings"]) == 1
    url = "https://example.org/alice/catalog/ds/item.ttl"
    docs[url] = docs[url].replace('"alice"', '"changed"')
    with patch.object(store, "request", side_effect=[store._manifest().serialize(format="nt").encode(), TimeoutError]):
        with pytest.raises(TimeoutError):
            indexer.run_once()
    assert store.state() == later
    assert indexer.run_once()["revision"] != first["revision"]
    assert titles(store) == {"changed", "bob"}
    del docs[url]
    indexer.run_once()
    assert titles(store) == {"bob"}
