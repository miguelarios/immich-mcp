# Design: immich-mcp 0.1

## Goal

Let an agent answer "find that photo" requests against an Immich library the way a person uses the
app's search modes: by **context** (what it shows), by **text in the image** (OCR), and by
**metadata** (file name, description, who, where, when). Retrieval only.

## Tool set

Seven tools, chosen around workflows rather than endpoints:

1. `search_photos` → `POST /search/smart`
2. `search_photo_text` → `POST /search/metadata` with `filter.ocr`, then `GET /assets/{id}/ocr`
   per hit (concurrency 8) to attach the lines that matched
3. `search_photo_metadata` → `POST /search/metadata` with name/description patterns
4. `get_photo` → `GET /assets/{id}` + `GET /albums?assetId=` + `GET /assets/{id}/ocr`
5. `view_photo` → `GET /assets/{id}/thumbnail?size=preview|thumbnail`, returned as image content
6. `list_people` → `GET /search/person` or `GET /people`
7. `list_albums` → `GET /albums`
8. `list_tags` → `GET /tags` (0.4)
9. `list_cameras` → `GET /search/suggestions` for make, model and lens (0.4)
10. `view_photos` → `GET /assets/{id}/thumbnail?size=thumbnail` per photo (concurrency 6)

The Immich app has separate "file name", "description" and "full path or folder" modes; here all
three are parameters of the metadata search (`path` since 0.4), because a model looking for
"IMG_1234 from Cancún" wants them combined with the other filters in one call.

### Rejected

- **One `search` tool with a `mode` parameter.** Models pick tools by description; three tools with
  "use this when…, use the sibling for…" descriptions route better than a mode enum, and each can
  have the pagination its endpoint actually supports.
- **Exposing every endpoint** (map markers, memories, stacks, faces). Each one is
  a call the model has to learn to chain; none serves retrieval that the three searches don't.
  Add one only when a real request needs it.
- **Write tools** (favorite, tag, add to album). Out of scope for retrieval; they need confirmation
  design first. That design came with the first of them: see "upkeep tools" at the end.
- **Depending on `@miguelarios/pim-core`** for the transport. Its `/mcp` subpath is the right code,
  but the package is PIM-namespaced (`PIM_MCP_*` env, `PimError` codes) and pulls ical/timezone
  dependencies. Vendored instead, with a pointer back to upstream.

## Counting photos by date

"How many photos did I take each year" or "which month did I photograph Ada most" took one search
per period. `count_photos_by_date` answers it from `GET /timeline/buckets`, where Immich returns the
count of every month at once.

- **Only the filters the timeline has**: one person, one album, one tag, favorites. It has none for
  place, camera, rating or media type, so the tool does not offer them. A range is whole months,
  narrowed here, since Immich always answers with all of them.
- **A month is the one on the clock where the photo was taken**, which is how the app groups its
  timeline. The searches' `taken` compares instants in `TZ` instead, so a photo taken abroad around
  midnight at the end of a month can fall in the neighbouring one there.
- **What counts as a photo follows the searches' defaults**: timeline only (no archived, hidden or
  locked items), each photo of a stack, and partners' photos when they are shown in the timeline.
  Immich refuses partners together with favorites, so favorites are the caller's own. A person's
  count also has photos others put in shared albums. Trashed photos are not counted, and
  the searches leave them out too.
- **`busiest` is computed here**, because a model picking the largest of 120 numbers can get it
  wrong. At most 240 periods are listed, newest kept, and a note says when some are left out.
- **It needs no new permission** (`asset.read`), so connections made before it work.
- **The endpoint is one Immich marks internal**, unlike the others used here. It is what the app's
  own timeline loads, and its source takes these filters and counts the same way in 3.2.0 and 3.4.2;
  still, check it when moving to a new Immich major version.

Rejected:

- **One `POST /search/statistics` per period, sent together by this server.** It takes every filter,
  but it is one database count per period, needs `asset.statistics`, which keys made by signing in
  do not have, and needs the first and last year to be known first.
- **A `groupBy` argument on `search_photo_metadata`.** Most of its filters would have to be refused
  with it, and it would return numbers in place of photos.

## Decisions

