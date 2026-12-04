import {RecordedRequest} from "./contractServer";

interface Parameter {
    $ref?: string;
    name: string;
    in: string;
}
interface Operation {
    parameters?: Parameter[];
    requestBody?: {
        $ref?: string;
        content: Record<string, {schema: {$ref?: string, properties?: Record<string, unknown>}}>;
    };
}
type PathItem = {parameters?: Parameter[]} & Record<string, unknown>;
export interface OpenApi {
    openapi: string;
    paths: Record<string, PathItem>;
}

export function parseOpenApi(text: string): OpenApi {
    const yaml = require("js-yaml") as {safeLoad(input: string): unknown};
    return yaml.safeLoad(text) as OpenApi;
}

function resolve<T extends {$ref?: string}>(schema: OpenApi, value: T): T {
    const seen = new Set<string>();
    while (value.$ref !== undefined) {
        const ref = value.$ref;
        if (!ref.startsWith("#/") || seen.has(ref)) {
            throw new Error(`Unsupported OpenAPI reference: ${ref}`);
        }
        seen.add(ref);
        let resolved: unknown = schema;
        for (const key of ref.slice(2).split("/")) {
            resolved = (resolved as Record<string, unknown>)[key.replace(/~1/g, "/").replace(/~0/g, "~")];
        }
        if (resolved === undefined) {
            throw new Error(`Missing OpenAPI reference: ${ref}`);
        }
        value = resolved as T;
    }
    return value;
}

function route(schema: OpenApi, path: string): PathItem {
    const segments = path.split("/");
    const template = Object.keys(schema.paths).find(candidate => {
        const parts = candidate.split("/");
        return parts.length === segments.length && parts.every((part, i) =>
            part === segments[i] || (part.startsWith("{") && part.endsWith("}")));
    });
    const item = schema.paths[path] ?? (template === undefined ? undefined : schema.paths[template]);
    if (item === undefined) {
        throw new Error(`Undeclared OpenAPI path: ${path}`);
    }
    return item;
}

export function operation(schema: OpenApi, method: string, path: string): Operation {
    const found = route(schema, path)[method.toLowerCase()] as Operation | undefined;
    if (found === undefined) {
        throw new Error(`Undeclared OpenAPI operation: ${method} ${path}`);
    }
    return found;
}

export function parameterNames(schema: OpenApi, method: string, path: string, location = "query"): string[] {
    const item = route(schema, path);
    const parameters = [...(item.parameters ?? []), ...(operation(schema, method, path).parameters ?? [])];
    return parameters.map(p => resolve(schema, p)).filter(p => p.in === location).map(p => p.name);
}

export function jsonBodyProperties(schema: OpenApi, method: string, path: string): string[] {
    const body = operation(schema, method, path).requestBody;
    if (body === undefined) {
        return [];
    }
    const type = resolve(schema, body).content["application/json"]?.schema;
    return type === undefined ? [] : Object.keys(resolve(schema, type).properties ?? {});
}

export function undeclaredInputs(schema: OpenApi, request: RecordedRequest): string[] {
    const {method, path} = request;
    const queryNames = parameterNames(schema, method, path);
    const missing = [...request.query.keys()].filter(name => !queryNames.includes(name));
    const headers = parameterNames(schema, method, path, "header").map(name => name.toLowerCase());
    for (const name of ["if-match", "if-none-match"]) {
        if (request.headers[name] !== undefined && !headers.includes(name)) {
            missing.push(`header:${name}`);
        }
    }
    if (path === "/" && method === "POST") {
        const fields = jsonBodyProperties(schema, method, path);
        missing.push(...Object.keys(JSON.parse(request.body)).filter(name => !fields.includes(name)));
    }
    return missing;
}
