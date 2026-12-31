import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(root, "dist");
const manifest = JSON.parse(
  await readFile(path.join(root, ".migration", "jekyll-routes.json"), "utf8"),
);

async function readOutput(relativePath) {
  return readFile(path.join(outputDirectory, relativePath), "utf8");
}

async function collectHtml(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectHtml(fullPath)));
    else if (entry.name.endsWith(".html")) files.push(fullPath);
  }
  return files;
}

test("build contains every canonical route from the legacy URL baseline", async () => {
  for (const route of manifest.canonicalFiles) {
    await access(path.join(outputDirectory, route.replace(/^\/+/, "")));
  }
});

test("Cloudflare redirects preserve the legacy URL targets", async () => {
  const lines = (await readOutput("_redirects")).trim().split(/\r?\n/);
  const redirects = new Map(
    lines.map((line) => {
      const [source, target] = line.trim().split(/\s+/);
      return [source, target];
    }),
  );

  for (const { source, target } of manifest.redirects) {
    const expectedTarget = target.startsWith("http")
      ? new URL(target).pathname
      : target;
    assert.equal(redirects.get(source), expectedTarget, `redirect ${source}`);
  }
});

test("required static resources and RSS feed are generated", async () => {
  for (const file of [
    "feed.xml",
    "_headers",
    "css/main.css",
    "search/index.html",
    "pagefind/pagefind.js",
    "pagefind/pagefind-component-ui.js",
    "pagefind/pagefind-component-ui.css",
  ]) {
    await access(path.join(outputDirectory, file));
  }

  const feed = await readOutput("feed.xml");
  assert.match(feed, /<rss\b/);
  assert.equal([...feed.matchAll(/<item>/g)].length, 10);

  const headers = await readOutput("_headers");
  assert.match(headers, /img-src 'self' data:/);
  assert.match(headers, /script-src[^;]*'wasm-unsafe-eval'/);
  assert.match(headers, /connect-src[^;]*https:\/\/static\.cloudflareinsights\.com/);
  assert.match(
    headers,
    /\/pagefind\/\*[\s\S]*?Cache-Control: public, max-age=0, must-revalidate/,
  );

  const searchPage = await readOutput("search/index.html");
  assert.match(searchPage, /<pagefind-input\b/);
  assert.match(searchPage, /href="\/pagefind\/pagefind-component-ui\.css"/);
});

test("every page has one canonical URL matching its path and the sitemap", async () => {
  const canonicalUrls = [];
  for (const filename of await collectHtml(outputDirectory)) {
    const relativePath = path
      .relative(outputDirectory, filename)
      .split(path.sep)
      .join("/");
    if (relativePath === "404.html") continue;

    const html = await readFile(filename, "utf8");
    const canonicals = [
      ...html.matchAll(/<link rel="canonical" href="([^"]*)"/g),
    ].map((match) => match[1]);
    const expected = `https://www.marksayson.com/${relativePath.replace(/index\.html$/, "")}`;
    assert.deepEqual(canonicals, [expected], relativePath);
    canonicalUrls.push(expected);
  }

  const sitemap = await readOutput("sitemap-0.xml");
  const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(sitemapUrls.sort(), canonicalUrls.sort());
});

test("every page runs exactly one Google tag", async () => {
  for (const filename of await collectHtml(outputDirectory)) {
    const html = await readFile(filename, "utf8");
    assert.equal(html.split("googletagmanager.com/gtag/js").length - 1, 1, filename);

    const inlineScript = html.match(
      /gtag\/js\?id=G-0X2FJYXEPK"><\/script>\s*<script>([\s\S]*?)<\/script>/,
    );
    assert.ok(inlineScript, filename);

    // Run the script, since a malformed one can contain the right text but do nothing.
    const window = {};
    new Function("window", `with (window) {${inlineScript[1]}}`)(window);
    const commands = (window.dataLayer ?? []).map((args) => [...args]);
    assert.equal(commands[0]?.[0], "js", filename);
    assert.deepEqual(commands[1], ["config", "G-0X2FJYXEPK"], filename);
  }
});

test("robots.txt references the generated sitemap index", async () => {
  assert.match(
    await readOutput("robots.txt"),
    /^Sitemap: https:\/\/www\.marksayson\.com\/sitemap-index\.xml$/m,
  );
  assert.match(
    await readOutput("sitemap-index.xml"),
    /<loc>https:\/\/www\.marksayson\.com\/sitemap-0\.xml<\/loc>/,
  );
});