- **The v3.2 `filter` API only.** Immich 3.2 deprecated the flat search fields for a typed
  `filter` object and cursor pagination. Mixing them is a validation error ("Deprecated field page
  cannot be combined with filter"), so smart search returns a single ranked page (limit up to 200)
  and the metadata searches page by `nextCursor`.
- **Names, not ids, as filter input.** People resolve via `/search/person` (accent-insensitive on
  the server); an exact folded full-name match wins, then a unique first-name match, then a sole
  candidate; anything else fails with the candidates. Places resolve against
  `/search/suggestions`, because Immich's place filter is exact and case-sensitive ("cancun" finds
  nothing when it stored "Cancún"). Every search returns `applied` so the model can see, and tell
  the user, what it actually searched for.
- **Two or more people or tags are sent as `{any: [a], all: [a, b]}`.** `all` alone makes Immich
  count matches for nearly every photo in the library. The extra `any` is implied by `all`, so the
  result is the same, but the search can start from one person's photos. `{any: [a], all: [b]}` is
  shorter and equal too, but got slow once Postgres reused its query plans. Known cost: a metadata
  search for two tags that share thousands of photos gets slower (0.03 to 0.13 s at 150,000 photos).
- **Dates are calendar periods in `TZ`, both ends inclusive.** `taken.to: "2024"` means through the
  last instant of 2024 locally (`lt` the next period's start). The `takenAt` filter compares UTC
  instants, so the zone conversion happens here, DST-correct.
- **`list_people` with `with` counts who shares photos with someone.** Immich has no such count, so
  the server reads the person's timeline photos (1,000 a page, one page at a time, one page in
  memory) and tallies the named people. It stops after 20 pages or 15 seconds and then says in
  `note` that the counts are minimums. An option, not a tool: a tool costs every connection more
  text. A page that fails fails the call; a retry is cheap and a silent gap is not. The searches'
  own filters are not offered here until someone needs them.
- **Default visibility is the timeline.** Without a visibility filter Immich also returns the hidden
  video halves of Live Photos, which look like a duplicate video of every match. Archived items are
  opt-in; locked items are never searched. Nor are items in the trash, which has to be asked for
  (`trashedAt: {eq: null}`): with a `filter` object Immich 3.4.2 returns and counts them like any
  other photo.
- **Compact summaries.** `localDateTime` is wall-clock time serialized with a misleading `Z`; it is
  returned as `takenAt` without a zone. Unnamed face clusters (empty names) are dropped from
  `people` everywhere.
- **`list_people` ends where the names end.** Immich pages through unnamed faces too, but sorts
  them last (3.2.0 to 3.4.2: favorites first, then named before unnamed within each group). The
  first unnamed person who is not a favorite is therefore proof that no name follows, and
  `nextPage` is null from there on. Rejected: gathering `limit` names per call from several Immich
  pages, which saves nothing once the names come first.
- **Images are capped at 5 MB** and default to the ~1440 px preview, which is enough to read a sign
  and costs far less context than the original.
- **Idle HTTP connections stay open for 95 s.** Traefik, like any Go proxy, keeps an idle
  connection for reuse for 90 s, while Node closes it after 5 to 6. A request sent at the moment
  Node closed got a 502 from the proxy, which does not repeat a POST. The proxy now always closes
  first. A proxy that keeps connections longer than 95 s can still hit it.

## Measured against a 3.4.2 server

Smart search ~0.2-0.6 s warm (first call after idle ~6 s while the CLIP model loads), OCR search
~0.2 s, metadata search ~0.05 s, OCR lines per asset ~0.04 s, preview ~0.3 MB.

# Design: looking at several photos at once

Context search always has a best match, so its description tells the model to look before it
answers. With only `view_photo`, checking a page of 20 results is 20 calls. `view_photos` takes up
to 25 ids (a full default page of any search) and returns their thumbnails in one result.

## Decisions

- **A new tool, not an `ids` argument on `view_photo`.** `view_photo` would have to stop requiring
  `id`, and "one of `id` or `ids`" cannot be said in a schema that clients handle reliably. A
  separate tool leaves the existing one as it was, which also matters because clients may keep the
  tool list for an hour.
- **Thumbnails only, labelled with the id and nothing else.** The model has the date, place and
  people from the search it took the ids from. So there is one Immich call per photo, not two.
- **One bad photo never costs the others.** A missing, broken or slow photo is listed at the end
  with its reason. The call fails only when the key is rejected or no photo could be read.
- **Bounded.** 15 seconds for the whole call, 6 downloads at a time, 1 MB for one image and 2 MB
  for all. Default thumbnails are 10-30 KB, so the byte limits only matter where an admin raised
  the thumbnail size; what did not fit is named so the model can ask again.
