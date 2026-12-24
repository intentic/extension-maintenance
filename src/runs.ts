import type { AgentSummary } from "@intentic/sandbox-contract/schemas/agents";
import type { ChoreOutcome } from "./chores";
import {
    type BatchRunKind,
    batchConversationId,
    batchReportingClause,
    batchResultPath,
    batchRunIdAt,
    batchRunManifestPath,
    batchRunPrefix,
    batchRunsDir,
    parseBatchFile,
} from "@intentic/sandbox-contract/batch-runs";

// A chore run: one chore, one repository, one moment. Directory layout, run/conversation ids and file-survival
// machinery live in the shared batch-run substrate (sandbox-contract/batch-runs.ts); this owns only the manifest's
// fields and the three outcomes.

const KIND: BatchRunKind = {
    runsDir: `records/chores/runs`,
    prefix: `mt`,
    // Deeper than acceptance's: a sweep across repositories spends several run directories in one night.
    scanRuns: 30,
};

export const RUNS_DIR = batchRunsDir(KIND);
export const SCAN_RUNS = KIND.scanRuns;
export const ANY_RUN_PREFIX = batchRunPrefix(KIND);

export const runIdAt = (epochMs: number): string => batchRunIdAt(epochMs);
export const conversationIdOf = (runId: string): string => batchConversationId(KIND, runId);
export const runManifestPath = (runId: string): string => batchRunManifestPath(KIND, runId);
export const resultPath = (runId: string): string => batchResultPath(KIND, runId);
// What a scheduled wake is told to do: a file its automation's stored prompt can name, written by the check that wakes it
// (server/due-check.ts) and written over by that chore's next.
export const briefPath = (chore: string): string => `.intentic/records/chores/scheduled/${chore}.md`;

export interface RunManifest {
    readonly runId: string;
    readonly createdAt: number;
    readonly repo: string;
    readonly chore: string;
    // Evidence the run started against, copied in at launch so the ledger can answer 'ran against THIS?' later.
    readonly digest: string;
    // The conversation a run pressed on the board opened. Absent on a scheduled run, whose wake has none yet when the
    // check writes this; `conversationOf` finds it by the automation.
    readonly conversationId?: string | undefined;
    // The automation whose check wrote this run (server/due-check.ts). Absent on one pressed on the board.
    readonly automation?: string | undefined;
    // What the row said when the turn started, readable months later without reconstructing evidence.
    readonly headline: string;
}

// What the agent writes when done. Just two fields; anything longer belongs in the transcript, one click from the row.
export interface RunResult {
    readonly outcome: ChoreOutcome;
    readonly summary: string;
}

const OUTCOMES = new Set<string>([`acted`, `reported`, `clean`]);

// Skips a manifest whose shape has changed, rather than throwing. The substrate handles truncated files; this checks
// what a chore manifest must carry.
export const parseManifest = (text: string): RunManifest | undefined =>
    parseBatchFile(text, (value) => {
        const manifest = value as Partial<RunManifest>;
        const { runId, repo, chore, automation } = manifest;
        if (typeof runId !== `string` || typeof repo !== `string` || typeof chore !== `string`) {
            return undefined;
        }
        const opened = automation === undefined ? { conversationId: conversationIdOf(runId) } : {};
        return { createdAt: 0, digest: ``, headline: ``, ...opened, ...manifest, runId, repo, chore };
    });

// The conversation a run is worked in. A scheduled run's is the first of its automation's that the model answered after
// the check wrote the run; several runs share it, one per repository the chore was due in.
export const conversationOf = (manifest: RunManifest, roster: readonly AgentSummary[]): AgentSummary | undefined => {
    const { automation, conversationId, createdAt } = manifest;
    if (automation === undefined) {
        return roster.find((agent) => agent.id === conversationId);
    }
    const workedAt = (agent: AgentSummary): number => agent.answeredAt ?? agent.updatedAt;
    return roster
        .filter((agent) => agent.origin?.automationId === automation && workedAt(agent) >= createdAt)
        .toSorted((left, right) => workedAt(left) - workedAt(right))[0];
};

// No result (still running, or the turn died) and an unrecognised outcome both read as undefined; the panel falls back
// to the fleet's live status rather than guessing.
export const parseResult = (text: string): RunResult | undefined =>
    parseBatchFile(text, ({ outcome, summary }) =>
        typeof outcome !== `string` || !OUTCOMES.has(outcome)
            ? undefined
            : { outcome: outcome as ChoreOutcome, summary: typeof summary === `string` ? summary : `` },
    );

// Splits backticked literals from prose so the row can render them as code. An unbalanced backtick count means it isn't
// markup at all; returned as one plain span.
export const summarySpans = (summary: string): { text: string; code: boolean }[] => {
    const pieces = summary.split("`");
    return pieces.length % 2 === 0 ? [{ text: summary, code: false }] : pieces.map((text, index) => ({ text, code: index % 2 === 1 }));
};

// Only part of the chore's turn that needs the run id. The three outcomes are spelled out because `clean` must read as
// good, not a failure, or a model avoids it and the chore never goes quiet.
export const reportingClause = (runId: string): string =>
    batchReportingClause({
        path: resultPath(runId),
        fields: `{"outcome": "acted" | "reported" | "clean", "summary": "<one or two sentences>"}`,
        outcomes:
            `Use "acted" if you changed something, "reported" if you are handing back findings without changing anything, and "clean" if you ` +
            `checked and the findings did not hold up: a tool was wrong, or the situation is deliberate. "clean" is a good outcome and the ` +
            `most useful one you can give when it is true: it is what stops this chore being raised again over the same evidence.`,
    });

// What a finished run needs for promotion: its manifest, and whether it has ended with a result.
export interface PromotableRun {
    readonly manifest: RunManifest;
    readonly result: RunResult | undefined;
    readonly running: boolean;
}

// The runs to write into the ledger, from runs newest first and each chore's row as the ledger holds it now
// (`repo|chore` to its `ranAt`, undefined for a chore with no row yet; a chore missing from it is not one the backend
// would take). Only the newest finished run per chore, and only when newer than its row: the ledger keeps ONE row per
// chore, so promoting every run it did not name had two finished runs of one chore overwrite each other on every
// report, twice a second per open tab, and the chore flicker between due and clear (2026-11-26).
export const promotable = <Run extends PromotableRun>(runs: readonly Run[], ledger: ReadonlyMap<string, number | undefined>): Run[] => {
    const newest = new Map<string, Run>();
    for (const run of runs) {
        const key = `${run.manifest.repo}|${run.manifest.chore}`;
        if (run.result !== undefined && !run.running && !newest.has(key)) {
            newest.set(key, run);
        }
    }
    return [...newest].flatMap(([key, run]) => (ledger.has(key) && run.manifest.createdAt > (ledger.get(key) ?? -Infinity) ? [run] : []));
};
