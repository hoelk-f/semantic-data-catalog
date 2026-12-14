package catalog;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.ServiceLoader;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;

import org.apache.jena.fuseki.main.FusekiMain;
import org.apache.jena.fuseki.main.FusekiServer;
import org.apache.jena.fuseki.main.runner.FusekiRunner;
import org.apache.jena.fuseki.main.sys.FusekiModules;
import org.apache.jena.fuseki.main.sys.FusekiAutoModule;
import org.apache.jena.fuseki.system.FusekiLogging;
import org.apache.jena.fuseki.server.DataAccessPoint;
import org.apache.jena.sparql.core.DatasetGraph;
import org.apache.jena.tdb2.DatabaseMgr;
import org.apache.jena.tdb2.sys.DatabaseOps;

import static org.apache.jena.fuseki.Fuseki.serverLog;
import static java.util.concurrent.TimeUnit.SECONDS;

/** Maintain only the derived catalog indexes, in the JVM that owns their TDB2 locks. */
public final class CatalogMaintenance implements FusekiAutoModule {
    private static final Path ROOT = Path.of("/fuseki/databases");
    private static final long MIB = 1024L * 1024;
    private static final long RETRY_SECONDS = 6 * 3600;
    private final Map<String, Instant> retryAfter = new HashMap<>();
    private final Map<String, Long> nextThreshold = new HashMap<>();
    private ScheduledExecutorService timer;

    // Jena 6.2's FusekiMainCmd skips ServiceLoader. Keep its non-admin module
    // set and add just our provider, without enabling other bundled extensions.
    public static void main(String[] args) {
        FusekiLogging.setLogging();
        var maintenance = ServiceLoader.load(FusekiAutoModule.class).stream()
                .filter(p -> p.type() == CatalogMaintenance.class).findFirst().orElseThrow().get();
        var modules = FusekiModules.add(FusekiRunner.fmodsMain(), maintenance);
        FusekiMain.builder(modules, args).build().start().join();
    }

    @Override public String name() { return "Catalog TDB2 maintenance"; }

    @Override public void serverAfterStarting(FusekiServer server) {
        try {
            long interval = setting("CATALOG_COMPACT_INTERVAL_SECONDS", 3600, 5, 86400);
            long threshold = setting("CATALOG_COMPACT_THRESHOLD_MIB", 512, 1, 1048576) * MIB;
            timer = Executors.newSingleThreadScheduledExecutor(
                    Thread.ofPlatform().daemon().name("catalog-maintenance").factory());
            timer.scheduleWithFixedDelay(() -> check(server, threshold), interval, interval, SECONDS);
            serverLog.info("Catalog maintenance scheduled: interval={}s threshold={}MiB", interval, threshold / MIB);
        } catch (IllegalArgumentException ex) {
            serverLog.warn("Catalog maintenance disabled: " + ex.getMessage());
        }
    }

    @Override public void serverStopped(FusekiServer server) {
        if (timer != null) timer.shutdown();
    }

    private static long setting(String name, long fallback, long min, long max) {
        String value = System.getenv(name);
        if (value == null) return fallback;
        try {
            long n = Long.parseLong(value);
            if (n >= min && n <= max) return n;
        } catch (NumberFormatException ignored) { }
        throw new IllegalArgumentException(name + " must be between " + min + " and " + max);
    }

    private void check(FusekiServer server, long threshold) {
        for (DataAccessPoint endpoint : server.getDataAccessPointRegistry().accessPoints()) {
            String name = endpoint.getName();
            if (timer.isShutdown()) return;
            if (!name.matches("/catalog(?:-[a-z0-9][a-z0-9-]*)?")) continue;
            if (Instant.now().isBefore(retryAfter.getOrDefault(name, Instant.MIN))) continue;
            try {
                String id = name.equals("/catalog") ? "catalog" : name.substring("/catalog-".length());
                maintain(id, endpoint.getDataService().getDataset(), threshold);
            } catch (Exception ex) {
                retryAfter.put(name, Instant.now().plusSeconds(RETRY_SECONDS));
                serverLog.warn("Catalog maintenance failed for " + name + ", retry in 6h", ex);
            }
        }
    }

    private void maintain(String id, DatasetGraph graph, long threshold) throws IOException, InterruptedException {
        var location = DatabaseMgr.location(graph);
        Path dir = ROOT.resolve(id);
        if (location == null || location.isMem() ||
                !Path.of(location.getDirectoryPath()).toRealPath().equals(dir)) {
            throw new IOException("Unexpected TDB2 database directory, skipping");
        }
        long before = allocatedBytes(dir);
        if (before < nextThreshold.getOrDefault(id, threshold)) return;

        // Jena builds a second generation before switching. Leave headroom for writes.
        long free = Files.getFileStore(dir).getUsableSpace();
        if (free < 2 * before + 256 * MIB) {
            throw new IOException("Insufficient working space: " + free + " bytes free for " + before + " bytes");
        }

        serverLog.info("Compacting catalog {}: allocated={}", id, before);
        DatabaseMgr.compact(graph, true);
        long after = allocatedBytes(dir);
        // A large live dataset must not trigger another rewrite at every check.
        long limit = Math.max(threshold, 2 * after);
        nextThreshold.put(id, limit);
        serverLog.info("Compacted catalog {}: before={} after={} nextThreshold={}", id, before, after, limit);
        if (after >= threshold) serverLog.warn("Catalog {} exceeds threshold even after compaction", id);
    }

    private static long allocatedBytes(Path dir) throws IOException, InterruptedException {
        // Sparse TDB2 files can be much larger than their allocated blocks. Measure
        // only Jena's active generation, excluding any backups and older generations.
        Path active = DatabaseOps.findStorageLocation(dir);
        if (active == null || !active.toRealPath().getParent().equals(dir) || Files.isSymbolicLink(active)) {
            throw new IOException("Unexpected TDB2 generation");
        }
        Process du = new ProcessBuilder("du", "-sk", active.toString()).start();
        try {
            if (!du.waitFor(30, SECONDS) || du.exitValue() != 0) throw new IOException("du failed or timed out");
            try (var output = du.inputReader()) {
                return Long.parseLong(output.readLine().split("\\s+", 2)[0]) * 1024;
            }
        } finally {
            if (du.isAlive()) du.destroyForcibly();
        }
    }
}
