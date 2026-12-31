#!/usr/bin/env node
/**
 * Zero-dependency weekly sync for ChinaRobotics.ai open data.
 * Node >= 22. Fetches live public pages, or reads local fixtures with --from-dir.
 *
 * Usage:
 *   node scripts/sync-open-data.mjs
 *   node scripts/sync-open-data.mjs --from-dir /path/to/fixtures
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const README_PATH = path.join(ROOT, "README.md");
const SITE = "https://chinarobotics.ai";
const MCP_URL = `${SITE}/mcp`;
const WIRE_URL = `${SITE}/wire.json`;
const COMPANIES_URL = `${SITE}/companies/`;
const WAREHOUSE_URL = `${SITE}/warehouse-robotics/`;

const PRICE_COLUMNS = [
  "manufacturer",
  "model",
  "edition",
  "price_type",
  "price",
  "currency",
  "scope",
  "buyer",
  "reviewed_at",
  "canonical_url",
  "source_label",
  "source_url",
];

const WAREHOUSE_COLUMNS = [
  "operator",
  "site",
  "country",
  "supplier",
  "workflow",
  "reported_scope",
  "evidence_type",
  "evidence_date",
  "source_url",
  "page_url",
];

const COMPANY_COLUMNS = [
  "manufacturer",
  "chinese_name",
  "application",
  "product_or_system",
  "evidence_label",
  "evidence_url",
  "company_page_url",
];

const WATCHLIST_COLUMNS = [
  "company",
  "official_handles",
  "followers_2026_12_19",
  "tier",
  "executive_handles",
  "wire_signal",
  "activity_notes",
  "verified_date",
];

const MONTHS = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

function parseArgs(argv) {
  const args = { fromDir: null, updated: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--from-dir") {
      args.fromDir = argv[i + 1];
      i += 1;
    } else if (token === "--updated") {
      args.updated = argv[i + 1];
      i += 1;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    }
  }
  return args;
}

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function decodeEntities(value) {
  return String(value ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function stripTags(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<svg[\s\S]*?<\/svg>/gi, "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

function firstHref(html) {
  const match = String(html ?? "").match(/href="([^"]+)"/i);
  return match ? decodeEntities(match[1]) : "";
}

function absolutize(url) {
  if (!url) return "";
  if (url.startsWith("http://") || url.startsWith("https://")) return url;
  if (url.startsWith("/")) return `${SITE}${url}`;
  if (url.startsWith("#")) return `${WAREHOUSE_URL}${url}`;
  return url;
}

function csvEscape(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(rows, columns) {
  const lines = [columns.join(",")];
  for (const row of rows) {
    lines.push(columns.map((col) => csvEscape(row[col])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell !== ""));
}

function mdEscape(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

function formatPrice(price, currency, priceType) {
  if (price === null || price === undefined || price === "") {
    if (priceType === "quote") return "On request";
    return "";
  }
  const amount = Number(price);
  const formatted = Number.isFinite(amount) ? amount.toLocaleString("en-US") : String(price);
  return currency ? `${formatted} ${currency}` : formatted;
}

function isoDateFromHuman(value) {
  const text = String(value ?? "").trim();
  if (!text || /^undated$/i.test(text)) return null;
  const match = text.match(/^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})$/);
  if (!match) return text;
  const month = MONTHS[match[2].slice(0, 3).toLowerCase()];
  if (!month) return text;
  return `${match[3]}-${month}-${match[1].padStart(2, "0")}`;
}

function splitSiteCountry(location) {
  const text = String(location ?? "").trim();
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) {
    return { site: text, country: "" };
  }
  return {
    site: parts.slice(0, -1).join(", "),
    country: parts[parts.length - 1],
  };
}

function extractBuyer(record) {
  if (record.price_type !== "award") return null;
  const sourceName = String(record.source?.name ?? record.source_label ?? "").trim();
  const scope = String(record.scope ?? "").trim();

  let match = sourceName.match(/^China Government Procurement Network\s·\s(.+?)\s+award$/i);
  if (match) return match[1].trim();

  match = sourceName.match(/^(.+?)\s·\sAward\b/i);
  if (match) return match[1].trim();

  match = sourceName.match(/^(.+?)\s+award$/i);
  if (match) return match[1].trim();

  match = sourceName.match(/^(.+?)\s+procurement file$/i);
  if (match) return match[1].trim();

  if (sourceName && !/procurement network/i.test(sourceName)) return sourceName;

  match = scope.match(/^(.+?)\s+award\b/i);
  if (match) return match[1].trim();

  match = scope.match(/^(.+?),\s+/);
  if (match) return match[1].trim();

  match = scope.match(/^(.+?)\.\s+/);
  if (match) return match[1].trim();

  return sourceName || null;
}

function unwrapMcpPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("MCP payload is not an object");
  }
  if (Array.isArray(payload.records)) return payload;
  const result = payload.result ?? payload;
  if (Array.isArray(result.records)) return result;
  if (result.structuredContent && Array.isArray(result.structuredContent.records)) {
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text;
  if (typeof text === "string") {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.records)) return parsed;
  }
  throw new Error("Could not find humanoid price records in MCP payload");
}

function normalizePriceRecords(payload) {
  const data = unwrapMcpPayload(payload);
  return data.records.map((record) => ({
    manufacturer: record.manufacturer ?? "",
    model: record.model ?? "",
    edition: record.edition ?? "",
    price_type: record.price_type ?? "",
    price: record.price ?? null,
    currency: record.currency ?? null,
    scope: record.scope ?? "",
    buyer: extractBuyer(record),
    reviewed_at: record.reviewed_at ?? "",
    canonical_url: record.canonical_url ?? "",
    source_label: record.source?.name ?? record.source_label ?? "",
    source_url: record.source?.url ?? record.source_url ?? "",
  }));
}

function extractTables(html) {
  return [...String(html).matchAll(/<table[\s\S]*?<\/table>/gi)].map((match) => match[0]);
}

function extractRows(tableHtml) {
  return [...String(tableHtml).matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((match) => match[0]);
}

function cellByLabel(rowHtml, label) {
  const pattern = new RegExp(
    `data-label="${label}"[\\s\\S]*?<div class="cell">([\\s\\S]*?)<\\/div>`,
    "i",
  );
  const match = rowHtml.match(pattern);
  return match ? match[1] : "";
}

function parseCompaniesHtml(html) {
  const tables = extractTables(html);
  if (!tables.length) throw new Error("No manufacturers table found on companies page");
  const rows = extractRows(tables[0]).slice(1);
  return rows.map((rowHtml) => {
    const idMatch = rowHtml.match(/<tr[^>]*\sid="([^"]+)"/i);
    const manufacturerHtml = rowHtml.match(/<th[^>]*data-label="Manufacturer"[\s\S]*?<div class="cell">([\s\S]*?)<\/div>/i);
    const manufacturerBlock = manufacturerHtml ? manufacturerHtml[1] : "";
    const nameMatch = manufacturerBlock.match(/<b>([\s\S]*?)<\/b>/i);
    const zhMatch = manufacturerBlock.match(/lang="zh">([\s\S]*?)<\/span>/i);
    const productHtml = cellByLabel(rowHtml, "Product or system");
    const evidenceHtml = cellByLabel(rowHtml, "Evidence");
    const slug = idMatch ? idMatch[1] : "";
    return {
      manufacturer: stripTags(nameMatch ? nameMatch[1] : manufacturerBlock),
      chinese_name: stripTags(zhMatch ? zhMatch[1] : ""),
      application: stripTags(cellByLabel(rowHtml, "Application")),
      product_or_system: stripTags(productHtml),
      evidence_label: stripTags(evidenceHtml),
      evidence_url: absolutize(firstHref(evidenceHtml)),
      company_page_url: slug ? `${COMPANIES_URL}#${slug}` : COMPANIES_URL,
    };
  });
}

function parseWarehouseHtml(html) {
  const tables = extractTables(html);
  if (!tables.length) throw new Error("No deployments table found on warehouse page");
  const rows = extractRows(tables[0]).slice(1);
  return rows.map((rowHtml) => {
    const operatorHtml = rowHtml.match(/<th[^>]*data-label="Operator and site"[\s\S]*?<div class="cell">([\s\S]*?)<\/div>/i);
    const operatorBlock = operatorHtml ? operatorHtml[1] : "";
    const operatorMatch = operatorBlock.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
    const locationMatch = operatorBlock.match(/<small>([\s\S]*?)<\/small>/i);
    const location = stripTags(locationMatch ? locationMatch[1] : "");
    const { site, country } = splitSiteCountry(location);
    const supplierHtml = cellByLabel(rowHtml, "Supplier");
    const supplierMatch = supplierHtml.match(/<b>([\s\S]*?)<\/b>/i);
    const workflowMatch = supplierHtml.match(/<small>([\s\S]*?)<\/small>/i);
    const evidenceHtml = cellByLabel(rowHtml, "Evidence and date");
    const evidenceType = stripTags(evidenceHtml.replace(/<small>[\s\S]*?<\/small>/i, ""));
    const dateMatch = evidenceHtml.match(/<small>([\s\S]*?)<\/small>/i);
    const originalHtml = cellByLabel(rowHtml, "Original");
    const anchor = firstHref(operatorBlock);
    return {
      operator: stripTags(operatorMatch ? operatorMatch[1] : operatorBlock),
      site,
      country,
      supplier: stripTags(supplierMatch ? supplierMatch[1] : supplierHtml),
      workflow: stripTags(workflowMatch ? workflowMatch[1] : ""),
      reported_scope: stripTags(cellByLabel(rowHtml, "Reported scope")),
      evidence_type: evidenceType,
      evidence_date: isoDateFromHuman(stripTags(dateMatch ? dateMatch[1] : "")),
      source_url: absolutize(firstHref(originalHtml)),
      page_url: anchor.startsWith("#") ? `${WAREHOUSE_URL}${anchor}` : WAREHOUSE_URL,
    };
  });
}

function summarizeWire(payload) {
  if (!payload || !Array.isArray(payload.items) || !payload.companies) {
    throw new Error("wire.json is missing items or companies");
  }
  const companies = payload.companies;
  const companyCount = Array.isArray(companies) ? companies.length : Object.keys(companies).length;
  const days = payload.items.map((item) => item.day).filter(Boolean).sort();
  const sectors = {};
  const events = {};
  for (const item of payload.items) {
    if (item.sector) sectors[item.sector] = (sectors[item.sector] ?? 0) + 1;
    if (item.event) events[item.event] = (events[item.event] ?? 0) + 1;
  }
  const sortObject = (obj) =>
    Object.fromEntries(Object.entries(obj).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  return {
    source: WIRE_URL,
    version: payload.version ?? null,
    timezone: payload.timezone ?? null,
    total_items: payload.items.length,
    total_companies: companyCount,
    latest_item_date: days.length ? days[days.length - 1] : null,
    earliest_item_date: days.length ? days[0] : null,
    sectors: sortObject(sectors),
    events: sortObject(events),
  };
}

async function findFixture(dir, candidates) {
  const entries = await readdir(dir);
  for (const candidate of candidates) {
    if (entries.includes(candidate)) return path.join(dir, candidate);
  }
  for (const candidate of candidates) {
    const prefix = candidate.replace(/\.[^.]+$/, "");
    const ext = path.extname(candidate);
    const match = entries.find(
      (name) => name.startsWith(prefix) && name.endsWith(ext) && !name.startsWith("."),
    );
    if (match) return path.join(dir, match);
  }
  throw new Error(`Could not find fixture matching ${candidates.join(" or ")} in ${dir}`);
}

async function fetchText(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`Fetch failed ${response.status} ${response.statusText} for ${url}`);
  }
  return response.text();
}

async function loadSources(fromDir) {
  if (fromDir) {
    const dir = path.resolve(fromDir);
    const pricesPath = await findFixture(dir, ["mcp-humanoid-prices.json"]);
    const wirePath = await findFixture(dir, ["wire.json"]);
    const companiesPath = await findFixture(dir, ["companies.html"]);
    const warehousePath = await findFixture(dir, ["warehouse-robotics.html"]);
    return {
      prices: JSON.parse(await readFile(pricesPath, "utf8")),
      wire: JSON.parse(await readFile(wirePath, "utf8")),
      companiesHtml: await readFile(companiesPath, "utf8"),
      warehouseHtml: await readFile(warehousePath, "utf8"),
    };
  }

  const mcpBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "compare_humanoid_prices", arguments: {} },
  };
  const [mcpText, wireText, companiesHtml, warehouseHtml] = await Promise.all([
    fetchText(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(mcpBody),
    }),
    fetchText(WIRE_URL),
    fetchText(COMPANIES_URL),
    fetchText(WAREHOUSE_URL),
  ]);

  return {
    prices: JSON.parse(mcpText),
    wire: JSON.parse(wireText),
    companiesHtml,
    warehouseHtml,
  };
}

async function readWatchlist() {
  const jsonPath = path.join(DATA_DIR, "x-watchlist.json");
  try {
    const parsed = JSON.parse(await readFile(jsonPath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("x-watchlist.json must be an array");
    return parsed;
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
}

function markdownTable(headers, rows) {
  const head = `| ${headers.join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(mdEscape).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

function renderListQuoteTable(records) {
  const rows = records
    .filter((record) => record.price_type === "list" || record.price_type === "quote")
    .map((record) => [
      record.manufacturer,
      record.model,
      record.edition,
      record.price_type,
      formatPrice(record.price, record.currency, record.price_type),
      record.scope,
      record.reviewed_at,
    ]);
  return markdownTable(
    ["Manufacturer", "Model", "Edition", "Price type", "Price", "Scope", "Reviewed"],
    rows,
  );
}

function renderAwardTable(records) {
  const rows = records
    .filter((record) => record.price_type === "award")
    .map((record) => [
      record.buyer ?? "",
      record.manufacturer,
      record.model,
      record.edition,
      formatPrice(record.price, record.currency, record.price_type),
      record.scope,
      record.reviewed_at,
    ]);
  return markdownTable(
    ["Buyer", "Manufacturer", "Model", "Edition", "Unit price", "Scope", "Reviewed"],
    rows,
  );
}

function renderWarehouseTable(records) {
  const rows = records.map((record) => [
    record.operator,
    record.site,
    record.country,
    record.supplier,
    record.workflow,
    record.reported_scope,
    record.evidence_type,
    record.evidence_date ?? "Undated",
  ]);
  return markdownTable(
    ["Operator", "Site", "Country", "Supplier", "Workflow", "Reported scope", "Evidence", "Date"],
    rows,
  );
}

function renderCompaniesTable(records) {
  const rows = records.map((record) => [
    record.manufacturer,
    record.chinese_name,
    record.application,
    record.product_or_system,
    record.evidence_label,
  ]);
  return markdownTable(
    ["Manufacturer", "Chinese name", "Application", "Product or system", "Evidence"],
    rows,
  );
}

function renderWatchlistTable(records) {
  const rows = records
    .filter((record) => record.tier === "Tier 1" || record.tier === "Tier 2")
    .map((record) => [
      record.company,
      record.official_handles,
      record.followers_2026_12_19,
      record.tier,
      record.executive_handles,
      record.wire_signal,
    ]);
  return markdownTable(
    ["Company", "Official handles", "Followers (2026-12-19)", "Tier", "Executive handles", "Wire signal"],
    rows,
  );
}

function replaceMarkedSection(markdown, name, inner) {
  const begin = `<!-- BEGIN:${name} -->`;
  const end = `<!-- END:${name} -->`;
  const pattern = new RegExp(`${begin}[\\s\\S]*?${end}`);
  if (!pattern.test(markdown)) {
    throw new Error(`README.md is missing markers for ${name}`);
  }
  return markdown.replace(pattern, `${begin}\n${inner}\n${end}`);
}

function defaultReadme() {
  return `# ChinaRobotics.ai Open Data

Verified, structured datasets on China's robotics industry: humanoid robot prices, university and buyer procurement awards, overseas warehouse deployments, manufacturers by application, and a public X watchlist.

<!-- BEGIN:LAST_UPDATED -->
**Last updated: 2026-12-31**
<!-- END:LAST_UPDATED -->

Maintained by [ChinaRobotics.ai](https://chinarobotics.ai). Evidence rules: [Methodology](https://chinarobotics.ai/methodology/). Programmatic access: [Read-only MCP Server](https://chinarobotics.ai/docs/mcp/).

Quote-only and unverified prices stay blank or \`On request\`. Award lines stay tied to the recorded configuration and are never averaged across incompatible packages.

## Chinese Humanoid Robot Public List Prices & Quote-Only Models

<!-- BEGIN:TABLE_LIST_QUOTE -->
<!-- END:TABLE_LIST_QUOTE -->

Full price record: [humanoid robot prices](https://chinarobotics.ai/humanoid-robot-prices/) · [Unitree G1](https://chinarobotics.ai/robots/unitree-g1/).

## Verified University & Buyer Procurement Awards

<!-- BEGIN:TABLE_AWARDS -->
<!-- END:TABLE_AWARDS -->

Award detail: [Unitree G1 EDU awards](https://chinarobotics.ai/prices/unitree-g1-edu/) · [AGIBOT X2](https://chinarobotics.ai/robots/agibot-x2/).

## Verified Overseas Warehouse Robotics Deployments

<!-- BEGIN:TABLE_WAREHOUSE -->
<!-- END:TABLE_WAREHOUSE -->

Project notes: [warehouse robotics deployments](https://chinarobotics.ai/warehouse-robotics/).

## Chinese Robotics Manufacturers by Application

<!-- BEGIN:TABLE_COMPANIES -->
<!-- END:TABLE_COMPANIES -->

Directory: [Chinese robotics companies](https://chinarobotics.ai/companies/).

## Verified X (Twitter) Watchlist (Tier 1 & Tier 2)

<!-- BEGIN:TABLE_X_WATCHLIST -->
<!-- END:TABLE_X_WATCHLIST -->

All 27 verified companies, including Tier 3 and inactive accounts: [\`data/x-watchlist.csv\`](data/x-watchlist.csv).

## Programmatic Access (MCP & Live JSON)

- Remote Streamable HTTP endpoint: \`https://chinarobotics.ai/mcp\`
- Official MCP Registry: \`io.github.chinarobotics-ai/chinarobotics\`
- Claude Code: \`claude mcp add --transport http chinarobotics https://chinarobotics.ai/mcp\`
- Live wire feed: [https://chinarobotics.ai/wire.json](https://chinarobotics.ai/wire.json)
- Connector docs: [https://chinarobotics.ai/docs/mcp/](https://chinarobotics.ai/docs/mcp/)

The MCP server is read-only. \`compare_humanoid_prices\` returns list, quote, and award records. Quote-only and unverified models keep a null price.

## Dataset Files

| File | Contents |
| --- | --- |
| [\`data/humanoid-robot-prices.csv\`](data/humanoid-robot-prices.csv) | Humanoid list prices, quote-only editions, and procurement awards |
| [\`data/humanoid-robot-prices.json\`](data/humanoid-robot-prices.json) | Same price records in JSON |
| [\`data/warehouse-deployments.csv\`](data/warehouse-deployments.csv) | Verified overseas warehouse robotics deployments |
| [\`data/warehouse-deployments.json\`](data/warehouse-deployments.json) | Same deployment records in JSON |
| [\`data/companies.csv\`](data/companies.csv) | Curated Chinese robotics manufacturers by application |
| [\`data/companies.json\`](data/companies.json) | Same manufacturer records in JSON |
| [\`data/x-watchlist.csv\`](data/x-watchlist.csv) | Verified X watchlist of 27 companies and executives |
| [\`data/x-watchlist.json\`](data/x-watchlist.json) | Same watchlist records in JSON |
| [\`data/wire-summary.json\`](data/wire-summary.json) | Wire item counts, latest date, and sector/event breakdown |

Refresh locally with Node 22+:

\`\`\`bash
node scripts/sync-open-data.mjs
node scripts/sync-open-data.mjs --from-dir /path/to/fixtures
\`\`\`

## Verification & Citation

These files follow the verification rules published on [ChinaRobotics.ai Methodology](https://chinarobotics.ai/methodology/). Cite the canonical ChinaRobotics.ai page for each record, and keep quote-only or unverified prices blank.

License: MIT. See [\`LICENSE\`](LICENSE).

Contact: [hello@chinarobotics.ai](mailto:hello@chinarobotics.ai)
`;
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function ensureReadme() {
  try {
    return await readFile(README_PATH, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return defaultReadme();
    throw error;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/sync-open-data.mjs [--from-dir <path>] [--updated YYYY-MM-DD]");
    return;
  }

  const sources = await loadSources(args.fromDir);
  const prices = normalizePriceRecords(sources.prices);
  const companies = parseCompaniesHtml(sources.companiesHtml);
  const warehouse = parseWarehouseHtml(sources.warehouseHtml);
  const wireSummary = summarizeWire(sources.wire);
  const watchlist = await readWatchlist();

  if (prices.length === 0) throw new Error("No humanoid price records parsed");
  if (companies.length === 0) throw new Error("No company records parsed");
  if (warehouse.length === 0) throw new Error("No warehouse deployment records parsed");

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(path.join(DATA_DIR, "humanoid-robot-prices.csv"), toCsv(prices, PRICE_COLUMNS), "utf8");
  await writeJson(path.join(DATA_DIR, "humanoid-robot-prices.json"), prices);
  await writeFile(path.join(DATA_DIR, "warehouse-deployments.csv"), toCsv(warehouse, WAREHOUSE_COLUMNS), "utf8");
  await writeJson(path.join(DATA_DIR, "warehouse-deployments.json"), warehouse);
  await writeFile(path.join(DATA_DIR, "companies.csv"), toCsv(companies, COMPANY_COLUMNS), "utf8");
  await writeJson(path.join(DATA_DIR, "companies.json"), companies);
  await writeJson(path.join(DATA_DIR, "wire-summary.json"), wireSummary);

  const updated = args.updated || (args.fromDir ? "2026-12-31" : utcToday());
  let readme = await ensureReadme();
  if (!readme.includes("<!-- BEGIN:LAST_UPDATED -->")) {
    readme = defaultReadme();
  }
  readme = replaceMarkedSection(readme, "LAST_UPDATED", `**Last updated: ${updated}**`);
  readme = replaceMarkedSection(readme, "TABLE_LIST_QUOTE", renderListQuoteTable(prices));
  readme = replaceMarkedSection(readme, "TABLE_AWARDS", renderAwardTable(prices));
  readme = replaceMarkedSection(readme, "TABLE_WAREHOUSE", renderWarehouseTable(warehouse));
  readme = replaceMarkedSection(readme, "TABLE_COMPANIES", renderCompaniesTable(companies));
  readme = replaceMarkedSection(
    readme,
    "TABLE_X_WATCHLIST",
    watchlist.length ? renderWatchlistTable(watchlist) : "_Watchlist file not present._",
  );
  await writeFile(README_PATH, readme.endsWith("\n") ? readme : `${readme}\n`, "utf8");

  const csvCheck = parseCsv(await readFile(path.join(DATA_DIR, "humanoid-robot-prices.csv"), "utf8"));
  if (csvCheck.length !== prices.length + 1) {
    throw new Error("humanoid-robot-prices.csv row count mismatch after write");
  }

  console.log(
    JSON.stringify(
      {
        updated,
        prices: prices.length,
        warehouse: warehouse.length,
        companies: companies.length,
        watchlist: watchlist.length,
        wire_items: wireSummary.total_items,
        wire_companies: wireSummary.total_companies,
        latest_item_date: wireSummary.latest_item_date,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
});
