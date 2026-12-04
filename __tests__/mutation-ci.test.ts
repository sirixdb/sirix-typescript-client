import {cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {execFileSync, spawnSync} from "node:child_process";
import {join} from "node:path";

interface Step {id?: string, name?: string, run?: string}
const yaml = require("js-yaml") as {safeLoad(input: string): {jobs: Record<string, {steps: Step[]}>}};
const ci = yaml.safeLoad(readFileSync(".github/workflows/ci.yml", "utf8"));
const root = process.cwd();
let directory: string;

beforeEach(() => {
    directory = mkdtempSync(join(root, ".mutation-ci-"));
    cpSync(join(root, "scripts"), join(directory, "scripts"), {recursive: true});
    copyFileSync(join(root, "stryker.config.json"), join(directory, "stryker.config.json"));
});
afterEach(() => rmSync(directory, {recursive: true, force: true}));

function run(step: Step, env: Record<string, string>) {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run!], {
        cwd: directory, env: {...process.env, ...env}, encoding: "utf8", timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    return result;
}

function git(...args: string[]): string {
    return execFileSync("git", [
        "-c", "user.name=Mutation fixture", "-c", "user.email=mutation@example.invalid",
        "-c", "commit.gpgsign=false", ...args,
    ], {cwd: directory, encoding: "utf8"}).trim();
}

function write(path: string, value: string) {
    const target = join(directory, path);
    mkdirSync(join(target, ".."), {recursive: true});
    writeFileSync(target, value);
}

function plan(base: string, head: string) {
    const output = join(directory, "github-output");
    const result = run(ci.jobs.mutation_plan.steps.find(step => step.id === "plan")!, {
        BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output,
    });
    expect(result.status).toBe(0);
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => {
        const index = line.indexOf("=");
        return [line.slice(0, index), JSON.parse(line.slice(index + 1))];
    }));
}

// Oracle: git's base/head change contract. All current .ts source paths belong
// to exactly one shard; declarations, deleted paths, tests and docs do not.
test("the workflow plans every added, modified and renamed source file exactly once", () => {
    git("init", "--quiet");
    write("src/client.ts", "export const value = 1;\n");
    write("src/deleted.ts", "export const deleted = 1;\n");
    write("src/old.ts", "export const renamed = 1;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD");
    write("src/client.ts", "export const value = 2;\n");
    write("src/new file.ts", "export const added = 1;\n");
    write("src/info.d.ts", "export declare const ignored: number;\n");
    write("README.md", "documentation\n");
    write("__tests__/example.ts", "export {};\n");
    git("mv", "src/old.ts", "src/renamed.ts");
    git("rm", "--quiet", "src/deleted.ts");
    git("add", ".");
    git("commit", "--quiet", "-m", "head");
    const head = git("rev-parse", "HEAD");
    const output = plan(base, head);
    expect(output.files).toEqual(["src/client.ts", "src/new file.ts", "src/renamed.ts"]);
    expect(output.matrix).toEqual({include: [
        {file: "src/client.ts", shard: 0}, {file: "src/new file.ts", shard: 1},
        {file: "src/renamed.ts", shard: 2},
    ]});
    rmSync(join(directory, "github-output"));
    expect(plan(head, head)).toEqual({files: [], matrix: {include: []}});
});

test("the workflow gives a shard its entire source file and defers only the score verdict", () => {
    const result = run(ci.jobs.mutation_shards.steps.find(step => step.name === "Configure this source file")!, {
        MUTATE_FILE: "src/resource.ts",
    });
    expect(result.status).toBe(0);
    const config = JSON.parse(readFileSync(join(directory, "stryker.shard.config.json"), "utf8"));
    const original = JSON.parse(readFileSync(join(root, "stryker.config.json"), "utf8"));
    expect(config).toEqual({
        ...original, mutate: ["src/resource.ts"], concurrency: 4,
        thresholds: {...original.thresholds, break: null},
    });
    expect(config.reporters).toContain("json");
    expect(config.jsonReporter.fileName).toBe("reports/mutation/mutation.json");
    expect(original.thresholds).toEqual({high: 95, low: 90, break: 88});
});

