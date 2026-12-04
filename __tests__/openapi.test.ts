import {parameterNames, parseOpenApi, undeclaredInputs} from "./support/openapi";
import {RecordedRequest} from "./support/contractServer";

const schema = parseOpenApi(`
openapi: 3.1.0
paths:
  /{database}:
    parameters:
      - $ref: '#/components/parameters/database'
    post:
      parameters:
        - $ref: '#/components/parameters/hashType'
  /{database}/{resource}:
    get:
      parameters:
        - $ref: '#/components/parameters/cursor'
    put:
      parameters:
        - $ref: '#/components/parameters/commitMessage'
        - name: If-None-Match
          in: header
  /:
    post:
      requestBody:
        $ref: '#/components/requestBodies/query'
components:
  parameters:
    database:
      name: database
      in: path
    hashType:
      name: hashType
      in: query
    cursor:
      $ref: '#/components/parameters/startNodeKey'
    startNodeKey:
      name: startNodeKey
      in: query
    commitMessage:
      name: commitMessage
      in: query
    unused:
      name: lastTopLevelNodeKey
      in: query
  requestBodies:
    query:
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/QueryRequest'
  schemas:
    QueryRequest:
      properties:
        query: {type: string}
        commitMessage: {type: string}
`);

function request(method: string, url: string, headers = {}, body = ""): RecordedRequest {
    const parsed = new URL(url, "http://localhost");
    return {method, url, path: parsed.pathname, search: parsed.search.slice(1), query: parsed.searchParams, headers, body};
}

describe("operation-specific OpenAPI contract checks (TSC-115)", () => {
    test("resolves path and operation parameter references with their locations", () => {
        expect(parameterNames(schema, "POST", "/db", "path")).toEqual(["database"]);
        expect(undeclaredInputs(schema, request("GET", "/db/res?startNodeKey=4"))).toEqual([]);
        expect(undeclaredInputs(schema, request("POST", "/db?hashType=ROLLING"))).toEqual([]);
    });

    test("a parameter declared on PUT cannot authorize it on a bulk POST", () => {
        expect(undeclaredInputs(schema, request("POST", "/db?commitMessage=ignored"))).toEqual(["commitMessage"]);
    });

    test("unused components and other operations cannot authorize a cursor", () => {
        expect(undeclaredInputs(schema, request("GET", "/db/res?lastTopLevelNodeKey=4"))).toEqual(["lastTopLevelNodeKey"]);
        expect(undeclaredInputs(schema, request("PUT", "/db/res?startNodeKey=4"))).toEqual(["startNodeKey"]);
    });

    test("preconditions must be declared on their specific operation", () => {
        expect(undeclaredInputs(schema, request("PUT", "/db/res", {"if-none-match": "*"}))).toEqual([]);
        expect(undeclaredInputs(schema, request("POST", "/db", {"if-none-match": "*"}))).toEqual(["header:if-none-match"]);
    });

    test("global query body fields resolve through request-body and schema references", () => {
        expect(undeclaredInputs(schema, request("POST", "/", {}, JSON.stringify({query: "1", commitMessage: "m"})))).toEqual([]);
        expect(undeclaredInputs(schema, request("POST", "/", {}, JSON.stringify({unsupported: true})))).toEqual(["unsupported"]);
    });

    test("an undeclared method or path fails rather than checking no parameters", () => {
        expect(() => undeclaredInputs(schema, request("DELETE", "/db/res"))).toThrow(/operation/);
        expect(() => undeclaredInputs(schema, request("GET", "/db/res/missing"))).toThrow(/path/);
    });
});
