/**
 * A minimal `XMLHttpRequest` over `node:http`, so the browser upload path can
 * be driven against a real SirixDB server.
 *
 * `Resource.createBrowser` exists only because `fetch` cannot report upload
 * progress; the transport it needs is a browser API. Without this adapter the
 * path could only be checked against a double, which proves the client sends
 * what the test expects but not that the server accepts it — the exact gap the
 * audit called out in this repository's old suite. This is a test fixture, not
 * a polyfill: it implements only what the client uses.
 */
import * as http from "node:http";
import * as https from "node:https";

type Handler = (() => void) | null;

export class NodeXhr {
    public status = 0;
    public responseText = "";
    public onload: Handler = null;
    public onerror: Handler = null;
    public readonly upload = {
        onprogress: null as ((e: {
            loaded: number, total: number, lengthComputable: boolean
        }) => void) | null,
    };

    private method = "GET";
    private url = "";
    private readonly headers: Record<string, string> = {};

    open(method: string, url: string, _async: boolean): void {
        this.method = method;
        this.url = url;
    }

    setRequestHeader(key: string, value: string): void {
        const name = key.toLowerCase();
        this.headers[name] = this.headers[name] === undefined ? value : `${this.headers[name]}, ${value}`;
    }

    send(body: string): void {
        const target = new URL(this.url);
        const transport = target.protocol === "https:" ? https : http;
        const payload = Buffer.from(body, "utf8");
        const req = transport.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: this.method,
            headers: {...this.headers, "content-length": payload.byteLength},
        }, res => {
            const chunks: Buffer[] = [];
            res.on("data", chunk => chunks.push(chunk as Buffer));
            res.on("end", () => {
                this.status = res.statusCode ?? 0;
                this.responseText = Buffer.concat(chunks).toString("utf8");
                this.onload?.();
            });
        });
        req.on("error", () => this.onerror?.());
        // One progress event for the whole body: enough to prove the client
        // reports what the transport tells it.
        req.write(payload, () => this.upload.onprogress?.({
            loaded: payload.byteLength,
            total: payload.byteLength,
            lengthComputable: true,
        }));
        req.end();
    }
}

/** The factory `createBrowser` takes. */
export const nodeXhr = () => new NodeXhr() as unknown as XMLHttpRequest;
