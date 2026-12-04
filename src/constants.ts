import {ContentType, DBType} from "./info";

export function contentType(dbType: DBType) {
    if (dbType === DBType.JSON) {
        return ContentType.JSON;
    }
    return ContentType.XML;
}

/**
 * How a failed request is classified. The members mirror the statuses the
 * REST contract documents, so a caller can branch on the cause instead of on
 * a status number.
 */
export enum ServerErrorType {
    /** 400 — malformed parameter, unparsable body, or an invalid query. */
    BadRequest,
    /** 401 — missing or invalid bearer token. */
    Unauthorized,
    /** 403 — authenticated, but missing the required role. */
    Forbidden,
    /** 404 — unknown database, resource or node. */
    NotFound,
    /** 409 — a revert's `expectedHead` did not match the observed head. */
    Conflict,
    /** 410 — a revert target was pruned by retention. */
    Gone,
    /**
     * 412 — a conditional-write precondition failed: a stale token, or
     * `If-None-Match: *` on an existing resource, or `If-Match: *` on an
     * absent one. Re-read the resource and retry; do not treat it as a
     * malformed request.
     */
    PreconditionFailed,
    /** 428 — the resource requires every mutating request to be conditional. */
    PreconditionRequired,
    /** 500 — an unexpected server-side failure. */
    InternalServerError,
    Other,
}

function classify(status: number): ServerErrorType {
    switch (status) {
        case 400:
            return ServerErrorType.BadRequest;
        case 401:
            return ServerErrorType.Unauthorized;
        case 403:
            return ServerErrorType.Forbidden;
        case 404:
            return ServerErrorType.NotFound;
        case 409:
            return ServerErrorType.Conflict;
        case 410:
            return ServerErrorType.Gone;
        case 412:
            return ServerErrorType.PreconditionFailed;
        case 428:
            return ServerErrorType.PreconditionRequired;
        case 500:
            return ServerErrorType.InternalServerError;
        default:
            return ServerErrorType.Other;
    }
}

/**
 * A request the server refused.
 *
 * `message` is the server's own `message` when the body is the documented
 * `{"statusCode", "message"}` error envelope, and the raw body otherwise.
 */
export class ServerError extends Error {
    public readonly status: number;
    public readonly errorType: ServerErrorType;
    /** The unparsed response body, for the cases the envelope does not cover. */
    public readonly body: string;

    constructor(status: number, body: string) {
        super(ServerError.extractMessage(body));
        this.name = "ServerError";
        this.status = status;
        this.body = body;
        this.errorType = classify(status);
        // Restore the prototype chain for downlevel compilation targets, so
        // `instanceof ServerError` holds for callers on older runtimes.
        Object.setPrototypeOf(this, ServerError.prototype);
    }

    private static extractMessage(body: string): string {
        if (!body) {
            return "(no response body)";
        }
        try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed === "object" && typeof parsed.message === "string") {
                return parsed.message;
            }
        } catch {
            // Not the documented envelope; fall through to the raw body.
        }
        return body;
    }
}

/**
 * A request the client refused to send, because the contract says the server
 * would reject it or because the arguments cannot be resolved.
 */
export class SirixClientError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SirixClientError";
        Object.setPrototypeOf(this, SirixClientError.prototype);
    }
}

/**
 * Insertion modes of a **JSON** update.
 *
 * JSON has no `replace` mode: the server answers `insert=replace` on a JSON
 * resource with `400 "No enum constant … JsonInsertionMode.REPLACE"`. Use a
 * JSONiq `replace json value of …` query instead.
 */
export enum Insert {
    CHILD = "asFirstChild",
    LEFT = "asLeftSibling",
    RIGHT = "asRightSibling",
}

/** Insertion modes of an **XML** update, which additionally allows `replace`. */
export enum XmlInsert {
    CHILD = "asFirstChild",
    LEFT = "asLeftSibling",
    RIGHT = "asRightSibling",
    REPLACE = "replace",
}
