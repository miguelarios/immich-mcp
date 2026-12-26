# Changelog

## 0.5.0 (2026-12-26)

Questions that took dozens of calls now take one, and searches hold up better when Immich or the
network does not. Nothing to configure or migrate.

**To do once:** sign in again from each connected app to get true totals. They need one more read
permission, `asset.statistics`, which older keys lack. Until then everything else works, and a note
in the results says why a total is missing.

New:

- `view_photos` shows up to 25 photos as thumbnails in one call, to pick the right one.
- `count_photos_by_date` counts photos per year or month, for everything or for one person, album
  or tag.
- `list_places` lists the countries, states and cities you have photos from.
- `taken: {everyYear: "12-25"}` finds the same days of every year in one search. It also takes a
  month (`"07"`) or a range (`"12-24..01-02"`).
- `list_people` takes `with`: who shares photos with that person, most first.
- `list_tags` takes `photoCounts` and `unusedOnly`: how many photos carry each tag, and which tags
  no photo uses (#21).

Changed:

- `total` in `search_photo_metadata` and `search_photo_text` is how many photos match in all. It
  used to be the size of the page.
- Searches and their totals leave out photos in the trash.
- `list_people` says there is no next page once the names end, instead of paging through unnamed
  faces.

Faster and steadier:

- Searches for two or more people or tags start from one of them, not from the whole library.
- Names are prepared for matching once per loaded list, so a search by name no longer holds up
  other callers in a very large library.
- Each list of names is loaded once, however many searches need it at that moment.
- A stuck or dropped side lookup no longer fails a finished search. The result names what is
  missing under `unavailable`.
- Calls after a short pause no longer fail with a 502 behind a reverse proxy such as Traefik: idle
  connections stay open for 95 seconds.
- Sessions in use are no longer closed when one person opens more than twenty at once.
- Event streams for 2025-era clients answer at once instead of after 15 seconds.

## 0.4.2 (2026-12-10)

Sign-in fixes from the security review. Nothing to configure or migrate.

- A password sign-in has an overall time limit: the larger of 20 seconds and `IMMICH_TIMEOUT_MS`
  (30 seconds by default) for the Immich login and key work. Signing out of Immich still runs
  after it, on its own timer. When a session or an unused key may have been left behind, one
  warning is logged, with no email, token or key.
- Signing in again always removes the key it replaces; expired leftovers are cleared at most ten
  per sign-in.
- App names are cut by character, so a name with letters outside the BMP no longer breaks
  sign-in, and old keys are aged by date rather than as text.
- The sign-in page says that signing in again from the same app connection replaces the earlier
  one, and that deleting the key in Immich is the sure way to cut off a device. Separately
  registered apps, including two instances of the same agent, never replace each other's keys.
- Each sign-in logs one line: `Signed in app "<name>" (registration <id>)`, where the six
  characters also end the key's name in Immich.
## 0.4.1 (2026-12-03)

The server introduces itself properly in MCP clients.

- `serverInfo` carries a description, a website (this repository) and an icon in 48 and 256 px,
  so connector lists and app pickers can show more than the bare name. Nothing to configure: the
  icon is sent inside the connection, over stdio and HTTP alike.

## 0.4.0 (2026-11-22)

The rest of Immich's search filters, and inputs grouped like its filter panel.

**Breaking:** the flat `city`, `state`, `country`, `takenFrom` and `takenTo` arguments are replaced
by `place {city, state, country}` and `taken {from, to}`. Clients read the schema on each
connection, so nothing needs migrating.

- New filters on every search: `minRating` / `unrated`, `camera {make, model, lens}`, `tags` (all
  must be on the photo) and `untagged`. Camera values and tags are given by name and resolved
  against what the library has.
- `search_photo_metadata` takes `path`: part of the folder or full path a file is stored under.
  `get_photo` reports a photo's path.
- New tools `list_tags` and `list_cameras`.
- Every tool refuses an argument it does not have, instead of ignoring it, and a malformed date is
  refused by the schema.
- Each search's description says when to use it and when to use a sibling instead.
- Sign-in creates keys with `tag.read` too. Existing connections keep working; to use the tag
  filters, reconnect and sign in again.

## 0.3.0 (2026-11-21)

Signing in no longer needs an API key made by hand.

- The sign-in page takes an Immich email and password. The server signs in to Immich once, creates
  a read-only key named `Immich MCP (<app> · <id>)`, signs out and drops the password. It is never
  stored, logged or put in a token.
- Signing in again from the same app replaces its key; no other app's key is ever removed.
- Five wrong passwords make an account wait 15 minutes on this page. Immich's own login is not
  affected.
- Pasting a key is still offered on the page, and `IMMICH_MCP_PASSWORD_SIGN_IN=false` removes the
  password form.
- The container image's build stage no longer runs under arm64 emulation, which hung the `0.2.0`
  release build.

## 0.2.0 (2026-11-21)

Sign-in, so one server can serve a household. Off by default; `0.1.0` setups run unchanged.

- `IMMICH_MCP_AUTH=oauth` makes the server its own OAuth 2.1 authorization server: discovery,
  dynamic client registration, PKCE, and tokens bound to this server. `/mcp` then answers only a
  valid token. Needs `IMMICH_MCP_PUBLIC_URL` and `IMMICH_MCP_SECRET`; `IMMICH_API_KEY` must be
  unset.
- Each person signs in by pasting a read-only Immich API key of their own. The server never sees
  an Immich password, so password and passkey accounts work alike, and Immich enforces what each
  person can see.
- Keys that can do more than read the photo library are refused.
- Only Claude's callbacks, loopback clients and `IMMICH_MCP_OAUTH_REDIRECT_URIS` can connect.
- Nothing is stored: tokens are the key sealed with the server secret. Delete the key in Immich to
  disconnect someone; a sign-in lasts at most a year.
- Album and place names are cached per key, never shared between people.

## 0.1.0 (2026-11-21)

First release. A read-only MCP server for retrieving photos from Immich (v3.2+).

- `search_photos` — search by context: natural-language smart search (CLIP).
- `search_photo_text` — search by text in the image (OCR), with the matching lines per result.
- `search_photo_metadata` — search by file name, description, people, place, date and album.
- `get_photo` — one photo's details: time, place, camera, people, albums, tags and full OCR text.
- `view_photo` — the image itself (preview or thumbnail) as MCP image content.
- `list_people`, `list_albums` — discover the names the search filters accept.
- Every search accepts the same filters as plain names: people (all must appear, accent- and
  case-insensitive), album, city/state/country (resolved to Immich's stored spelling), date ranges
  read in the configured `TZ`, media type, favorites, archived.
- Streamable HTTP (`/mcp`, health at `/healthz`) and stdio; serves 2026-07-28 and 2025-era clients.
- Container image `ghcr.io/miguelarios/immich-mcp` for linux/amd64 and linux/arm64.
