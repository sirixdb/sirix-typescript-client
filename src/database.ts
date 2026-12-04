import {ContentType, BulkCreateResourceParams, DBType, ResourceList, ResourceUpload} from './info'

import Resource from './resource';
import JsonStore from './jsonStore';
import Client from "./client";

export default class Database {
    constructor(public readonly name: string,
                public readonly dbType: DBType,
                private readonly _client: Client) {
        if (dbType === DBType.JSON) {
            this.contentType = ContentType.JSON;
        } else {
            this.contentType = ContentType.XML;
        }
    }

    private readonly contentType: ContentType;

    /**
     * `PUT /{database}` — create the database.
     *
     * The request `Content-Type` fixes the database type; a body is ignored.
     * Creating a database that already exists is a no-op that still answers
     * 201.
     */
    public create(): Promise<Response> {
        return this._client.createDatabase(this.name, this.contentType);
    }

    public resource(name: string): Resource {
        return new Resource(this.name, name, this.dbType, this.contentType,
            this._client);
    }

    /**
     * A {@link JsonStore} for high-level document operations. JSON only.
     */
    public jsonStore(name: string): JsonStore {
        if (this.dbType !== DBType.JSON) {
            throw new Error("JsonStore is only available for JSON databases");
        }
        return new JsonStore(this.name, name, this._client);
    }

    /**
     * `POST /{database}` — create several resources from one multipart upload.
     *
     * Each upload becomes a resource named after its file, the database is
     * created when missing, and all uploads must match this database's type.
     * Files are imported in order and the request fails on the first one that
     * cannot be imported; resources imported before the failure remain.
     */
    public createResources(uploads: ResourceUpload[],
                           resourceParams?: BulkCreateResourceParams): Promise<Response> {
        return this._client.createResources(this.name, this.contentType, uploads, resourceParams);
    }

    /**
     * `GET /{database}` — the names of this database's resources.
     *
     * This route answers `{"resources": […]}`; the `{name, type, resources?}`
     * shape belongs to the global listing, `Sirix.getInfo()`.
     */
    public getInfo(): Promise<ResourceList> {
        return this._client.getDatabaseInfo(this.name);
    }

    public delete(): Promise<Response> {
        return this._client.deleteDatabase(this.name);
    }
}
