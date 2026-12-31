import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const head = readFileSync("index.html", "utf8").split("</head>")[0];

test("search and link previews identify the same mainnet site", () => {
  const site = JSON.parse(head.match(/<script type="application\/ld\+json">([^<]+)<\/script>/u)[1]);
  const meta = Object.fromEntries([...head.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]+)"/gu)]
    .map(([, name, value]) => [name, value]));

  assert.equal(site["@type"], "WebSite");
  assert.equal(site.name, "Dusk Bridge");
  assert.equal(site.url, "https://bridge.dusk.network/");
  assert.equal(site["@id"], site.url + "#website");
  assert.equal(site.publisher["@id"], "https://dusk.network/#organization");
  assert.equal(meta["og:site_name"], site.name);
  assert.equal(meta["og:url"], site.url);
  assert.equal(meta["twitter:card"], "summary_large_image");
  assert.equal(meta["twitter:site"], "@DuskFoundation");
  for (const [field, expected] of [["title", site.name], ["description", meta.description], ["image", site.url + "social.png"]]) {
    assert.ok(expected);
    assert.equal(meta["og:" + field], expected);
    assert.equal(meta["twitter:" + field], expected);
  }
});

test("the public icons exist and crawlers can read each network's indexing headers", () => {
  const icons = [...head.matchAll(/<link\s+rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/gu)].map(([, href]) => href);

  assert.deepEqual(icons.sort(), ["/apple-touch-icon.png", "/favicon.ico", "/favicon.png", "/favicon.svg"]);
  for (const icon of icons) assert.ok(readFileSync("public" + icon).length);
  assert.equal(readFileSync("public/robots.txt", "utf8").trim(), "User-agent: *\nAllow: /");
});