- **What it saves depends on the client.** One that calls tools one after another goes from 21
  turns to 2. One that sends all 20 `view_photo` calls in a single turn already needs 2, and saves
  only the text of those calls and their captions.

### Rejected

- **A contact sheet** (one image with all photos). It needs an image library with native code in
  the container, and the model would have to match grid positions back to ids.
- **Previews in a batch.** Twenty are about 6 MB and some 30,000 tokens; that is what picking from
  thumbnails first avoids.

# Design: the rest of the filters, and grouped inputs (0.4)

## What was added

Every search takes star rating (`minRating`, `unrated`), camera (`camera {make, model, lens}`),
tags (`tags`, all must be present) and `untagged`. These are the filters of Immich's own search
panel that 0.1 left out.

## The same days in every year (after 0.4)

"On this day", "every Christmas" and "our July trips" took one search per year. `taken.everyYear`
takes a day (`12-25`), a month (`07`) or a range (`12-24..01-02`) and works in all three searches.

- **One request, one `or` branch per year.** Immich has no month or day filter, but the `filter`
  object takes `or`, which it combines with every other field by AND (same code in 3.2.0 and
  3.4.2). The other filters, the cursor and the sort order work as before: newest first, or best
  match first in `search_photos`.
- **The years are 1900 to today, without asking Immich.** Finding the library's first year would
  cost a request, and the extra branches cost about 10 to 60 ms on 150,000 photos. `taken.from`
  and `taken.to` replace either end, and stay a condition of their own: with `to: "2020"`, the
  January days after New Year 2021 are out. At most 200 years. Not found without a wider bound:
  photos dated before 1900, or on days still to come.
- **Reported under `applied.everyYear`** as `days`, `firstYear` and `lastYear`: the years in which
  the first and last range start, so across New Year `firstYear` can be the year before `from`.
- **February 29 alone means leap years.** In other years a range that ends on it ends on the 28th,
  and one that starts on it starts on March 1.
- **A range that ends in an earlier month crosses New Year.** Reversed days within one month
  (`07-10..07-04`) are refused: that is a mistake, not a year less five days. The separator is
  `..` because with `/` the day `07/04` would read as July to April.
- **Days are calendar days in `TZ`**, like `from` and `to`. Immich compares instants, so a photo
  taken abroad near midnight can fall on the neighbouring day.

Rejected:

- **A tool of its own, or Immich's memories.** A tool costs every connection more text than one
  field; memories cover one day, no other filter, and need a permission sign-in keys lack.
- **One search per year sent by this server.** As many requests as years, and no paging or ranking
  across them.

## Decisions

- **Inputs are grouped like Immich's filter panel.** `place {city, state, country}`,
  `taken {from, to}` and `camera {make, model, lens}` replace the loose `city`, `takenFrom`…
  JSON Schema has no notion of sections for sibling properties; a nested object is how a schema
  says "these belong together", and the group's description says once what all its fields mean
  (where it was taken, when, with what). This is a breaking change to the argument names. A
  client reads the schema on every connection, so nothing has to be migrated.
- **Unknown arguments are refused** (`additionalProperties: false`). Before, an argument the tool
  did not have was dropped by the SDK without a word, so a stale `city` would have run the search
  unfiltered and looked like an answer.
- **Dates stay strings, now with a pattern.** JSON has no date type, and a date here is
  deliberately a *period* of varying width (a year, a month, a day) or an instant, which
  `format: date` cannot say. Separate year/month/day fields would triple the arguments and make
  "all of 2024" three fields with two left empty. The pattern makes the schema refuse "June 2024"
  before the handler runs.
- **How a model learns the allowed values.** MCP gives a tool argument no dropdown. Three things
  stand in for one, in the order a model meets them:
  1. *Free text, resolved here.* The model passes what the user said ("jose", "cancun", "fuji");
     the server matches it against what the library has. This is the common path and costs no
     extra call.
  2. *Candidates in the error.* An unknown or ambiguous value fails with the close matches, so
     one retry usually lands.
  3. *List tools* (`list_people`, `list_albums`, `list_places`, `list_tags`, `list_cameras`) for
     browsing, or when the user asks "what tags do I have".
- **Not enums in the schema.** A schema can carry an `enum`, and the tool list is served per
  connection, so each person's people and tags could be written into it. But those lists run to
  hundreds, the tool list is sent on every connection and cached as shared, and it would be
  stale the moment a tag is added. Enums are used for the closed sets (`mediaType`, `sort`).
