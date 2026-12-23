import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
const state = { sends: [], run: async () => ({}) };
globalThis.__awssbgEventsTest = state;
const mock = {
  "@aws-sdk/client-dynamodb": "export class DynamoDBClient {}",
  "@aws-sdk/lib-dynamodb": `
    export class DynamoDBDocumentClient { static from() { return { send(command) {
      const s = globalThis.__awssbgEventsTest; s.sends.push(command); return s.run(command);
    } }; } }
    ${["ScanCommand","GetCommand","PutCommand","UpdateCommand","DeleteCommand"].map((name) =>
      `export class ${name} { constructor(input) { this.input = input; } }`).join("\n")}
  `,
};
const hook = registerHooks({ resolve(s, c, next) {
  return mock[s] ? {url: "data:text/javascript," + encodeURIComponent(mock[s]), shortCircuit: true} : next(s,c);
}});
after(() => { hook.deregister(); delete globalThis.__awssbgEventsTest; });
const {handler: admin} = await import("../infrastructure/lambda/events/admin/index.mjs");
const {handler: list} = await import("../infrastructure/lambda/events/public/index.mjs");
const cover = "https://example.cloudfront.net/events/11111111-1111-4111-8111-111111111111.png";
const body = (r) => JSON.parse(r.body);
const event = (method, data, id, group = "Admins") => ({
  httpMethod: method,
  body: data === undefined ? undefined : JSON.stringify(data),
  headers: {origin:"https://awssbg-cdm.live"},
  pathParameters: id ? {eventId:id} : undefined,
  requestContext: {authorizer:{claims:{sub:"test", "cognito:groups":group}}},
});
const details = {title:"Demo", date:"2026-12-15", location:"Campus", status:"draft"};
test("event create, reload, publish and edit without losing an existing cover", async () => {
  let item;
  state.sends.length = 0;
  state.run = async ({input,constructor:{name}}) => {
    if (name === "PutCommand") item = structuredClone(input.Item);
    if (name === "UpdateCommand") {
      for (const [i, key] of Object.values(input.ExpressionAttributeNames).entries()) item[key]=input.ExpressionAttributeValues[`:v${i}`];
      return {Attributes:item};
    }
    if (name === "ScanCommand") { assert.equal(input.ConsistentRead,true); return {Items:[item]}; }
    if (name === "GetCommand") return {Item:item};
    return {};
  };
  const added = await admin(event("POST",{...details,coverImageUrl:cover}));
  assert.equal(added.statusCode,201);
  const {eventId} = body(added);
  assert.equal(body(await admin(event("GET")))[0].coverImageUrl,cover);
  assert.equal(body(await admin(event("GET",undefined,eventId))).status,"draft");
  assert.equal(body(await admin(event("PUT",{status:"published"},eventId))).item.coverImageUrl,cover);
  assert.equal(body(await admin(event("PUT",{coverImageUrl:""},eventId))).item.coverImageUrl,"");
});
test("unauthorized and invalid cover requests do not touch the database", async () => {
  state.sends.length = 0;
  assert.equal((await admin(event("POST",details,undefined,"Members"))).statusCode,403);
  for (const u of ["//other.example/x","/\\other.example/x","javascript:alert(1)","https://site/x?X-Amz-Signature=not-a-public-url"]) {
    assert.equal((await admin(event("POST",{...details,coverImageUrl:u}))).statusCode,400);
  }
  assert.equal(state.sends.length,0);
});
test("public Events returns only published records with covers across paginated scans", async () => {
  state.sends.length = 0;
  state.run=async ({input}) => {
    assert.equal(input.FilterExpression,"#status = :published");
    return input.ExclusiveStartKey
      ? {Items:[{eventId:"public",status:"published",coverImageUrl:cover}]}
      : {Items:[{eventId:"private",status:"draft",coverImageUrl:cover}],LastEvaluatedKey:{eventId:"private"}};
  };
  assert.deepEqual(body(await list(event("GET"))).events,[{eventId:"public",status:"published",coverImageUrl:cover}]);
  assert.equal(state.sends.length,2);
});
