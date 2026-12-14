"""Run with python3 -B test-maintenance.py IMAGE. Uses disposable RAM-backed containers only."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import time

# Same mount layout and service-name convention as the production config generator.
CONFIG = Path(__file__).with_name("config.ttl").read_text()
PREFIX, SERVICE = CONFIG.split("<#service> a fuseki:Service", 1)


def service(name, directory):
    return ("<#service> a fuseki:Service" + SERVICE).replace(
        "<#service>", f"<#service-{directory}>").replace(
        "<#dataset>", f"<#dataset-{directory}>").replace(
        '"catalog"', f'"{name}"').replace("/databases/catalog", "/databases/" + directory)


# Leave 2,000 live rows and many deleted terms in one atomic update.
UPDATE = """
INSERT { GRAPH <urn:demo> { ?s <urn:value> ?v } }
WHERE {
    VALUES ?x { 0 1 2 3 4 5 6 7 8 9 }
    VALUES ?y { 0 1 2 3 4 5 6 7 8 9 }
    VALUES ?z { 0 1 2 3 4 5 6 7 8 9 }
    VALUES ?w { 0 1 2 3 4 5 6 7 8 9 }
    BIND(CONCAT(STR(?x), STR(?y), STR(?z), STR(?w)) AS ?code)
    BIND(IRI(CONCAT(STR(<urn:key:>), ?code)) AS ?s)
    BIND(SHA512(?code) AS ?v)
};
DELETE { GRAPH <urn:demo> { ?s <urn:value> ?v } }
WHERE { GRAPH <urn:demo> { ?s <urn:value> ?v } FILTER(STR(?s) >= "urn:key:2000") }
"""
QUERY = "SELECT ?s ?v WHERE { GRAPH <urn:demo> { ?s <urn:value> ?v } } ORDER BY ?s"


def docker(*args):
    return subprocess.check_output(["docker", *args], stderr=subprocess.STDOUT, text=True)


def check(image, config, size):
    cid = docker("run", "-d", "--rm", "--pull=never", "--network=none", "--hostname=localhost",
                 "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                 "--tmpfs", "/tmp:rw,size=32m",
                 "--tmpfs", f"/fuseki/databases:rw,uid=10001,gid=10001,size={size}m",
                 "-v", f"{config}:/opt/fuseki/config.ttl:ro",
                 "-e", "CATALOG_COMPACT_INTERVAL_SECONDS=8", "-e", "CATALOG_COMPACT_THRESHOLD_MIB=1",
                 image).strip()

    def command(*args):
        return docker("exec", cid, *args)

    def sparql(service_name, operation, body):
        return command("wget", "-qO-", "--header=Accept: application/sparql-results+json",
                       "--header=Content-Type: application/sparql-" + operation, "--post-data=" + body,
                       f"http://127.0.0.1:3030/{service_name}/{operation}")

    def digest():
        body = sparql("catalog-demo", "query", QUERY)
        assert body.count("urn:key:") == 2000
        return hashlib.sha256(body.encode()).digest()

    def generation(key):
        return command("ls", "-1", "/fuseki/databases/" + key).split()

    try:
        for _ in range(40):
            try:
                command("wget", "-qO-", "http://127.0.0.1:3030/$/ping")
                break
            except subprocess.CalledProcessError:
                time.sleep(0.5)
        else:
            raise AssertionError("Fuseki did not start")
        sparql("catalog-demo", "update", UPDATE)
        before = digest()
        if size > 256:
            sparql("outside", "update", UPDATE)
        marker = "Compacted catalog demo:" if size > 256 else "Insufficient working space"
        for _ in range(25):
            if marker in docker("logs", cid):
                break
            time.sleep(1)
        else:
            raise AssertionError("Maintenance callback not observed")
        # Give the scheduler another opportunity to run. The same dataset should
        # not be rewritten again, even if its compacted size exceeds the threshold.
        time.sleep(9)
        logs = docker("logs", cid)
        assert logs.count(marker) == 1
        assert digest() == before
        expected = "Data-0002" if size > 256 else "Data-0001"
        assert [x for x in generation("demo") if x.startswith("Data-")] == [expected]
        assert "Data-0002" not in generation("small") + generation("outside")
        print("PASS", marker, expected, "2,000 preserved rows", flush=True)
    except Exception:
        print(docker("logs", cid)[-3000:], file=sys.stderr)
        raise
    finally:
        docker("stop", "-t", "10", cid)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        config = Path(temp, "config.ttl")
        config.write_text(PREFIX + service("catalog-demo", "demo") + service("catalog-small", "small")
                          + service("outside", "outside"))
        config.chmod(0o644)
        for size in (1024, 128):
            check(sys.argv[1], config, size)
