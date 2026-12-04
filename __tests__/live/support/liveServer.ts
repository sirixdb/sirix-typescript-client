/**
 * Support for the live suite: the tests in `__tests__/live/` talk to a real
 * SirixDB server instead of the in-process contract server.
 *
 * Set `SIRIX_URI` to a running server — in CI that is the `sirixdb/sirix`
 * service container started with `SIRIX_AUTH_MODE=none`. When the variable is
 * unset the suite is skipped, so a developer without a server still gets a
 * green `npm test`.
 *
 *   docker run --rm -e SIRIX_AUTH_MODE=none -p 9443:9443 sirixdb/sirix:latest
 *   SIRIX_URI=http://127.0.0.1:9443 npm run test:live
 */
import {Sirix, sirixInit} from "../../../src/sirix";

export const SIRIX_URI = process.env.SIRIX_URI;
export const SIRIX_USER = process.env.SIRIX_USER ?? "admin";
export const SIRIX_PASSWORD = process.env.SIRIX_PASSWORD ?? "admin";

/**
 * `describe` for the live suite: skipped, with its reason visible in the
 * report, when no server is configured.
 */
export const describeLive = SIRIX_URI ? describe : describe.skip;

export async function connect(): Promise<Sirix> {
    if (SIRIX_URI === undefined) {
        throw new Error("SIRIX_URI is not set");
    }
    return sirixInit(SIRIX_URI, {username: SIRIX_USER, password: SIRIX_PASSWORD});
}

/** A database name unique to one test run, so files cannot collide. */
export function uniqueDbName(prefix: string): string {
    return `${prefix}_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
}

/** Issue a raw request, for asserting server behaviour the client avoids. */
export async function raw(
    path: string, init: RequestInit = {}
): Promise<{ status: number, body: string, headers: Headers }> {
    const res = await fetch(`${SIRIX_URI}${path}`, init);
    return {status: res.status, body: await res.text(), headers: res.headers};
}
