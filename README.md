# immich-mcp

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent find and look at photos in
your [Immich](https://immich.app) library — the same three searches as the Immich app, shaped as
workflows rather than raw endpoints:

| Tool | Search by | Example |
| --- | --- | --- |
| `search_photos` | **context** — what the photo shows (CLIP smart search) | "sunrise on the beach" |
| `search_photo_text` | **text in the image** (OCR) | "check out receipt", "wifi password" |
| `search_photo_metadata` | file name, folder or path, description, people, place, date, camera, album, tags, rating | "videos of Ada in Mexico, 2024", "my 5-star photos" |
| `list_places` | the countries, states and cities you have photos from | "which countries have we photographed?" |
| `get_photo` | one photo's details and full OCR text | |
| `view_photo` | the image itself, returned as MCP image content | |
| `view_photos` | up to 25 photos as thumbnails in one call, to pick the right one | |
| `list_people` / `list_albums` / `list_tags` / `list_cameras` | the names the filters accept | |
| `count_photos_by_date` | how many photos each year or month has, for everything or one person, album or tag | "which month did I photograph Ada most?" |

It is **read-only** unless you say otherwise: none of these tools uploads, edits, moves or deletes
anything, and each is annotated `readOnlyHint`.

### Upkeep tools (opt-in)

With `IMMICH_MCP_UPKEEP=true`, a key that also holds `asset.delete` gets two more tools. Any other
key sees the list above and nothing else. With sign-in, each person ticks a box on the sign-in page,
or adds `asset.delete` to their key in Immich and sees the tools within the hour.

| Tool | What it changes |
| --- | --- |
| `trash_photos` | moves up to 500 photos and videos to Immich's trash, after asking the user once for the whole batch |
| `restore_photos` | brings them back |

Nothing is ever deleted for good: Immich empties its own trash, after 30 days by default. Read
[what these tools risk](#upkeep-tools) before turning them on.

## Why it is more than an API wrapper

- **Filters take plain names.** `people: ["jose"]` finds "José Núñez"; `place: {city: "zurich"}`
  is resolved to the "Zürich" Immich stored (its place and camera filters are exact and
  case-sensitive); albums and tags can be given by name. Ambiguous or unknown names fail with the
  candidates, so the model can correct itself. Each result reports what the names resolved to
  under `applied`.
- **The same filters on every search**, grouped like Immich's own filter panel:
  `people`, `place {city, state, country}`, `taken {from, to, everyYear}`, `camera {make, model, lens}`,
  `album`, `tags` / `untagged`, `minRating` / `unrated`, `mediaType`, `favoritesOnly`,
  `includeArchived`. An argument a tool does not have is refused, never silently ignored.
- **The same days of every year in one search**: `taken: {everyYear: "12-25"}` is every Christmas.
  It also takes a month (`"07"`) or a range (`"12-24..01-02"`); `from` and `to` limit the years.
- **Dates are calendar periods in your zone.** `taken: {from: "2024-06", to: "2024-06"}` is all
  of June 2024 as lived in `TZ`, DST included. Timestamps keep their offset.
- **Who is photographed with whom**: `list_people` with `with: "Ada"` counts the photos she shares
  with every other named person, in one call.
- **OCR results say why they matched**: each hit carries the matching lines of text.
- **Compact results**: about ten fields per photo instead of Immich's ~40, plus a link to open it
  in Immich. Live Photo video halves, hidden and locked items are excluded; archived on request.
- **`list_tags` counts photos**: how many carry each tag (`photoCounts`), and which tags no photo
  uses any more (`unusedOnly`), in one call instead of a search per tag.
- **The model can see the photo** (`view_photo`), to check a match before describing it.

## Requirements

- Immich **v3.2 or newer** (it uses the `filter` search API introduced in 3.2; tested on 3.4.2),
  with Smart Search and OCR enabled for the context and text searches.
- An API key (Account Settings → API Keys) with at least `asset.read`, `asset.view`,
  `person.read` and `album.read`, plus `tag.read` for the tag filters and `list_tags`, and
  `asset.statistics` for how many photos a search matches in all. Keys made by signing in get
  all six; an older connection gets the missing ones by reconnecting.
- For the upkeep tools, `asset.delete` as well, and Immich's trash turned on (it is by default).

## Run it

### Docker (Streamable HTTP)

```bash
docker run -d --name immich-mcp -p 127.0.0.1:3000:3000 \
  -e IMMICH_URL=https://photos.example.com \
  -e IMMICH_API_KEY=... \
  -e TZ=America/Chicago \
  ghcr.io/miguelarios/immich-mcp:0.1.0
curl -s http://127.0.0.1:3000/healthz   # ok
```

The endpoint is `http://127.0.0.1:3000/mcp`. Compose:

```yaml
services:
  immich-mcp:
    image: ghcr.io/miguelarios/immich-mcp:0.1.0
    restart: unless-stopped
    environment:
      IMMICH_URL: https://photos.example.com
      IMMICH_API_KEY: ${IMMICH_API_KEY:?set in .env}
      TZ: America/Chicago
    ports:
      - "127.0.0.1:3000:3000"
```

### For a household (sign-in)

With `IMMICH_MCP_AUTH=oauth` the server can face the internet: each person adds the URL to Claude
(or any MCP client that does OAuth), signs in with their Immich email and password on the sign-in
page, and from then on searches only what their Immich account can see. (They can paste an API
key of their own instead.)

```yaml
services:
  immich-mcp:
    image: ghcr.io/miguelarios/immich-mcp:0.2.0
    restart: unless-stopped
    environment:
      IMMICH_URL: http://immich-server:2283        # reached privately
      IMMICH_PUBLIC_URL: https://photos.example.com # for links and the sign-in page
      IMMICH_MCP_AUTH: oauth
      IMMICH_MCP_PUBLIC_URL: https://photos-mcp.example.com
      IMMICH_MCP_SECRET: ${IMMICH_MCP_SECRET:?openssl rand -base64 48}
      TZ: America/Chicago
```

Put it behind your TLS reverse proxy on **its own hostname** (OAuth discovery lives at the root of
the origin), and add `https://photos-mcp.example.com/mcp` as a connector. There is no volume: the
server stores nothing. See [Security](#security) for what that means.

### From source (stdio or HTTP)

```bash
npm ci && npm run build
IMMICH_URL=... IMMICH_API_KEY=... node dist/bin/cli.js                              # stdio
IMMICH_MCP_TRANSPORT=http IMMICH_URL=... IMMICH_API_KEY=... node dist/bin/cli.js    # HTTP :3000
```

### Connect a client

```bash
claude mcp add --transport http immich http://127.0.0.1:3000/mcp
hermes mcp add immich --url http://127.0.0.1:3000/mcp
```

Other clients: `{"type": "http", "url": "http://127.0.0.1:3000/mcp"}`.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `IMMICH_URL` | required | Server origin; a trailing `/api` is accepted |
| `IMMICH_API_KEY` | required, unless sign-in is on | See the permissions above |
| `IMMICH_PUBLIC_URL` | `IMMICH_URL` | Origin for links returned to the user, when the API is reached privately (`http://immich-server:2283`) |
| `TZ` | `UTC` | Zone bare dates are read in |
| `IMMICH_TIMEOUT_MS` | `30000` | Per-request timeout |
| `IMMICH_MCP_TRANSPORT` | `stdio` (`http` in the image) | |
| `IMMICH_MCP_HTTP_HOST` | `127.0.0.1` (`0.0.0.0` in the image) | |
| `IMMICH_MCP_HTTP_PORT` | `3000` | |
| `IMMICH_MCP_HTTP_ALLOWED_ORIGINS` | none | Browser origins admitted; requests without `Origin` are always allowed |
| `IMMICH_MCP_AUTH` | `none` | `oauth` turns on sign-in (HTTP only); `IMMICH_API_KEY` must then be unset |
| `IMMICH_MCP_PUBLIC_URL` | required with `oauth` | The origin clients use, no path; https unless loopback |
| `IMMICH_MCP_SECRET` | required with `oauth` | 32+ characters; seals client ids and tokens. Changing it signs everyone out |
| `IMMICH_MCP_OAUTH_REDIRECT_URIS` | none | Extra redirect URIs to admit, comma-separated |
| `IMMICH_MCP_PASSWORD_SIGN_IN` | `true` | `false` removes the email-and-password form, leaving paste-a-key |
| `IMMICH_MCP_UPKEEP` | `false` | `true` offers the [upkeep tools](#upkeep-tools-opt-in) to keys that hold `asset.delete` |
| `IMMICH_MCP_CONFIRM` | on | `off` lets the upkeep tools change photos without asking the user first |

## Security

**Without sign-in (the default) the MCP endpoint does no authentication.** Anyone who can reach
the port can search and view your whole library with your API key. Bind it to loopback or a private
network. Browser requests from origins not in `IMMICH_MCP_HTTP_ALLOWED_ORIGINS` are refused, which
blocks DNS-rebinding attacks from web pages.

**With `IMMICH_MCP_AUTH=oauth`** the server is an OAuth 2.1 authorization server for itself
(discovery, dynamic client registration, PKCE S256, tokens bound to this server), and `/mcp`
answers only a valid token:

- **A password is used once and never kept.** The sign-in page takes an Immich email and
  password, signs in to Immich, creates an API key named `Immich MCP (<app> · <id>)`, signs out
  and drops the password. The key is read-only, unless the server offers upkeep and the person
  ticks the box for it. It is not stored, logged or put in a token. Signing in again
  through the same app registration replaces that key, so the earlier connection (a second device
  sharing that registration, say) is asked to sign in again at its next hourly refresh; the page
  says so. Another app's key, or the same app registered separately on another computer, is never
  touched. Each sign-in is logged as `Signed in app "<name>" (registration aB3-x_)`; those six
  characters also end the key's name in Immich's API Keys list. Five wrong passwords make an account wait 15 minutes on this page (not in
  Immich). Anyone who knows an email can trigger that wait; pasting a key still works meanwhile.
- **Or no password at all.** The page also accepts a pasted API key, and
  `IMMICH_MCP_PASSWORD_SIGN_IN=false` leaves that as the only way in. A pasted key that can do
  more than read is refused (`asset.delete` is accepted where upkeep is on), as is one missing
  `asset.read`, `asset.view`, `person.read` or `album.read`.
- **Only known clients can connect.** Redirect URIs are limited to Claude's callbacks, loopback
  (desktop and CLI clients) and `IMMICH_MCP_OAUTH_REDIRECT_URIS`. Otherwise anyone could register
  a client and send a family member a link to the real sign-in page. Another hosted client is
  refused at registration with `invalid_redirect_uri` until its callback is added there.
- **Tell the family: only sign in on a page you opened yourself**, from your own app, just now.
  A link to the sign-in page sent by someone else connects *their* app to your photos.
- **Nothing is stored.** A token is the person's API key sealed with `IMMICH_MCP_SECRET`
  (AES-256-GCM), valid for one hour and refreshed for up to 90 days at a time; after a year the
  key is pasted again. Keep the secret out of the repository and make it random
  (`openssl rand -base64 48`); whoever holds it and a token holds that key.
- **To disconnect someone, delete their key in Immich.** There is no revocation here: the key
  stops working in Immich at once, and the client is asked to sign in again at the next refresh.
- **Run it behind a reverse proxy that sets `X-Forwarded-For`** and rate-limits `/authorize`,
  `/token` and `/register`. Key checks are budgeted per client address (10 a minute) and in total
  (60 a minute); without a proxy only the total applies.
- Each person's calls run with their own key, so Immich enforces what they can see, and album and
  place names are cached per key.

### Upkeep tools

`IMMICH_MCP_UPKEEP=true` lets a connected agent change your library, which is why it is off by
default. An agent can be misled by what it reads: text in a photo or a file name can ask it to
delete things. What stands against that:

- **The user is asked first.** The question is written by this server from what Immich says about
  the photos (how many, from when, how many favorites), not by the agent, and quotes no file name or
  other text from the library. A yes counts only for that question: if the photos changed meanwhile,
  it is asked again. An app that cannot show it gets an error, and nothing changes.
  `IMMICH_MCP_CONFIRM=off` skips the question.
- **Photos only go to the trash,** and can be restored until Immich empties it. If the trash is off,
  or keeps photos for 0 days, `trash_photos` refuses.
- **The key itself could do more.** Immich has no permission for the trash alone: `asset.delete`
  also allows deleting for good. This server never makes that call, but anyone who gets the key can.
  Without sign-in, whoever reaches the port can use these tools with your key.

To take it back, remove `asset.delete` from the key in Immich. Immich refuses at once, and the tools
leave the list within the hour, or when the app reconnects if it keeps one connection open.

## Protocol

Streamable HTTP at `/mcp` (health at `/healthz`), or stdio. Clients on protocol revision
2026-07-28 are served statelessly, one request at a time; 2025-era clients get a session
(`Mcp-Session-Id`, closed after 30 minutes idle).

## Development

```bash
npm ci
npm test && npm run lint && npm run typecheck && npm run build
```

See [CLAUDE.md](CLAUDE.md) for the architecture and conventions, and
[docs/design.md](docs/design.md) for the decisions behind the tool set.

## License

MIT
