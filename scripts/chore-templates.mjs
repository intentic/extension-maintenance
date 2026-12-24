#!/usr/bin/env node
// Writes the code chores' automation templates into intentic-extension.json from this extension's chores book
// (src/chores, read as TypeScript by Node's own type stripping): one template per chore the book says is worth running
// unattended. Each wakes on the board's own verdict (the `chore-due` watch kind, src/server/due-check.ts), which writes
// what to do into the file the prompt names. The sandbox computed these itself until 2026-11-26; now they are this
// extension's, offered while it is on, and static in the manifest so the daemon reads them like any extension's. Every
// other template (the two chores the book cannot measure, review-agent-work and dreaming-session) is left as it is. Run
// it after changing the book; `--check` writes nothing and exits 1 when the manifest differs from it.
import { readFile, writeFile } from "node:fs/promises";
import { CHORES } from "../src/chores/index.ts";
import { briefPath } from "../src/runs.ts";

const MANIFEST = new URL("../intentic-extension.json", import.meta.url);

const prompt = (chore) =>
    `${chore.title} wherever the Maintenance board says it is due.\n\n` +
    `The board wrote one brief for each repository it is due in into ${briefPath(chore.id)}. Read that file whole, then work through its ` +
    `briefs in order, one repository at a time. Each brief ends with a file to write your conclusion into: write it before you start ` +
    `the next brief, because that file is what tells the board the chore was done there.\n\n` +
    `Skip a brief whose conclusion is already written. If all of them are, or the file is missing, nothing is due: say so and stop.`;

/** The book's scheduled chores, as the templates the composer offers. */
export const bookTemplates = () =>
    CHORES.flatMap((chore) =>
        chore.automation === undefined
            ? []
            : [
                  {
                      id: chore.id,
                      title: chore.title,
                      // An open string from the book; an unknown name falls back to the icon set's default glyph.
                      icon: chore.icon,
                      trigger: { kind: "schedule", cron: chore.automation.cron },
                      description: chore.description,
                      source: { kind: "chore-due", chore: chore.id },
                      prompt: prompt(chore),
                      note: chore.automation.note,
                      offer: "create",
                      chore: true,
                  },
              ],
    );

const main = async () => {
    const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
    const book = bookTemplates();
    const fromBook = new Set(book.map((template) => template.id));
    // Hand-written ones first, as they stand; the book's after them, in the book's order.
    const kept = (manifest.contributes.automationTemplates ?? []).filter((template) => !fromBook.has(template.id));
    const next = { ...manifest, contributes: { ...manifest.contributes, automationTemplates: [...kept, ...book] } };
    const text = `${JSON.stringify(next, null, 4)}\n`;
    if (process.argv.includes("--check")) {
        const current = await readFile(MANIFEST, "utf8");
        if (current !== text) {
            process.stderr.write("intentic-extension.json's chore templates are behind the chores book: run `node scripts/chore-templates.mjs`\n");
            process.exit(1);
        }
        return;
    }
    await writeFile(MANIFEST, text);
};

if (import.meta.url === `file://${process.argv[1]}`) {
    await main();
}
