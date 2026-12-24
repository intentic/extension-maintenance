import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeExtensionApi } from "@intentic/extension-api/testing";
import { afterEach, describe, expect, test } from "vitest";
import type { ProbeResult } from "../chores/schema.ts";
import { briefPath, parseManifest, type RunManifest, resultPath, RUNS_DIR } from "../runs.ts";
import { activateServer } from "./server.ts";
import { choresStore } from "./store.ts";

// The condition the scheduled chores wake on (`chore-due`), asked the way the daemon asks it, against the backend as it
// starts: what the board says is due wakes the automation, with a brief per repository, and what the agent then writes is
// what makes the board stop saying it.

const dirs: string[] = [];
const stops: (() => unknown)[] = [];
afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const deadCode = (files: number, ranAt: number): ProbeResult => ({
    id: `knip`,
    state: `ok`,
    ranAt,
    tookMs: 1,
    facts: { id: `knip`, deadCode: { files, exports: 0, types: 0, dependencies: 0, devDependencies: 0, sample: files === 0 ? [] : [`src/gone.ts`] } },
});

const backend = async (repos: readonly string[]) => {
    const root = await mkdtemp(join(tmpdir(), `chores-due-`));
    dirs.push(root);
    // The workspace root is not a package itself, which is what the old dead-code guard could not pass.
    for (const repo of repos) {
        await mkdir(join(root, repo), { recursive: true });
        await writeFile(join(root, repo, `package.json`), JSON.stringify({ name: repo }));
    }
    const manifest = JSON.parse(await readFile(new URL(`../../intentic-extension.json`, import.meta.url), `utf8`)) as Parameters<typeof fakeExtensionApi>[0]["manifest"];
    const fake = await fakeExtensionApi({
        manifest,
        workspaceRoot: root,
        daemon: (request) => Response.json(new URL(request.url).pathname === `/workspace/repos` ? { repos } : { files: 3 }),
    });
    const activation = activateServer(fake.api);
    stops.push(() => activation.deactivate?.());
    const runs = async (): Promise<RunManifest[]> => {
        const ids = await readdir(join(root, RUNS_DIR)).catch(() => []);
        return await Promise.all(ids.toSorted().map(async (id) => parseManifest(await readFile(join(root, RUNS_DIR, id, `run.json`), `utf8`)) as RunManifest));
    };
    const ask = (automationId?: string) => fake.check(`chore-due`, { params: { chore: `dead-code` }, ...(automationId === undefined ? {} : { automationId }) });
    return { root, fake, store: choresStore(root), runs, ask };
};

describe(`the chore-due check`, () => {
    test(`wakes with a brief for each repository the board says is due, and a run of its own to report into`, async () => {
        const { root, store, runs, ask } = await backend([`app`, `lib`, `tidy`]);
        await store.recordProbe(`app`, deadCode(2, Date.now() - 1000));
        await store.recordProbe(`lib`, deadCode(1, Date.now() - 1000));
        await store.recordProbe(`tidy`, deadCode(0, Date.now() - 1000));

        // Empty, so the wake is not told it read something from outside.
        expect(await ask(`nightly`)).toEqual({ pass: true, output: `` });

        const written = await runs();
        expect(written.map(({ repo, chore, automation, conversationId }) => ({ repo, chore, automation, conversationId }))).toEqual([
            { repo: `app`, chore: `dead-code`, automation: `nightly`, conversationId: undefined },
            { repo: `lib`, chore: `dead-code`, automation: `nightly`, conversationId: undefined },
        ]);
        const brief = await readFile(join(root, briefPath(`dead-code`)), `utf8`);
        for (const run of written) {
            expect(brief).toContain(`Clear out dead code in ${run.repo}.`);
            expect(brief).toContain(resultPath(run.runId));
        }
        expect(brief).not.toContain(`tidy`);
    });

    test(`a chore done at night is no longer due: the result it wrote is in the ledger, and the next night does not wake`, async () => {
        const { root, fake, store, runs, ask } = await backend([`app`]);
        await store.recordProbe(`app`, deadCode(2, Date.now() - 1000));
        await ask(`nightly`);
        const [run] = await runs();
        const path = resultPath(run?.runId ?? ``);
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), JSON.stringify({ outcome: `acted`, summary: `two files gone` }));
        fake.emit({ kind: `files`, paths: [path] });
        await expect.poll(async () => (await store.ledger()).map(({ repo, chore, outcome, runId }) => [repo, chore, outcome, runId])).toEqual([
            [`app`, `dead-code`, `acted`, run?.runId],
        ]);

        expect(await ask(`nightly`)).toEqual({ pass: false, detail: `"Clear out dead code" is not due in any repository` });
        expect(await runs()).toHaveLength(1);
    });

    test(`tried by hand it says what is due and writes nothing`, async () => {
        const { store, runs, ask } = await backend([`app`]);
        await store.recordProbe(`app`, deadCode(2, Date.now() - 1000));
        expect(await ask()).toEqual({ pass: true, output: `app: 2 unreferenced files, 0 unused exports, 0 unused dependencies` });
        expect(await runs()).toEqual([]);
    });

    test(`does not wake for a repository nothing measured`, async () => {
        const { ask } = await backend([`app`]);
        expect(await ask(`nightly`)).toMatchObject({ pass: false });
    });
});
