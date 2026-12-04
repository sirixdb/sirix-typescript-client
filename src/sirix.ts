import Client from "./client";
import Database from './database'

import {
    DatabaseInfo,
    DBType,
    LoginInfo,
    QueryParams,
    QueryResult,
    QueryResultWithPlan
} from './info'

export function sirixInit(sirixUri: string, loginInfo: LoginInfo): Promise<Sirix> {
    const sirix = new Sirix();
    return sirix.init(loginInfo, sirixUri)
        .then(() => sirix);
}

export class Sirix {
    /**
     * The entry point for talking to a SirixDB server.
     *
     * @remarks
     * When instantiating this class directly, `init` must be called;
     * `sirixInit` does that for you.
     */
    constructor() {
        this._client = new Client();
    }

    public init(loginInfo: LoginInfo, sirixUri: string): Promise<void> {
        return this._client.init(loginInfo, sirixUri);
    }

    /**
     * Stop the token-refresh timer. Call it before the process exits; a
     * client that never refreshes (a server with `auth.mode=none` issues a
     * token with no lifetime) has no timer to stop, and this is then a no-op.
     */
    public shutdown() {
        this._client.shutdown();
    }

    /** `POST /logout` — revoke this session's tokens. */
    public logout(): Promise<void> {
        return this._client.logout();
    }

    private readonly _client: Client;

    public database(dbName: string, dbType: DBType): Database {
        return new Database(dbName, dbType, this._client);
    }

    /**
     * `GET /` — the databases the caller may see.
     *
     * With `resources` (the default) each entry also lists its resource
     * names; without it the `resources` field is absent, not empty.
     */
    public getInfo(resources: boolean = true): Promise<DatabaseInfo[]> {
        return this._client.globalInfo(resources)
            .then(res => res.json())
            .then(data => data.databases as DatabaseInfo[]);
    }

    /**
     * `POST /` — run a JSONiq / XQuery expression over the whole store.
     *
     * Returns the parsed `{"rest": […]}` envelope, or the
     * `{"results", "plan"}` wrapper when `plan` is set. An empty result
     * sequence — including an updating query that produced none — is
     * `{"rest": []}`.
     */
    public query(query: QueryParams): Promise<QueryResult | QueryResultWithPlan> {
        return this._client.postQuery(query)
            .then(res => res.json() as Promise<QueryResult | QueryResultWithPlan>);
    }

    /** `POST /` — run a query and return the response body verbatim. */
    public queryRaw(query: QueryParams): Promise<string> {
        return this._client.postQuery(query).then(res => res.text());
    }

    /** `GET /health` — unauthenticated liveness probe. */
    public health(): Promise<{ status: string }> {
        return this._client.health().then(res => res.json() as Promise<{ status: string }>);
    }

    /** `GET /metrics` — Prometheus text exposition format. */
    public metrics(): Promise<string> {
        return this._client.metrics().then(res => res.text());
    }

    /** `GET /openapi.yaml` — the schema this server implements. */
    public openapi(): Promise<string> {
        return this._client.openapi().then(res => res.text());
    }

    /**
     * `DELETE /` — remove **every** database on the server.
     *
     * Rejects with a `ServerError` when the server refuses, rather than
     * reporting `false`: a swallowed failure is indistinguishable from an
     * empty server.
     */
    public deleteAll(): Promise<void> {
        return this._client.deleteAll().then(() => undefined);
    }
}