- **`list_places` lists where photos were taken.** "Which countries have we photographed" otherwise
  means paging through every photo. It asks `GET /search/suggestions`, which narrows states by
  country and cities by country and state, needs only `asset.read`, and behaves the same from
  3.2.0 to 3.4.2.
  - Immich answers from the timeline, partners' photos shown in it included. Places that only
    archived, hidden or trashed photos have are left out, and the place filter does not know them
    either, `includeArchived` or not.
  - `totals` says how many there are, and a note says when the list is cut.
  - A place filter that matches nothing names every place of that kind when there are at most 50,
    and points to `list_places` otherwise. Close matches alone mislead: "UK" is part of "Ukraine".
    Aliases are not guessed ("USA" is not turned into "United States"): the model knows them, and
    needs only the list to pick from.
  - No photo counts. Immich has no request that counts places.
- **Camera and tag names fail rather than guess.** "iphone" matches several models; the search
  refuses and names them, as with people and places. Tags match a full path first, then a last
  part if only one tag ends in it.
- **`tag.read` is created but not required.** Sign-in creates keys with it. A key without it (a
  0.3 connection, or a pasted key) keeps working for everything else and gets a message on the
  tag filters that says to sign in again.
- **`list_tags` counts photos, and finds the tags no photo uses** (#21), in one call instead of a
  search per tag.
  - *One `GET /timeline/buckets?tagId=` per tag, summed.* Immich 3.4 has no request that counts
    several tags. This one needs only `asset.read` and `tag.read`; `POST /search/statistics` is as
    exact but needs `asset.statistics`, and #21 rules out a new permission. It counts what the
    searches find by default: the timeline, nested tags included, no archived, hidden or locked items.
  - *Trashed photos are not counted*, as #21 asks, and the searches leave them out too.
  - *Counted when asked for, or when `name` narrows the list.* A plain `list_tags` is how a model
    looks up names and stays one cached request; counting 200 tags costs 200 more. The counts are
    not cached: they are asked for right after retagging.
  - *Four requests at a time*, because Immich shares ten database connections among everyone.
  - *Unknown is never zero.* A tag that was not counted has no `photoCount`, is never listed as
    unused, and `countNote` says how many there are. A count that takes five seconds is given up
    together with its quarter of the work, and all counting ends after 25 seconds, or after one
    when nobody asked for counts and only `name` was given. Names come back
    whatever happens; `unusedOnly` fails if nothing could be counted. Accepted: a request given
    up on runs until `IMMICH_TIMEOUT_MS`, at most four per call.
  - *A tag deleted since the list was cached is left out*: Immich answers that it is not found.

- **Still three search tools, not one with a search-type option.** Immich's search bar has one
  text box, so it needs a selector, and its placeholder changes with the selection. A tool has no
  such constraint, and a `mode` argument would make one field mean a description, a file name, a
  folder or printed text depending on another; arguments that only exist for some modes (paging,
  sort, attaching OCR lines) cannot be expressed in a schema clients handle reliably. Each tool's
  description does the job of the placeholder: it says when to use it and when a sibling fits
  better. Worth trying later, once checked against a real server: one tool whose `query`, `text`,
  `fileName`, `path` and `description` are all optional and combine, since Immich's context
  search takes the same filter object.

- **One load per name list, however many callers need it.** The album, tag, place and camera lists
  are cached for five minutes, and while one is loading everyone who needs it waits for that
  request: a search with ten tags reads the tag list once, not ten times. What that saves is
  mostly Immich's work; with a small library and a fast server the caller sees little difference.
  A failed load is not cached.
- **One lost request must not fail everyone sharing it.** When a shared request fails, the callers
  that were waiting share another, and go on doing so for half a second if that is lost too. When
  it has not answered after two seconds, they share a second one and take whichever answers first.
  The caller that started a lost request gets its error, as it always did. So a caller starts at
  most one request, there are never more than without sharing, and retries go one at a time. A
  rejected key or missing permission is not asked about again. Accepted: when the shared request
  hangs the others wait those two seconds, in an outage an error can come up to two seconds later,
  and if the second request hangs too, everyone waiting times out.

### Rejected

- **Serving an expired list while a new one loads.** It would hide the reload, but a search would
  then miss an album or tag created since, long after the five minutes the cache promises.
- **`rating` as an exact number.** "My best photos" means at least N; an exact match makes
  "4 or 5 stars" two calls. `unrated` covers the one exact case that matters.
- **A single `list_filter_values` tool with a `kind` argument.** One more enum to route on, and
  the answers have different shapes (people page, cameras come as three lists).

# Design: how many photos match

Immich's search answers carry a `total`, but it is only the size of the page: 25 for a person with
2,000 photos. The tools passed it on as the total count, so "how many photos of Ada are there?" got
a wrong answer, or a hundred photos at a time paged through to count them.

## Decisions

- **`total` comes from `POST /search/statistics`**, which takes the same `filter`. On a 3.4.2 server
  with 150,000 assets it equalled the fully paged result for each of the filters the tools send.
- **Counted beside the search, not after it.** A count reads every match and a page does not, so the
  count is often the slower of the two (25 against 10 ms unfiltered, 100 to 450 against 10 for a
  file extension, there). When the first page has no next one, its own size is the total and the
  count is not waited for.
- **The search never depends on the count.** Whatever goes wrong with it, the photos go out, at most
  a second later. After a count that slow, searches do without one for a minute, so a struggling
  database delays one search and not each of them. `total` then holds the fewest matches the page proves, and `totalNote` says that
  it is not the total and why. `total` stays a required number because clients cache the output
  schema, and a sentence beside it is harder to skip than a flag.
- **`asset.statistics` is created but not required**, like `tag.read`. It only reads counts. An
  older connection keeps working, with the note saying that signing in again fixes it. The refusal
  is remembered for five minutes, not for good: a key can be given the permission in Immich.

### Rejected

- **A count tool, or a `countOnly` argument.** `limit: 1` answers the same question, and the
  description says so.
- **`total: null` or leaving it out** when it is unknown: invalid under the schema clients hold.
- **A total for `search_photos`.** Context search ranks everything; nothing "matches".

# Design: sign-in for a household (0.2)

## Goal

Run one server next to Immich for the whole family. Each person adds the URL to their MCP client,
signs in once, and their agent sees what their own Immich account sees.

## The constraint

Immich's API accepts an API key or its own session token, never an OAuth token, and Immich is an
OIDC client, not a provider. So OAuth can only answer "who is calling"; an Immich API key per
person still has to answer "what may they see". The server is therefore its own OAuth 2.1
authorization server, and signing in means giving it a key.

## Decisions

- **Email and password, used once; paste a key as the alternative.** The first version only
  accepted a pasted key, so the server never saw a password. In use that was too hard: leave the
  page, find API Keys in Immich's settings, tick the permissions one by one out of 170, paste. So the page
  now takes the Immich email and password, and `immichLogin.ts` signs in, creates the key with
  only the read permissions the tools use, and signs out. The password exists in memory for that one call.
  What the client holds is unchanged: the sealed key.
  - The key is named for the app and its registration (`Immich MCP (Claude · a1b2c3)`). A sign-in
    creates the new key first and only then removes the key of exactly that name, so a failed
    sign-in never costs a working connection, and no other registration's key is ever removed:
    not the same app on a second computer, and not a stranger's client that calls itself
    "Claude". A client that registers afresh every time leaves keys behind; those are removed
    once they are older than a sign-in can last (a year). Ages are compared as instants, not as
    text, since Immich's timestamp format need not match ours; a key whose age does not parse is
    kept. The app's name in the key is cut at 40 characters, counted by code point so a letter
    outside the BMP is never split (the registered name, cut at 80, likewise). Accepted: an app
    whose name has such letters in its first 40 characters gets a differently cut key name after
    this change, so its keys from before are neither replaced nor expired by the server and must
    be deleted in Immich by hand.
  - One connection per registration, on purpose (#16). A registration can sign in more than once
    (a second device, a reconnect from another browser), and the later sign-in replaces the
    earlier key, so the earlier connection fails at its next hourly refresh. A random suffix per
    sign-in would keep both, but every reconnect would then leave a key behind until the yearly
    cleanup, and it only matters when the same person signs in twice through one registration.
    The sign-in page says that signing in again replaces the earlier connection *if the app
    reuses it*, and that deleting the key in Immich is the sure way to cut off a device: an app
    that registers afresh gets a new key and leaves the old one in place.
    "Same registration" is strict: this server only accepts client ids it sealed itself (no
    client-id metadata URLs), and each seal has a random IV, so two agents, or two instances of
    one agent with the same name and callback, that register separately always get separate keys.
    Only a client that copies another's stored registration shares one.
  - Each sign-in logs one line when it issues the code: the app's name (JSON-quoted, with
    everything outside printable ASCII escaped, so a name cannot forge or hide a log line), the
    registration's six-character id (base64url; the same six characters end the key's name in
    Immich) and the host it returns to. Never the email, the client id itself, a key or a token.
    Registration is not logged: it needs no sign-in and has no rate limit, so anyone could fill
    the log with it.
  - Immich sees every attempt as coming from this server and cannot throttle guesses per caller,
    so attempts are counted per account here (five wrong in 15 minutes), on top of the
    per-address budget. An attempt counts from the moment it is sent, not when Immich answers,
    or a burst of simultaneous guesses would all pass the check together. It holds back this
    form only, never Immich's own login. The cost, accepted: anyone who knows an email address
    can keep that account waiting on this form. Pasting a key is not affected.
  - The caller's address is passed to Immich as `X-Forwarded-For`, so Immich's log of failed
    logins names the caller if Immich is set to trust this server as a proxy.
  - The Immich side of a password sign-in (login, creating the key, clearing old keys) runs
    against one deadline on top of the per-request timeout: the larger of 20 seconds and
    `IMMICH_TIMEOUT_MS`, so 30 seconds by default. A slow Immich then cannot hold a sign-in, and
    the attempt it counts against the account, open for minutes. The key check that follows, and
    the logout, are outside it. The key being replaced is always removed; expired leftovers, at
    most ten per sign-in. The Immich session is closed when the key work is done, with one retry,
    each on a fresh per-request timer so it still runs after the deadline has passed; a 401
    there means it is already closed. Something can still outlive the request: a session, when
    the login is given up on after Immich opened it (nobody holds its token) or both logouts
    fail; or an unused key, when creating it is given up on after Immich made it (the next
    sign-in from that registration replaces it). Each logs one warning, with no email, token or
    key, so it shows in the container log.
  - Pasting a key remains for accounts without a password, and
    `IMMICH_MCP_PASSWORD_SIGN_IN=false` removes the password form for an operator who does not
    want the server to touch passwords.
  - The cost: a second page where the family types their Immich password. The page's warning,
    the redirect allowlist and the reverse proxy's rate limit are what stand against that.
