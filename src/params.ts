import {Params} from "./info";

/**
 * The query parameter the server retired in favour of `startNodeKey`.
 *
 * A JSON serialization request carrying it is answered
 * `400 "Query parameter 'lastTopLevelNodeKey' is no longer supported; use
 * 'startNodeKey' instead."` whatever its value — so the client never emits it,
 * and refuses to forward it if a caller smuggles it in.
 */
export const RETIRED_PAGINATION_PARAM = "lastTopLevelNodeKey";

/**
 * Collect the parameters that were actually supplied.
 *
 * A value counts as supplied unless it is `undefined` or `null`. `0` and
 * `false` are values: the contract gives both a meaning distinct from
 * absence — `nodeId=0` addresses the JSON document root, and
 * `startNodeKey=0` means the initial page of the document root but an empty
 * page for any other subtree root — so they must reach the wire.
 */
export function definedParams<T extends object>(source: T): Params {
    const params: Params = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined || value === null) {
            continue;
        }
        params[key] = value as string | number | boolean;
    }
    return params;
}

/**
 * Append `params` to `url`'s query string.
 *
 * Numbers and booleans are stringified here rather than by the caller, so
 * that no code path can turn an absent value into the text `"undefined"`.
 */
export function appendParams(url: URL, params: Params): URL {
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) {
            continue;
        }
        url.searchParams.append(key, String(value));
    }
    return url;
}

/**
 * Build a header map from entries whose value may be absent.
 *
 * An absent value omits the header instead of stringifying to `"undefined"`.
 * An empty string is also treated as absent: the server answers an empty
 * `If-Match` with `400 "If-Match/ETag header must be the node hash (a long):
 * ''"`, and a hashless resource is exactly the case that produces one.
 */
export function definedHeaders(
    source: Record<string, string | undefined | null>
): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined || value === null || value === "") {
            continue;
        }
        headers[key] = value;
    }
    return headers;
}
