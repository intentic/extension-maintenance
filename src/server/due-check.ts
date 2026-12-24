import { join } from "node:path";
import { writeFileAtomic } from "@intentic/base/fs";
import type { WatchCheckHandler } from "@intentic/extension-api";
import { assessReport, choreById, CHORES, type ChoresReport, type ChoreVerdict, repoLabel } from "../chores/index.ts";
import { briefPath, reportingClause, type RunManifest, runIdAt, runManifestPath } from "../runs.ts";

// WHAT THE BOARD SAYS IS DUE, AS AN AUTOMATION'S CONDITION (`contributes.watchKinds`, `chore-due`): the three scheduled
// templates wake on it. The board's own verdict decides, over the measurements it already holds, and the wake is given the
// briefs a press on the board would send, one repository each, every one with a run of its own to report into; the promoter
// writes those results into the ledger, so a chore done at night is no longer due in the morning. Until 2026-12-24 each
// template measured again with a shell guard at the workspace's root and reported to nobody: the chore stayed due after the
// agent did it, and the dead-code guard could not pass where the root is not itself a package.

export const CHORE_DUE = `chore-due`;

// One turn works the briefs one after another, so a wake takes this many repositories, live risks first; the rest are
// still due at the next. Three chores at this many stay inside what every reader of runs goes back (runs.ts, SCAN_RUNS).
const REPOS_PER_WAKE = 8;

export interface DueCheckDeps {
    readonly root: string;
    readonly report: () => Promise<ChoresReport>;
}

const outstanding = (chore: string, report: ChoresReport, now: number): ChoreVerdict[] =>
    assessReport(report, now)
        .filter((verdict) => verdict.chore.id === chore && verdict.state === `due` && !verdict.settled)
        .toSorted((left, right) => Number(right.severity === `warning`) - Number(left.severity === `warning`));

export const dueCheck =
    ({ root, report }: DueCheckDeps): WatchCheckHandler =>
    async ({ params, automationId }) => {
        const chore = choreById(String(params[`chore`]));
        if (chore === undefined) {
            return { pass: false, detail: `the board has no chore "${String(params[`chore`])}"; it has ${CHORES.map(({ id }) => id).join(`, `)}` };
        }
        const now = Date.now();
        const due = outstanding(chore.id, await report(), now);
        if (due.length === 0) {
            return { pass: false, detail: `"${chore.title}" is not due in any repository` };
        }
        // Tried by hand, with no automation behind it to do the work: what it saw, and nothing written.
        if (automationId === undefined) {
            return { pass: true, output: due.map((verdict) => `${repoLabel(verdict.repo)}: ${verdict.headline}`).join(`\n`) };
        }
        const taken = due.slice(0, REPOS_PER_WAKE);
        const briefs: string[] = [];
        for (const { repo, digest, headline, prompt } of taken) {
            const manifest: RunManifest = { runId: runIdAt(now), createdAt: now, repo, chore: chore.id, digest, headline, automation: automationId };
            await writeFileAtomic(join(root, runManifestPath(manifest.runId)), JSON.stringify(manifest, null, 2));
            briefs.push(`## Brief ${briefs.length + 1} of ${taken.length}: ${repoLabel(repo)}\n\n${prompt ?? ``}\n\n${reportingClause(manifest.runId)}`);
        }
        await writeFileAtomic(join(root, briefPath(chore.id)), `# ${chore.title}: what is due\n\n${briefs.join(`\n\n`)}\n`);
        // Nothing handed on: what a check answers is wrapped as words from outside the sandbox, and a turn that reads
        // those is held to stricter rules. The brief is the board's own.
        return { pass: true, output: `` };
    };