- **Read-only keys only.** A key is accepted when Immich reports the four permissions the tools
  need and nothing outside a short list of photo-library reads (statistics, faces, map, memories,
  stacks, tags, timeline). A full-access key is refused, and so is one that can read sessions,
  API keys or shared links, so the worst a leaked token can do is read photos. Where the operator
  turned upkeep on, the permissions of those tools are accepted too, and nothing else.
- **Stateless: sealed tokens, no database.** A client id is its registration, and a token is the
  API key plus an expiry, each sealed with AES-256-GCM under a key derived per purpose from
  `IMMICH_MCP_SECRET`. No volume, nothing to back up, and open registration cannot fill a table.
  Only authorization codes live in memory (60 seconds, single use). The trade: no revocation
  list and no refresh-token reuse detection. Deleting the key in Immich is the revocation; the
  refresh, hourly, asks Immich whether the key still stands and ends the session when it does not.
  An unreachable Immich is not treated as a verdict. Photo calls stop at once, since Immich
  rejects the key; only names cached in the last five minutes outlive it. A sign-in also ends
  after a year whatever happens, so a stolen refresh token cannot be renewed forever.
- **The secret is as sensitive as every key.** Whoever has `IMMICH_MCP_SECRET` and a token can
  open the token. Anyone with a token can also test guesses of the secret offline, so startup
  refuses a short or repetitive one.
