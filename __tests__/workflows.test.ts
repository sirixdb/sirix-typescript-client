import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {runInNewContext} from "node:vm";

interface Step {name?: string, if?: string, run?: string}
interface Workflow {
    on: Record<string, unknown>;
    jobs: Record<string, {if?: string, "timeout-minutes"?: number | string, steps: Step[]}>;
}
const yaml = require("js-yaml") as {safeLoad(input: string): Workflow};
const ci = yaml.safeLoad(readFileSync(".github/workflows/ci.yml", "utf8"));
const publish = yaml.safeLoad(readFileSync(".github/workflows/npm-publish.yml", "utf8"));

function evaluate(value: string | number | undefined, event: string): unknown {
    if (typeof value !== "string") {
        return value ?? true;
    }
    const expression = value.startsWith("${{") ? value.slice(3, -2) : value;
    return runInNewContext(expression, {github: {event_name: event}});
}

describe("release and mutation workflow policy (TSC-304, TSC-305)", () => {
    test("only published releases can trigger publishing", () => {
        expect(publish.on).toEqual({release: {types: ["published"]}});
    });

    test.each([
        ["v1.2.3", "1.2.3", 0],
        ["1.2.3", "1.2.3", 0],
        ["v1.2.3-beta.1", "1.2.3-beta.1", 0],
        ["v1.2.4", "1.2.3", 1],
        ["v1.2.3", "1.2.3-beta.1", 1],
        ["", "1.2.3", 1],
    ])("release guard checks tag %s against version %s", (tag, version, status) => {
        const guard = publish.jobs.publish.steps.find(step => step.name === "Check that package.json matches the release tag")!;
        expect(evaluate(guard.if, "release")).toBe(true);
        const directory = mkdtempSync(join(process.cwd(), ".release-guard-"));
        try {
            writeFileSync(join(directory, "package.json"), JSON.stringify({version}));
            const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", guard.run!], {
                cwd: directory,
                env: {...process.env, GITHUB_REF_NAME: tag as string},
                encoding: "utf8",
                timeout: 5000,
            });
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(status);
        } finally {
            rmSync(directory, {recursive: true, force: true});
        }
    });

    test("full mutation runs have scheduled and manual non-publishing entry points", () => {
        expect(ci.on.schedule).toEqual([{cron: "0 3 * * 1"}]);
        expect(Object.hasOwn(ci.on, "workflow_dispatch")).toBe(true);
        expect(Object.hasOwn(ci.on, "pull_request")).toBe(true);
    });

    test.each(["pull_request", "schedule", "workflow_dispatch"])("selects a bounded mutation run for %s", event => {
        const mutation = ci.jobs.mutation;
        expect(evaluate(mutation.if, event)).toBe(true);
        const changed = mutation.steps.find(step => step.name === "Mutate changed source files")!;
        const full = mutation.steps.find(step => step.name === "Mutate all configured source files")!;
        expect(evaluate(changed.if, event)).toBe(event === "pull_request");
        expect(evaluate(full.if, event)).toBe(event !== "pull_request");
        expect(evaluate(mutation["timeout-minutes"], event)).toBe(event === "pull_request" ? 20 : 60);
    });
});
