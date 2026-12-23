const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
test("pubmat ratio accepts exact landscape 16:9 and rejects invalid dimensions", async () => {
  const moduleSource = (file) => fs.readFileSync(path.join(__dirname, "../public/admin/dashboard", file), "utf8");
  const moduleUrl = (source) => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  const { isLandscape16x9 } = await import(moduleUrl(
    moduleSource("event-pubmat.js").replace("./media-upload.js", moduleUrl(moduleSource("media-upload.js"))),
  ));
  for (const [w, h] of [
    [1920, 1080],
    [1280, 720],
    [3840, 2160],
  ])
    assert.equal(isLandscape16x9(w, h), true);
  for (const [w, h] of [
    [1080, 1920],
    [1080, 1080],
    [1920, 1079],
    [0, 0],
    [-16, -9],
    [Infinity, 9],
  ])
    assert.equal(isLandscape16x9(w, h), false);
});