- **Redirect URIs on an allowlist.** Registration is open (clients register themselves), but only
  for Claude's callbacks, loopback, and configured extras. With arbitrary redirects, anyone could
  register a client and send a family member a link to the genuine sign-in page, then collect the
  code. The page shows where it returns, and the client's name only as what the app calls itself,
  since anyone can register any name.
- **What the allowlist cannot stop.** Someone can start connecting in their own Claude account
  and send the resulting link to a family member; the page is genuine and returns to Claude. The
  client's `state` check is the defence against that, and it is the client's, not ours. The page
  therefore says to continue only if you started this yourself, just now.
- **Key checks are budgeted per address and in total.** Each one calls Immich. Behind the reverse
  proxy the caller's address is the last `X-Forwarded-For` entry, so one address cannot use up
  the budget for everyone; text that is not key-shaped is refused without a call. The reverse
  proxy should rate-limit `/authorize`, `/token` and `/register` as well.
- **One library per key.** `PhotoLibrary` caches album and place names; shared between callers it
  would resolve one person's album names for another. `LibraryPool` keys libraries by a hash of
  the API key, and a 2025-era session answers only the caller that opened it.
- **Names are folded once per loaded list.** Folding is most of what a name lookup costs, and it
  runs on the one thread every caller shares: with 10,000 albums, 20,000 tags and 10,000 places, a
  search with seven names took about 140 ms of it, now about 6. The folded names and the display
  order hang off the cached array itself (a `WeakMap`), so a reloaded list can never be answered
  from old names and there is no second expiry. They cost about half as much memory again as the
  lists, 2 to 3 MB for a caller with a library that size and under 0.1 MB for an ordinary one.
  Rejected: a shortcut in `fold` for plain ASCII, which only helps the first call after a reload.