test("404 page is not indexable and has no canonical URL", async () => {
  const html = await readOutput("404.html");
  assert.match(html, /<meta name="robots" content="noindex"/);
  assert.doesNotMatch(html, /rel="canonical"/);
});

test("deletion guide and its posts link to each other", async () => {
  const guide = await readOutput("blog/data-deletion/index.html");
  const postsDirectory = path.join(root, "_posts");
  const slugs = new Set();
  for (const name of await readdir(postsDirectory)) {
    const source = await readFile(path.join(postsDirectory, name), "utf8");
    if (/^categories:.*\bprivacy-engineering\b/m.test(source)) {
      slugs.add(name.replace(/^\d{4}-\d{2}-\d{2}-|\.(?:md|markdown)$/g, ""));
    }
  }
  assert.ok(slugs.size >= 9, "expected the full deletion series");

  for (const slug of slugs) {
    assert.ok(guide.includes(`href="/blog/${slug}/"`), `guide is missing ${slug}`);
    const post = await readOutput(`blog/${slug}/index.html`);
    assert.ok(post.includes('href="/blog/data-deletion/"'), `${slug} is missing guide link`);
  }
});

test("deletion guide terms link to sections that exist", async () => {
  const guide = await readOutput("blog/data-deletion/index.html");
  const terms = guide.match(/<dl class="guide-terms"[\s\S]*?<\/dl>/)?.[0] ?? "";
  const links = [...terms.matchAll(/href="\/blog\/([^/"]+)\/(?:#([^"]+))?"/g)];
  assert.ok(links.length > 0, "guide has no term links");

  for (const [, slug, anchor] of links) {
    const post = await readOutput(`blog/${slug}/index.html`);
    if (anchor) assert.ok(post.includes(`id="${anchor}"`), `${slug} is missing #${anchor}`);
  }
});

test("rendered pages contain no unconverted Jekyll syntax", async () => {
  const htmlFiles = await collectHtml(outputDirectory);
  let renderedTableCount = 0;

  for (const filename of htmlFiles) {
    const html = await readFile(filename, "utf8");
    const relativePath = path.relative(outputDirectory, filename);
    assert.doesNotMatch(
      html,
      /{%\s*(?:highlight|endhighlight|post_url|include)\b|\{\{\s*page\.title\s*\}\}/,
      relativePath,
    );
    assert.doesNotMatch(html, /\{:\s*[^}]+\}/, relativePath);
    renderedTableCount += [
      ...html.matchAll(/<table\b[^>]*\bclass="[^"]*table-(?:small|with-minimal)-[^"]*"/g),
    ].length;
  }

  assert.ok(renderedTableCount > 0, "expected Jekyll-formatted tables in output");
  const deletionSemanticsPage = await readOutput(
    "blog/why-deletion-means-different-things/index.html",
  );
  assert.match(
    deletionSemanticsPage,
    /<table class="table-small-bordered top-bottom-padded">/,
  );
});

test("post category links match sections on the categories page", async () => {
  const categoriesPage = await readOutput("blog/categories/index.html");
  const ids = new Set(
    [...categoriesPage.matchAll(/<h2 id="([^"]+)"/g)].map((match) => match[1]),
  );
  const linked = new Set();
  for (const filename of await collectHtml(path.join(outputDirectory, "blog"))) {
    const html = await readFile(filename, "utf8");
    for (const match of html.matchAll(/href="\/blog\/categories\/#([^"]+)"/g)) {
      linked.add(match[1]);
    }
  }
  assert.ok(ids.size > 0);
  assert.deepEqual([...linked].sort(), [...ids].sort());
});

test("included HTML is not rendered as a code block", async () => {
  const page = await readOutput("blog/information-security-principles/index.html");
  assert.match(page, /<h3\b[^>]*>Goals of information security<\/h3>/);
  assert.doesNotMatch(page, /&lt;div\b/);
});

test("blog excerpt images resolve to usable sources", async () => {
  const page = await readOutput("blog/page8/index.html");
  for (const imageName of [
    "20160606_terrykimura_stuffedanimals_facialrecognition.jpg",
    "20160606_vislab_followingaperson.jpg",
  ]) {
    assert.ok(page.includes(`src="/images/${imageName}"`), imageName);
  }
  assert.doesNotMatch(page, /__ASTRO_IMAGE_=/);
});

