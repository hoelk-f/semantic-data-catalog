"""Public catalog links require readable records, independent of data access."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from rdflib import Graph, Namespace, URIRef

from api_auth import WriteGrant, require_write_grant
from main import app

import solid_writer as writer
from test_profile import DCT, MetadataClient, ROOT, payload

OWNER = ROOT + "profile/card#me"
IDENTIFIER = "57202eba-5756-427e-bf15-94c0fa0719ff"
DOC = ROOT + "catalog/ds/" + IDENTIFIER + ".ttl"
CAT = ROOT + "catalog/cat.ttl"
INPUT = payload(owner_web_id=OWNER, identifier=IDENTIFIER, is_public=False)


@pytest.fixture
def pod(monkeypatch):
    class Pod(MetadataClient):
        auth = SimpleNamespace(web_id="https://service.example/#me")
        warnings = []

        def request(self, method, url, **options):
            response = super().request(method, url, **options)
            if method == "POST":
                self.documents[response.headers["Location"]] = options["data"].decode()
            if method == "PATCH":
                # Apply the writer's N3 delta to the stored graph for a subsequent read.
                solid = Namespace("http://www.w3.org/ns/solid/terms#")
                delta = Graph().parse(data=options["data"], format="n3")
                graph = Graph().parse(data=self.documents[url], publicID=url, format="turtle")
                graph -= next(delta.objects(None, solid.deletes), Graph())
                graph += next(delta.objects(None, solid.inserts), Graph())
                self.documents[url] = graph.serialize(format="turtle")
            return response

        def read_public(self, url, headers):
            assert url in {DOC, CAT}
            assert not ({"authorization", "dpop", "cookie"} & {name.lower() for name in headers})
            self.calls.append(("PUBLIC", url, {}))
            return 200, {"Content-Type": "text/turtle"}, self.documents[url].encode()

    client = Pod()
    client.read = Mock(side_effect=client.read_public)
    monkeypatch.setattr(writer.PublicRdfFetcher, "_read", client.read)
    monkeypatch.setattr(writer, "SolidServiceClient", lambda **kwargs: client)
    monkeypatch.setattr(writer, "_load_owner_profile_defaults", lambda *args: {"publisher": "", "contact_point": ""})
    monkeypatch.setattr(writer, "_ensure_container", lambda *args: None)
    return client


def test_new_catalog_has_no_link_until_both_public_reads_succeed(pod):
    assert writer.create_dataset(INPUT.copy())["status"] == "created"
    assert DOC in pod.documents[CAT]
    assert all(DOC not in options["data"].decode() for method, url, options in pod.calls
               if method == "POST" and url == ROOT + "catalog/")
    assert all(options["headers"]["If-None-Match"] == "*" for method, _, options in pod.calls
               if method == "PUT")
    changes = [(method, url) for method, url, _ in pod.calls if method != "GET"]
    assert changes == [
        ("POST", ROOT + "catalog/ds/"), ("PUT", DOC + ".acl"), ("PUBLIC", DOC),
        ("POST", ROOT + "catalog/"), ("PUT", CAT + ".acl"), ("PUBLIC", CAT), ("PATCH", CAT),
    ]
    assert DOC in pod.calls[-1][2]["data"].decode()


@pytest.mark.parametrize("target", [DOC, CAT])
def test_failed_metadata_acl_prevents_public_link(pod, monkeypatch, target):
    monkeypatch.setattr(writer, "_make_public_readable",
                        lambda *args, resource_url, **kwargs: "ACL denied" if resource_url == target else None)
    with pytest.raises(writer.CatalogLoadError, match="ACL denied"):
        writer.create_dataset(INPUT.copy())
    assert DOC not in pod.documents.get(CAT, "")
    assert not any(method == "PATCH" for method, *_ in pod.calls)


@pytest.mark.parametrize("status", [401, 403, 302])
def test_public_read_failure_after_acl_write_prevents_link(pod, status):
    pod.read.side_effect = [(status, {"Location": "https://other.example/"}, b"")]
    with pytest.raises(writer.CatalogLoadError, match="not publicly readable"):
        writer.create_dataset(INPUT.copy())
    assert pod.read.call_count == 1
    assert CAT not in pod.documents


def test_denied_existing_record_is_neither_patched_nor_opened(pod):
    pod.documents[DOC] = '<#it> a <http://www.w3.org/ns/dcat#Dataset>.'
    pod.read.side_effect = [(401, {}, b"")]
    with pytest.raises(writer.CatalogLoadError, match="not publicly readable"):
        writer.create_dataset({**INPUT, "overwrite": True})
    assert all(method == "GET" for method, *_ in pod.calls)


def test_acl_free_integration_needs_no_public_access(pod):
    assert writer.create_dataset(INPUT.copy(), allow_acl_changes=False)["status"] == "created"
    pod.read.assert_not_called()
    assert not any(url.endswith(".acl") for _, url, _ in pod.calls)
    assert DOC in pod.documents[CAT]


@pytest.mark.parametrize("public", [False, True])
def test_service_overwrite_preserves_dataset_models_and_replaces_distribution_schema(pod, monkeypatch, public):
    """The service payload describes file schemas, not the dataset's integration models."""
    models = {URIRef(ROOT + "public/semantic/v1/routes.ttl"), URIRef(ROOT + "profile.ttl#routes")}
    source = URIRef(DOC + "#it")
    ttl = writer.build_dataset_turtle(owner_web_id=OWNER, dataset_doc_url=DOC,
                                      identifier=IDENTIFIER, payload=INPUT)
    graph = Graph().parse(data=ttl, format="turtle")
    for model in models:
        graph.add((source, DCT.conformsTo, model))
    pod.documents[DOC] = graph.serialize(format="turtle")
    pod.documents[CAT] = '<#it> a <http://www.w3.org/ns/dcat#Catalog>.'
    grant = WriteGrant("test", frozenset({OWNER}), allow_overwrite=True, allow_public=public)
    monkeypatch.setitem(app.dependency_overrides, require_write_grant, lambda: grant)
    schema = ROOT + "updated.csv.schema.json"
    result = TestClient(app).post("/api/datasets", json={
        "ownerWebId": OWNER, "identifier": IDENTIFIER, "overwrite": True,
        "is_public": public, "title": "Revised route collection",
        "distributions": [{"downloadURL": ROOT + "route.csv", "mediaType": "text/csv", "conformsTo": [schema]}],
    })
    assert result.status_code == 201 and result.json()["status"] == "upserted"
    saved, _ = writer._read_graph_with_etag(pod, DOC)
    assert set(saved.objects(source, DCT.conformsTo)) == models
    assert set(saved.objects(URIRef(DOC + "#dist"), DCT.conformsTo)) == {URIRef(schema)}
    assert str(saved.value(source, DCT.title)) == "Revised route collection"
    patch, = [opts for method, url, opts in pod.calls if method == "PATCH" and url == DOC]
    assert patch["headers"]["If-Match"] == '"v1"'
    assert all(str(model) not in url for _, url, _ in pod.calls for model in models)
    if not public:
        assert not any(url.endswith(".acl") for _, url, _ in pod.calls)
        pod.read.assert_not_called()