- **Its own hostname, no path.** Discovery documents live at the origin's root; under a path on
  Immich's hostname they would need routes carved out of Immich's own URL space.
- **A session in use is not closed to make room.** A caller keeps twenty 2025-era sessions, but only
  ones unused for two minutes are closed to get back to that. Some clients open a session per call,
  and closing the oldest failed calls that were running or about to start. Skipping only sessions
  with a call running is not enough: a new one is idle until its first call. A hundred is the most
  a caller holds; five callers with a hundred each peaked at 130 MB of the container's 256.
- **Hand-written authorization server.** `@modelcontextprotocol/server` 2.x ships the
  resource-server half (`requireBearerAuth`, used here) but no authorization server. The routes
  are small because nothing is stored.

### Rejected

- **Paste-a-key as the only way in.** Shipped in 0.2.0 and kept as the alternative; as the only
  option it asked too much of the people this is for.
- **Passkey sign-in on this page.** Passkeys are bound to Immich's own hostname, so this server
  cannot run the ceremony.
- **SQLite for clients, codes and tokens.** Needed only for revocation, which Immich already has.
- **An identity provider in front of `/mcp`** (forward auth). MCP clients call from their own
  servers and cannot complete an interactive login per request.

## Later

A second factor. The password form goes straight to Immich's password login, so it bypasses any
second factor put in front of Immich's web login later. When that day comes, either turn the
form off (`IMMICH_MCP_PASSWORD_SIGN_IN=false`) or put the identity provider in front of this
page as a step before it.

# Design: event-stream headers leave at once

Node keeps response headers back until the first body write. A 2025-era client's `GET /mcp` stream
is idle until its first keep-alive, so the client saw no response at all for 15 seconds.
`writeWebResponse` now flushes the headers of `text/event-stream` replies.

- **Event streams only.** JSON replies, which is what 2026-07-28 calls get, still send headers and
  first chunk in one write. 2025-era POST replies are event streams too: they cost one or two extra
  small writes, with no measurable change in total time.
- **What it does not do.** Calls are not faster. The TypeScript and Python SDK clients open this
  stream in the background and wait up to 300 seconds for it. It matters to a client or proxy with
  a header timeout under 15 seconds, and to anyone reading a proxy log or `curl` output.
- **Upstream needs the same line.** `http.ts` is vendored from pim-core.

# Design: how the server identifies itself

`serverInfo` carries every field MCP's `Implementation` defines: `name`, `title`, `version`,
`description`, `websiteUrl` (the repository) and `icons`, so connector lists and app pickers can
show more than a bare name.

## Decisions

- **Icons as `data:` URIs.** Two PNGs (48 and 256 px, about 7 KB together once base64-encoded)
  from `assets/`, read once at startup and sent inside `serverInfo`. They reach stdio and HTTP
  clients alike, need no public URL, and leave the vendored transport untouched. The spec requires
  clients to support PNG, so no SVG is sent; `assets/icon.png` (512 px) is the source the two
  sizes are made from.

### Rejected

- **Serving `/icon.png` over HTTP.** It needs a route in the vendored `http.ts` (drifting from
  pim-core) and a public URL setting, and stdio clients would get no icon.

# Design: when a side lookup fails

`search_photo_text` reads the OCR lines of every hit, and `get_photo` the albums and the text,
next to the answer itself. One of up to 50 such lookups hanging used to fail a finished search
after 30 s, and one dropped connection or 500 failed it at once.

## Decisions

