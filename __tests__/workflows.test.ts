import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {runInNewContext} from "node:vm";

interface Step {
    id?: string, name?: string, if?: string, run?: string, uses?: string,
    env?: Record<string, string>, with?: Record<string, unknown>,
}
interface Job {
    if?: string, needs?: string | string[], "timeout-minutes"?: number | string, steps: Step[],
    outputs?: Record<string, string>, strategy?: {"fail-fast": boolean, matrix: string},
}
interface Workflow {
    on: Record<string, unknown>;
    jobs: Record<string, Job>;
}
const yaml = require("js-yaml") as {safeLoad(input: string): Workflow};
const ci = yaml.safeLoad(readFileSync(".github/workflows/ci.yml", "utf8"));
const publish = yaml.safeLoad(readFileSync(".github/workflows/npm-publish.yml", "utf8"));

function evaluate(value: string | number | undefined, event: string,
                  context: {needs?: Record<string, {result?: string, [key: string]: unknown}>, [key: string]: unknown} = {}): unknown {
    if (typeof value !== "string") {
        return value ?? true;
    }
    if (value.includes("${{") && !value.startsWith("${{")) {
        return value.replace(/\$\{\{(.*?)\}\}/g, (_match, expression: string) =>
            String(evaluate(expression, event, context)));
    }
    const expression = value.startsWith("${{") ? value.slice(3, -2) : value;
    let explicitStatus = false;
    const result = runInNewContext(expression, {
        github: {event_name: event}, always: () => { explicitStatus = true; return true; }, fromJSON: JSON.parse, ...context,
    });
    // GitHub implicitly adds success() to job conditions without a status
    // function. A final check must opt out to run after failed/skipped needs.
    if (typeof result === "boolean" && !explicitStatus &&
        Object.values(context.needs ?? {}).some(job => job.result && job.result !== "success")) {
        return false;
    }
    return result;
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

    test.each(["pull_request", "schedule", "workflow_dispatch", "push"])("selects mutation jobs for %s", event => {
        const mutation = ci.jobs.mutation;
        expect(evaluate(mutation.if, event)).toBe(event !== "push");
        const plan = ci.jobs.mutation_plan;
        expect(evaluate(plan.if, event)).toBe(event === "pull_request");
        const shards = ci.jobs.mutation_shards;
        const needs = {mutation_plan: {outputs: {files: '["src/client.ts"]'}}};
        expect(evaluate(shards.if, event, {needs})).toBe(event === "pull_request");
        needs.mutation_plan.outputs.files = "[]";
        expect(evaluate(shards.if, event, {needs})).toBe(false);
        expect(shards.needs).toBe("mutation_plan");
        expect(shards.strategy?.["fail-fast"]).toBe(false);
        expect(shards["timeout-minutes"]).toBe(20);
        expect(mutation.needs).toEqual(["mutation_plan", "mutation_shards"]);
        const combined = mutation.steps.find(step => step.name === "Enforce combined mutation score")!;
        const full = mutation.steps.find(step => step.name === "Mutate all configured source files")!;
        expect(evaluate(combined.if, event)).toBe(event === "pull_request");
        expect(evaluate(full.if, event)).toBe(event !== "pull_request");
        expect(evaluate(mutation["timeout-minutes"], event)).toBe(event === "pull_request" ? 5 : 60);
    });

    test.each(["success", "failure", "cancelled", "skipped"])("the final check runs after %s shards", result => {
        expect(evaluate(ci.jobs.mutation.if, "pull_request", {needs: {
            mutation_plan: {result: "success"}, mutation_shards: {result},
        }})).toBe(true);
    });

    test("matrix and verdict inputs carry the complete plan and job results", () => {
        const plan = ci.jobs.mutation_plan;
        const steps = {plan: {outputs: {
            files: '["src/client.ts","src/resource.ts"]',
            matrix: '{"include":[{"file":"src/client.ts","shard":0},{"file":"src/resource.ts","shard":1}]}',
        }}};
        const outputs = Object.fromEntries(Object.entries(plan.outputs!).map(([key, value]) =>
            [key, evaluate(value, "pull_request", {steps})]));
        const needs = {mutation_plan: {outputs, result: "success"}, mutation_shards: {result: "success"}};
        expect(evaluate(ci.jobs.mutation_shards.strategy!.matrix, "pull_request", {needs})).toEqual({include: [
            {file: "src/client.ts", shard: 0}, {file: "src/resource.ts", shard: 1},
        ]});
        const combined = ci.jobs.mutation.steps.find(step => step.name === "Enforce combined mutation score")!;
        const env = Object.fromEntries(Object.entries(combined.env!).map(([key, value]) =>
            [key, evaluate(value, "pull_request", {needs})]));
        expect(env).toEqual({
            MUTATION_FILES: steps.plan.outputs.files, PLAN_RESULT: "success", SHARDS_RESULT: "success",
        });
        const upload = ci.jobs.mutation_shards.steps.find(step => step.uses === "actions/upload-artifact@v4")!;
        const download = ci.jobs.mutation.steps.find(step => step.uses === "actions/download-artifact@v4")!;
        expect(upload.with?.["if-no-files-found"]).toBe("error");
        expect(evaluate(upload.with?.name as string, "pull_request", {matrix: {shard: 1}})).toBe("mutation-shard-1");
        expect(download.with).toEqual({pattern: "mutation-shard-*", path: "reports/shards"});
    });
});