function report(shard: number, file: string, statuses: string[]) {
    write(`reports/shards/mutation-shard-${shard}/mutation.json`, JSON.stringify({
        schemaVersion: "1.0", thresholds: {high: 95, low: 90},
        files: {[file]: {language: "typescript", source: "export const value = 1;", mutants: statuses.map((status, id) => ({
            id: String(id), status, mutatorName: "ArithmeticOperator", replacement: "2",
            location: {start: {line: 1, column: 22}, end: {line: 1, column: 23}},
            coveredBy: ["0"], killedBy: status === "Killed" ? ["0"] : [],
        }))}},
        testFiles: {"__tests__/example.test.ts": {tests: [{id: "0", name: "observable result"}]}},
    }));
}

function aggregate(files = ["src/client.ts", "src/resource.ts"], env = {}) {
    return run(ci.jobs.mutation.steps.find(step => step.name === "Enforce combined mutation score")!, {
        MUTATION_FILES: JSON.stringify(files), PLAN_RESULT: "success", SHARDS_RESULT: "success", ...env,
    });
}

// Oracle: Stryker's published metrics contract, detected / valid * 100, and
// the existing 88% gate. A mean of shard scores would fail the first fixture
// (50%) and incorrectly pass the second (93.5%). NoCoverage must count too.
test.each([
    {killed: 88, survived: 0, small: Array(12).fill("NoCoverage"), status: 0, total: 100, score: 88},
    {killed: 87, survived: 13, small: ["Killed"], status: 1, total: 101, score: 8800 / 101},
])("combined verdict uses mutant counts ($total mutants, exit $status)", ({killed, survived, small, status, total, score}) => {
    report(0, "src/client.ts", Array(killed).fill("Killed").concat(Array(survived).fill("Survived")));
    report(1, "src/resource.ts", small);
    const result = aggregate();
    expect(result.status).toBe(status);
    const summary = JSON.parse(readFileSync(join(directory, "reports/mutation/summary.json"), "utf8"));
    expect(summary.totalMutants).toBe(total);
    expect(summary.totalDetected).toBe(88);
    expect(summary.mutationScore).toBeCloseTo(score);
    const combined = JSON.parse(readFileSync(join(directory, "reports/mutation/mutation.json"), "utf8"));
    expect(combined.thresholds).toEqual({high: 95, low: 90, break: 88});
    const sources = Object.values(combined.files) as {mutants: {id: string, killedBy: string[], coveredBy: string[]}[]}[];
    expect(sources).toHaveLength(2);
    expect(sources.map(source => source.mutants.length)).toEqual([killed + survived, small.length]);
    expect(sources[0].mutants[0].killedBy).toEqual(["0_0"]);
    expect(sources[1].mutants[0].coveredBy).toEqual(["1_0"]);
    const tests = Object.values(combined.testFiles) as {tests: {id: string}[]}[];
    expect(tests.flatMap(file => file.tests.map(test => test.id))).toEqual(["0_0", "1_0"]);
});

test.each(["failure", "cancelled", "skipped"])("a %s shard cannot become a green verdict even with reports", result => {
    report(0, "src/client.ts", ["Killed"]);
    expect(aggregate(["src/client.ts"], {SHARDS_RESULT: result}).status).toBe(1);
});

test("missing reports and unsuccessful planning fail closed", () => {
    expect(aggregate(["src/client.ts"]).status).toBe(1);
    expect(aggregate([], {PLAN_RESULT: "failure", SHARDS_RESULT: "skipped"}).status).toBe(1);
});

test.each(["Pending", "Unknown"])("unfinished or unknown mutant state %s fails", status => {
    report(0, "src/client.ts", ["Killed", status]);
    expect(aggregate(["src/client.ts"]).status).toBe(1);
});

test("a report for a different source file cannot replace the expected shard", () => {
    report(0, "src/params.ts", ["Killed"]);
    expect(aggregate(["src/client.ts"]).status).toBe(1);
});

test("sources with no mutants and PRs without changed source files can complete", () => {
    write("reports/shards/mutation-shard-0/mutation.json", JSON.stringify({schemaVersion: "1.0", files: {}}));
    expect(aggregate(["src/info.ts"]).status).toBe(0);
    expect(aggregate([], {SHARDS_RESULT: "skipped"}).status).toBe(0);
});