- **A passing failure is named, not hidden.** After a timeout, a dropped connection, a 5xx or a
  429 the answer goes out with `unavailable: ["matchedText"]` (or `"albums"`, `"text"`), and
  `matchedText` or `text` is absent. `albums` stays, empty: the schema has always required it, and
  a client may check results against a copy it cached. A rejected key, a missing permission or
  anything unexpected still fails the call.
- **Stuck means slower than the others, not slow.** A lookup is given up after 3 s, but only if
  others were answered meanwhile, it has taken three times as long as the slowest of them, and at
  most 4 of the 8 at a time are waiting. So an Immich that takes 3.5 s for each of 50 lookups, or
  stalls for some seconds halfway, still delivers every line, as before. When most are stuck they
  keep the whole request timeout (30 s), and then the answer goes out without them.
- **Given up is not aborted.** The request runs into its own timeout, as it always did.
- **One retry, only for a dropped connection,** and only for these lookups and the search POSTs,
  which read. Not after a timeout, which would double the wait, and not in sign-in, which creates
  keys.

### Rejected

- **A time limit for all lookups together,** or a fixed one for each. Either drops lines that a
  slow but healthy Immich would have delivered.
- **More lookups at once.** Immich has a pool of 10 database connections; 8 is already most of it.

# Design: upkeep tools, starting with the trash

Going through a month of photos with an agent ends in a list of what to delete, which the user then
had to find and select again in Immich. Upkeep tools change the library. They are opt-in;
`trash_photos` and `restore_photos` are the first two.

## Decisions

- **Two switches, both off.** The operator turns upkeep on (`IMMICH_MCP_UPKEEP=true`), and the
  caller's key must hold the permission. The key alone could have decided, but a server running on
  a full-access `IMMICH_API_KEY` would then have gained a delete tool just by being upgraded. With
  the first switch off nothing changes: the same tools, the same keys refused, the same page.
- **The tools follow the key.** With sign-in, its permissions are read when signing in and at every
  hourly refresh, and travel inside the sealed token, so no request costs an extra call to Immich.
  With the server's own key they are read when an app connects, and stand for five minutes. When
  Immich does not answer, the last answer stands, and before the first one the server is read-only.
  An app that keeps one connection open (stdio, or a 2025-era session) keeps the list it got at the
  start, and Immich refuses what the key may no longer do. Only where
  upkeep is on, `tools/list` is cached per caller and for five minutes instead of an hour.
- **Only to the trash.** `asset.delete` is the one permission for trashing, for deleting for good and
  for emptying the trash. The client has no call for the last two, and the tests check that none is
  ever sent. With the trash off, or kept for 0 days, Immich deletes what is in it the next night, so
  `trash_photos` asks for those settings first and refuses.
- **One question for the whole batch.** A tidy-up is hundreds of photos, and a question for each
  would be clicked through unread. This server words it from what Immich says about the photos, not
  from what the model claims: how many photos and videos, from when to when, how many favorites, and
  how long they can be restored. No file name or other text from the library is in it, since that
  could be written to mislead. Restoring asks nothing, since it only undoes.
- **A yes is for that question only.** The photos are looked up again when the answer arrives. If the
  question or the photos would now be different (some were taken back out of the trash, an admin
  shortened how long it is kept), the user is asked again.
- **A lost answer is not a no.** When Immich does not answer the change itself, the error says it may
  have gone through. Calling again is safe, and says where the photos are.
- **One wrong id does not spoil the batch.** Immich refuses a whole request over one id that is
  unknown or someone else's. So the ids are looked up first, and those that cannot move come back
  under `skipped` with the reason. A photo already in the trash is left alone: trashing it again
  would restart its days.
- **Partners' photos.** The searches find them, but only their owner can trash them, and a key does
  not say whose it is without one more permission. So there is one request per owner, and Immich
  refuses the ones that are not the caller's. The question says so when a batch has several owners.
  When all of it is one partner's it cannot tell, and only the result says that nothing moved.
- **What it cannot see: stacks.** Trashing the top photo of a stack takes the whole stack off the
  timeline until that photo is restored or deleted for good, and Immich's search does not say that a
  photo is in one.

### Rejected

- **Deleting for good, or emptying the trash.** Nothing brings those back, and both are two clicks
  in Immich.
- **Filters instead of ids** ("everything from May"). The agent could then trash photos that nobody
  looked at.
- **Trusting the client's own approval prompt.** Many offer "always allow", and it shows a list of
  ids, not what they are.
