import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { choreById } from "../chores/chores.ts";
import { parseManifest, parseResult, promotable, type RunManifest, type RunResult, resultPath, RUNS_DIR, SCAN_RUNS } from "../runs.ts";
import { REPO_ROOT } from "./routes.ts";
import type { ChoresStore } from "./store.ts";

// A FINISHED CHORE RUN INTO THE LEDGER, by the backend, whoever has Maintenance open. A chore run is an isolated agent
// turn whose only report is the result file it writes last (runs.ts); the ledger row that says it ran (ranAt, outcome,
// against which evidence) is what turns the chore `stale` rather than `due` and quiets the rail badge. Until 2026-12-16
// the view wrote that row, from a watch, so a turn that finished while nobody had the view open left its chore due and
// the badge counting it until somebody looked. Here it is promoted when its result file lands (the backend hears the
// workspace's file events), at activation for one that landed while the backend was down, and on a slow backstop.
//
// A run with a result file is taken as finished: writing it is the turn's last act (the reporting clause), and the
// backend cannot see the fleet. The rule for which runs go in is runs.ts's `promotable`, the one the view used: each
// chore's newest finished run, only when newer than its row, so promotion is idempotent and any number of these may run.

export interface RunPromoterDeps {
    readonly root: string;
    readonly store: ChoresStore;
    // Every repo the daemon discovers, by its wire id; the workspace root's own is REPO_ROOT.
    readonly repos: () => Promise<readonly string[]>;
    readonly log: (message: string) => void;
}

interface StoredRun {
    readonly manifest: RunManifest;
    readonly result: RunResult | undefined;
    readonly running: false;
}

const readText = async (path: string): Promise<string | undefined> => {
    try {
        return await readFile(path, `utf8`);
    } catch {
        return undefined;
    }
};

export interface RunPromoter {
    // Writes every finished run the ledger does not yet hold; answers how many rows it wrote.
    readonly promote: () => Promise<number>;
    // Whether a batch of workspace-relative changed paths may hold a run's result; an empty batch is "anything may have".
    readonly concerns: (paths: readonly string[]) => boolean;
}

export const createRunPromoter = (deps: RunPromoterDeps): RunPromoter => {
    const runsDir = join(deps.root, RUNS_DIR);

    // Newest first, as deep as every other reader of runs goes (SCAN_RUNS); run ids sort by time.
    const readRuns = async (): Promise<StoredRun[]> => {
        const entries = await readdir(runsDir, { withFileTypes: true }).catch(() => []);
        const dirs = entries
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .toSorted((left, right) => right.localeCompare(left))
            .slice(0, SCAN_RUNS);
        const runs = await Promise.all(
            dirs.map(async (dir): Promise<StoredRun | undefined> => {
                const text = await readText(join(runsDir, dir, `run.json`));
                const manifest = text === undefined ? undefined : parseManifest(text);
                if (manifest === undefined) {
                    return undefined;
                }
                const resultText = await readText(join(deps.root, resultPath(manifest.runId)));
                return { manifest, result: resultText === undefined ? undefined : parseResult(resultText), running: false };
            }),
        );
        return runs.flatMap((run) => (run === undefined ? [] : [run])).toSorted((left, right) => right.manifest.createdAt - left.manifest.createdAt);
    };

    const promote = async (): Promise<number> => {
        const runs = await readRuns();
        if (!runs.some((run) => run.result !== undefined)) {
            return 0;
        }
        const repos = new Set([REPO_ROOT, ...(await deps.repos())]);
        const ledger = await deps.store.ledger();
        // Each chore's row as the ledger holds it, for the chores a run could be promoted into: a repo that still exists
        // and a chore in the book, as the routes take a ledger write.
        const rows = new Map<string, number | undefined>();
        for (const { manifest } of runs) {
            if (repos.has(manifest.repo) && choreById(manifest.chore) !== undefined) {
                const row = ledger.find((entry) => entry.repo === manifest.repo && entry.chore === manifest.chore);
                rows.set(`${manifest.repo}|${manifest.chore}`, row?.ranAt);
            }
        }
        const pending = promotable(runs, rows);
        for (const run of pending) {
            if (run.result === undefined) {
                continue;
            }
            await deps.store.recordLedger({
                repo: run.manifest.repo,
                chore: run.manifest.chore,
                // When the run was started, not now: the evidence it answered is what it found then.
                ranAt: run.manifest.createdAt,
                runId: run.manifest.runId,
                outcome: run.result.outcome,
                digest: run.manifest.digest,
            });
        }
        if (pending.length > 0) {
            deps.log(`recorded ${pending.length} finished chore run${pending.length === 1 ? `` : `s`} in the ledger`);
        }
        return pending.length;
    };

    // One promotion at a time, and one more after it for whatever landed meanwhile.
    let current: Promise<number> | undefined;
    let again = false;
    const promoteOnce = async (): Promise<number> => {
        if (current !== undefined) {
            again = true;
            return await current;
        }
        current = (async () => {
            let written = 0;
            do {
                again = false;
                written += await promote();
            } while (again);
            return written;
        })();
        try {
            return await current;
        } finally {
            current = undefined;
        }
    };

    return {
        promote: promoteOnce,
        concerns: (paths) => paths.length === 0 || paths.some((path) => path.startsWith(`${RUNS_DIR}/`) && path.endsWith(`/result.json`)),
    };
};
