import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionServerApi } from "@intentic/extension-api";
import { afterEach, describe, expect, test } from "vitest";
import { conversationIdOf, resultPath, type RunManifest, runIdAt, runManifestPath } from "../runs.ts";
import { createRunPromoter } from "./promoter.ts";
import { activateServer } from "./server.ts";
import { choresStore } from "./store.ts";

// A chore turn that finishes while nobody has Maintenance open is written into the ledger by the backend, so the chore
// reads `stale` rather than `due` and the rail badge stops counting it, without anyone opening the view (2026-12-16; a
// watch in the view did it before, and only while the view was open).

const dirs: string[] = [];
afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const workspace = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), `chores-promote-`));
    dirs.push(root);
    return root;
};

const write = async (root: string, path: string, body: unknown): Promise<void> => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(body));
};

// A run as the view starts it: the manifest first, the result when the agent is done.
const startRun = async (root: string, at: number, run: { repo: string; chore: string; digest?: string }): Promise<RunManifest> => {
    const runId = runIdAt(at);
    const manifest: RunManifest = { runId, createdAt: at, repo: run.repo, chore: run.chore, digest: run.digest ?? `d-${at}`, conversationId: conversationIdOf(runId), headline: `h` };
    await write(root, runManifestPath(runId), manifest);
    return manifest;
};
const finish = async (root: string, manifest: RunManifest, outcome: `acted` | `reported` | `clean`): Promise<void> => {
    await write(root, resultPath(manifest.runId), { outcome, summary: `done` });
};

const promoterOf = (root: string) => {
    const store = choresStore(root);
    return { store, promoter: createRunPromoter({ root, store, repos: async () => [`app`], log: () => undefined }) };
};

describe(`the run promoter`, () => {
    test(`writes a finished run into the ledger with nobody looking, at the time it was started`, async () => {
        const root = await workspace();
        const { store, promoter } = promoterOf(root);
        const run = await startRun(root, 1_000, { repo: `app`, chore: `dead-code` });
        // Still at work: nothing to say yet.
        expect(await promoter.promote()).toBe(0);
        expect(await store.ledger()).toEqual([]);

        await finish(root, run, `clean`);
        expect(await promoter.promote()).toBe(1);
        expect(await store.ledger()).toEqual([{ repo: `app`, chore: `dead-code`, ranAt: 1_000, runId: run.runId, outcome: `clean`, digest: run.digest }]);
        // Idempotent: the row already says it, whoever else promotes.
        expect(await promoter.promote()).toBe(0);
    });

    test(`takes each chore's newest finished run only, and only into a chore of the book on a repo that exists`, async () => {
        const root = await workspace();
        const { store, promoter } = promoterOf(root);
        const older = await startRun(root, 1_000, { repo: `app`, chore: `dead-code` });
        const newer = await startRun(root, 2_000, { repo: `app`, chore: `dead-code` });
        await finish(root, older, `acted`);
        await finish(root, newer, `reported`);
        await finish(root, await startRun(root, 3_000, { repo: `root`, chore: `duplication` }), `acted`);
        await finish(root, await startRun(root, 4_000, { repo: `gone`, chore: `dead-code` }), `acted`);
        await finish(root, await startRun(root, 5_000, { repo: `app`, chore: `no-such-chore` }), `acted`);

        expect(await promoter.promote()).toBe(2);
        const ledger = await store.ledger();
        expect(ledger.map((entry) => [entry.repo, entry.chore, entry.ranAt, entry.outcome]).toSorted((left, right) => Number(left[2]) - Number(right[2]))).toEqual([
            [`app`, `dead-code`, 2_000, `reported`],
            [`root`, `duplication`, 3_000, `acted`],
        ]);
    });

    test(`leaves a row newer than the run alone`, async () => {
        const root = await workspace();
        const { store, promoter } = promoterOf(root);
        await store.recordLedger({ repo: `app`, chore: `dead-code`, ranAt: 9_000, runId: `later`, outcome: `acted`, digest: `x` });
        await finish(root, await startRun(root, 1_000, { repo: `app`, chore: `dead-code` }), `clean`);
        expect(await promoter.promote()).toBe(0);
        expect((await store.ledger())[0]?.runId).toBe(`later`);
    });
});

describe(`the backend`, () => {
    // The members activateServer reaches, with a file event the test fires itself.
    const hostOf = (root: string) => {
        const heard: ((paths: readonly string[]) => void)[] = [];
        const disposable = { dispose: () => undefined };
        const api = {
            workspaceRoot: root,
            log: () => undefined,
            routes: { mount: () => undefined },
            checks: { serve: () => disposable },
            daemon: { json: async (path: string) => (path === `/workspace/repos` ? { repos: [`app`] } : { files: 0 }) },
            workspace: {
                onDidChangeFiles: (listener: (paths: readonly string[]) => void) => {
                    heard.push(listener);
                    return disposable;
                },
            },
            events: { onActivity: () => disposable },
            exec: async () => ({ waitedMs: 0, stdout: ``, stderr: ``, truncated: false, refused: `not here` }),
        };
        return { api: api as unknown as ExtensionServerApi, changed: (paths: readonly string[]) => heard.forEach((listener) => listener(paths)) };
    };

    const settled = async (check: () => Promise<boolean>): Promise<void> => {
        for (let tries = 0; tries < 100 && !(await check()); tries += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };

    test(`records a run that finished while it was down as it starts, and one that finishes later as its result lands`, async () => {
        const root = await workspace();
        const store = choresStore(root);
        await finish(root, await startRun(root, 1_000, { repo: `app`, chore: `dead-code` }), `clean`);
        const { api, changed } = hostOf(root);
        const activation = activateServer(api);
        try {
            await settled(async () => (await store.ledger()).length === 1);
            expect((await store.ledger()).map((entry) => entry.chore)).toEqual([`dead-code`]);

            const later = await startRun(root, 2_000, { repo: `app`, chore: `duplication` });
            await finish(root, later, `acted`);
            changed([resultPath(later.runId)]);
            await settled(async () => (await store.ledger()).length === 2);
            expect((await store.ledger()).map((entry) => entry.chore)).toEqual([`dead-code`, `duplication`]);
        } finally {
            await activation.deactivate?.();
        }
    });
});