@pytest.mark.parametrize("etag", [None, 'W/"weak"', "*"])
def test_missing_or_unusable_etag_cannot_overwrite_existing_metadata_or_acl(pod, monkeypatch, etag):
    monkeypatch.setattr(writer, "_read_graph_with_etag", lambda *_: (Graph(), etag))
    with pytest.raises(writer.CatalogLoadError, match="strong ETag"):
        writer._write_metadata_turtle(pod, DOC, '<#it> a <http://www.w3.org/ns/dcat#Dataset>.')
    assert "strong ETag" in writer._make_public_readable(pod, resource_url=DOC, owner_web_id=OWNER)
    assert not pod.calls


@pytest.mark.parametrize("present", [False, True])
def test_changed_or_removed_catalog_is_not_overwritten_from_stale_snapshot(pod, present):
    if present:
        pod.documents[CAT] = '<#it> a <http://www.w3.org/ns/dcat#Catalog>.'
    with pytest.raises(writer.CatalogLoadError) as error:
        writer._write_metadata_turtle(pod, CAT, "", etag='"stale"')
    assert error.value.status_code == 409
    assert [(method, url) for method, url, _ in pod.calls] == [("GET", CAT)]


def test_precondition_failure_aborts_publication_before_link_or_acl_changes(pod, monkeypatch):
    pod.documents[DOC] = '<#it> a <http://www.w3.org/ns/dcat#Dataset>.'
    request = pod.request

    def conflict(method, url, **options):
        if method == "PATCH":
            assert options["headers"]["If-Match"] == '"v1"'
            return SimpleNamespace(status_code=412, ok=False)
        return request(method, url, **options)

    monkeypatch.setattr(pod, "request", conflict)
    with pytest.raises(writer.CatalogLoadError) as error:
        writer.create_dataset({**INPUT, "overwrite": True})
    assert error.value.status_code == 409
    assert all(url == DOC for _, url, _ in pod.calls)


def test_field_model_on_dataset_and_schema_on_distribution(pod, monkeypatch):
    grant = WriteGrant("test", frozenset({OWNER}), allow_overwrite=True, allow_public=True)
    monkeypatch.setitem(app.dependency_overrides, require_write_grant, lambda: grant)
    model = ROOT + "public/semantic/v1/climate.ttl"
    schema = ROOT + "schemas/shared.ttl"
    data = ROOT + "readings.csv"
    body = {"ownerWebId": OWNER, "identifier": IDENTIFIER, "title": "Climate", "is_public": True,
            "fieldModelUrl": model,
            "distributions": [{"downloadURL": data, "mediaType": "text/csv", "conformsTo": [schema]}]}
    api = TestClient(app)
    assert api.post("/api/datasets", json=body).status_code == 201
    saved, _ = writer._read_graph_with_etag(pod, DOC)
    assert set(saved.objects(URIRef(DOC + "#it"), DCT.conformsTo)) == {URIRef(model)}
    assert set(saved.objects(URIRef(DOC + "#dist"), DCT.conformsTo)) == {URIRef(schema)}
    replacement = ROOT + "public/semantic/v1/weather.ttl"
    assert api.post("/api/datasets", json={**body, "overwrite": True, "fieldModelUrl": replacement,
                                          "replacesFieldModelUrl": model}).status_code == 201
    saved, _ = writer._read_graph_with_etag(pod, DOC)
    assert set(saved.objects(URIRef(DOC + "#it"), DCT.conformsTo)) == {URIRef(replacement)}
    assert not any(url.startswith((model, replacement, schema)) for _, url, _ in pod.calls)


@pytest.mark.parametrize("model", ["https://other.example/public/semantic/v1/weather.ttl", ROOT + "private/data.ttl",
                                   ROOT + "public/semantic/v1/weather.json", ROOT + "public/semantic/v1/model.ttl?x"])
def test_invalid_field_model_never_writes_to_the_pod(pod, model):
    with pytest.raises(writer.CatalogLoadError, match="field model"):
        writer.create_dataset({**INPUT, "fieldModelUrl": model})
    assert not pod.calls
