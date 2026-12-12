# DeedSpread MCP Server

Official Model Context Protocol (MCP) guide and zero-dependency Node 22 stdio bridge for **[DeedSpread](https://deedspread.com)** — US foreclosure auctions, county sheriff sales, delinquent tax deeds, non-judicial trustee sales, HUD/VA/GSE federal REO, and IRS Form 2434-B tax seizure underwriting data.

- **Hosted Streamable HTTP Endpoint**: `https://deedspread.com/api/mcp`
- **MCP Documentation**: `https://deedspread.com/mcp`
- **MCP Server Card (SEP-2127)**: `https://deedspread.com/.well-known/mcp/server-card.json`
- **RFC 9727 API Catalog**: `https://deedspread.com/.well-known/api-catalog`
- **Agent Quickstart & Skill**: `https://deedspread.com/agents.md` · `https://deedspread.com/deedspread-skill.md`
- **OpenAPI 3.1 Spec**: `https://deedspread.com/openapi.json`
- **Public Machine Data**: `https://deedspread.com/data/summary.json` · `https://deedspread.com/data/row.schema.json` · `https://deedspread.com/data/sample.csv`
- **Source Coverage & Sync Health**: `https://deedspread.com/coverage`

---

## Hosted Streamable HTTP (Recommended — No Install Needed)

Point MCP clients that support Streamable HTTP directly to:

```text
https://deedspread.com/api/mcp
```

- **Anonymous Read-Only Tier ($0, no auth)**: Works immediately in **Claude Desktop**, **Claude Code**, **ChatGPT**, **Cursor**, **OpenAI Codex**, **Windsurf**, **VS Code**, and any Streamable HTTP MCP client for `describe_coverage`, `count_auctions`, `sample_auctions`, and `calculate_underwriting`.
- **Authenticated Tools (`Authorization: Bearer <API_KEY>` or `X-API-Key`)**: Supported in **Claude Desktop**, **Claude Code**, **Cursor**, **OpenAI Codex CLI**, **Windsurf**, **VS Code**, and custom HTTP/stdio clients (create a Free/Pro/Investor key at `https://deedspread.com/settings/apikeys`). *Note: ChatGPT's web MCP connector requires OAuth for authenticated servers and does not accept custom Bearer API key headers, so ChatGPT currently uses the 4 anonymous tools.*

Test anonymous discovery immediately:

```sh
curl 'https://deedspread.com/api/mcp' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"describe_coverage","arguments":{}}}'
```

### Cursor / Claude Code / Codex Remote HTTP Config

```json
{
  "mcpServers": {
    "deedspread": {
      "url": "https://deedspread.com/api/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_DEEDSPREAD_API_KEY"
      }
    }
  }
}
```

*(Omit the `headers` block to run anonymously using the 4 free read-only tools.)*

---

## Local Stdio Bridge (For Stdio-Only MCP Clients)

Requires **Node.js 22+** with **zero third-party npm dependencies**:

```sh
git clone https://github.com/deedspread/deedspread-mcp.git
cd deedspread-mcp
DEEDSPREAD_API_KEY="your-optional-key" node ./src/index.mjs
```

Example stdio client entry (supports npm `bin` symlinks, streaming SSE, `Mcp-Session-Id`, and negotiated `MCP-Protocol-Version`):

```json
{
  "mcpServers": {
    "deedspread": {
      "command": "node",
      "args": ["/absolute/path/to/deedspread-mcp/src/index.mjs"],
      "env": {
        "DEEDSPREAD_API_KEY": "YOUR_DEEDSPREAD_API_KEY"
      }
    }
  }
}
```

Environment variables:
- `DEEDSPREAD_API_KEY` *(optional)*: Bearer token for authenticated tools (`search_auctions`, `get_auction_dossier`, `list_recent_changes`).
- `DEEDSPREAD_MCP_URL` *(optional)*: Defaults to `https://deedspread.com/api/mcp` (accepts HTTPS URLs or `http://localhost` / `http://127.0.0.1` for local development).

---

## Available MCP Tools (7 Read-Only Tools)

See [`catalog.json`](./catalog.json) for machine-readable parameter schemas.

| Tool | Auth Tier | Description |
|---|---|---|
| `describe_coverage` | Anonymous ($0) | Latest UTC sync timestamps and active auction totals across all 20 monitored statutory channels and counties. |
| `count_auctions` | Anonymous ($0) | Count active listings matching state, county, sale type, channel, FEMA flood zone, equity, or closing-window filters. |
| `sample_auctions` | Anonymous ($0) | Return one complete unredacted sample dossier per channel to inspect schema and enrichment fields before subscribing. |
| `calculate_underwriting` | Anonymous ($0) | Compute maximum auction bid, FL § 28.24 / NJ 20% deposits & clerk fees, all-in cost, gross yield, and BRRRR cash-on-cash. |
| `search_auctions` | Bearer API Key | Search live US foreclosure, sheriff sale, tax deed, trustee, HUD REO, and IRS seizure listings across all 50 states (sortable by opening bid via `sort: "bid"`). |
| `get_auction_dossier` | Bearer API Key | Fetch full parcel address, case/folio number, official notice URL, adjournment timeline, Zillow/HUD/ACS data & IRS Form 2434-B senior liens. |
| `list_recent_changes` | Bearer API Key | List newly posted auctions, postponements, price drops, and cancellations across the trailing 24h or 7d window. |

---

## Transparent Plans & Allowances

| Plan | Price | MCP / API Allowance | CSV & Scope |
|---|---|---|---|
| **Anonymous** | $0 | Unlimited calls to 4 read-only discovery & calculator tools | Zero signup |
| **Free** | $0 / mo | 10 newly unlocked parcels/UTC month (3/day, up to 3 rows/call) | 1 full sample per channel |
| **Pro Single-State** | $29 / mo ($288 / yr) | 1,000 calls/UTC month (up to 50 rows/call) | 1 chosen state + all 7 nationwide federal/VA/GSE/IRS feeds + separate 500 CSV rows/mo |
| **Investor All-States** | $79 / mo ($768 / yr) | 10,000 calls/UTC month (up to 100 rows/call) | All 50 US states + federal feeds + unlimited CSV + webhooks |

Invalid requests and upstream errors are never metered.

## Informational & Non-FCRA Notice

DeedSpread aggregates strictly public US county clerk, sheriff, tax collector, trustee, and federal disposition notices. Data and estimates are informational only — not a title search, appraisal, legal advice, or FCRA consumer report. Always confirm live sale status, deposits, title, and senior liens directly with the originating official notice before bidding.