test("selected images use optimized output and the expected loading strategy", async () => {
  const eagerImages = [
    ["blog/gaps-in-data-deletion-verification-auditability/index.html", "Diagram illustrating what deletion succeeded actually measures", "20260612_WhatDeletionSuccessActuallyMeasures", "svg"],
    ["blog/why-data-deletion-is-still-unsolved/index.html", "Diagram illustrating data flow behind a deletion request", "20260530_TypicalDataFlowBehindDeletionRequestExcalidraw", "svg"],
    ["blog/aws-organization-members-cost-explorer-access/index.html", "Cost Explorer Screenshot", "20250510_CostExplorer", "webp"],
    ["about/index.html", "Mark Sayson", "profile_picture", "webp"],
    ["blog/setting-vim-colour-schemes/index.html", "alt text", "20161129_vimDefaultColourScheme", "webp"],
    ["blog/scalability-of-data-processing/index.html", "alt text", "20170404_singleSocket", "webp"],
    ["blog/concurrency-from-app-to-massively-distributed-service/index.html", "alt text", "20231130_DistributedComputeToHandleMillionTps-MultiThreadedApp", "webp"],
    ["blog/reviving-a-dead-laptop-with-linux/index.html", "alt-text", "20160515_lxlewebsite", "webp"],
    ["blog/security-engineering-by-ross-anderson/index.html", "Security Engineering - A Guide to Building Dependable Distributed Systems", "20160624_securityengineering_anderson_cover", "webp"],
    ["blog/advances-in-computer-vision-and-chasing-long-tail/index.html", "Facial recognition and stuffed animals", "20160606_terrykimura_stuffedanimals_facialrecognition", "webp"],
    ["blog/advances-in-computer-vision-and-chasing-long-tail/index.html", "Following a person - Vislab", "20160606_vislab_followingaperson", "webp"],
    ["blog/starting-out-on-debian/index.html", "alt text", "20160307_debian_family_tree", "webp"],
    ["blog/debian-setting-environment-variables/index.html", "alt-text", "20160324_go_version", "webp"],
    ["blog/lxde-customizing-the-log-in-background/index.html", "alt-text", "20160307_orion_nebula_nasa_images600", "webp"],
  ];

  for (const [file, alt, filename, extension] of eagerImages) {
    const html = await readOutput(file);
    const image = html.match(
      new RegExp(`<img\\b[^>]*\\balt="${alt}"[^>]*>`),
    )?.[0];
    assert.ok(image, `${file}: missing image ${alt}`);
    assert.match(image, new RegExp(`src="/_astro/${filename}\\.[^"]+\\.${extension}"`));
    assert.match(image, /\bloading="eager"/);
    assert.match(image, /\bfetchpriority="high"/);
  }

  const costExplorerPage = await readOutput(
    "blog/aws-organization-members-cost-explorer-access/index.html",
  );
  assert.doesNotMatch(costExplorerPage, /__ASTRO_IMAGE_=/);
  assert.doesNotMatch(costExplorerPage, /<img\s+<img\b/);
  for (const image of costExplorerPage.matchAll(/<img\b[^>]*>/g)) {
    assert.match(image[0], /\bsrc="\/_astro\//);
    assert.match(image[0], /\balt=/);
  }

  const securityPage = await readOutput(
    "blog/security-engineering-by-ross-anderson/index.html",
  );
  assert.match(securityPage, /href="https:\/\/www\.cl\.cam\.ac\.uk\/~rja14\/book\.html"[^>]*><img/);
  const epsonPage = await readOutput(
    "blog/epson-configuring-printers-on-linux/index.html",
  );
  assert.equal(
    [...epsonPage.matchAll(/<img\b[^>]*\bsrc="\/_astro\/20160516_printerconfig_/g)].length,
    7,
  );
  assert.match(epsonPage, /src="\/_astro\/20160516_printerconfig_7_printerready/);

  const lxdePage = await readOutput(
    "blog/lxde-customizing-the-log-in-background/index.html",
  );
  for (const imageName of [
    "20160307_cptodesktoppermissiondenied",
    "20160307_cptodesktopbasesuccess",
  ]) {
    const image = lxdePage.match(
      new RegExp(`<img\\b[^>]*\\bsrc="/_astro/${imageName}\\.[^"]+"[^>]*>`),
    )?.[0];
    assert.ok(image, `missing optimized ${imageName}`);
    assert.match(image, /\bloading="lazy"/);
  }

  const debianPage = await readOutput("blog/starting-out-on-debian/index.html");
  assert.match(debianPage, /href="https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/6\/69\/DebianFamilyTree1210\.svg"[^>]*><img src="\/_astro\//);
});
