/** The two HTML pages a person sees while connecting: the sign-in form and an error. */

export const REQUIRED_PERMISSIONS = ["asset.read", "asset.view", "person.read", "album.read"];

/**
 * What a key gets when this server creates it: the required permissions plus
 * `tag.read`, which only the tag filters need, and `asset.statistics`, which
 * only counts what a search matches. Neither is required of a pasted key, so
 * connections made before they were asked for keep working.
 */
export const CREATED_PERMISSIONS = [...REQUIRED_PERMISSIONS, "tag.read", "asset.statistics"];

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // Not "no-referrer": that makes the browser send "Origin: null" with the form, hiding that
  // it came from this page. The page's URL still never leaves this site.
  "referrer-policy": "same-origin",
};

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string,
  );
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 24px 16px; }
  main { max-width: 34rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
  ol { padding-left: 1.25rem; } li { margin: .4rem 0; }
  code { font: .9em ui-monospace, monospace; white-space: nowrap; }
  label { display: block; font-weight: 600; margin: 1.25rem 0 .35rem; }
  input { box-sizing: border-box; width: 100%; padding: .6rem; font: inherit; }
  button { margin-top: 1rem; padding: .6rem 1.2rem; font: inherit; font-weight: 600; cursor: pointer; }
  .warn { border-left: 4px solid #b26a00; padding: .5rem .75rem; margin: 1rem 0; }
  .error { border-left: 4px solid #c62828; padding: .5rem .75rem; margin: 1rem 0; }
  .choice { font-weight: 400; } .choice input { width: auto; margin: 0 .5rem 0 0; }
  details { margin-top: 1.5rem; } summary { cursor: pointer; font-weight: 600; }
  .note { opacity: .75; font-size: .9rem; margin-top: 1.5rem; }
`;

function page(title: string, body: string, status: number): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
  return new Response(html, { status, headers: HEADERS });
}

export interface SignInPage {
  /** What the client called itself when it registered. Untrusted text. */
  clientName: string;
  /** Where the browser goes after connecting. */
  redirectUri: string;
  /** The Immich origin people open in a browser. */
  immichUrl: string;
  /** The sealed authorization request, posted back with the form. */
  request: string;
  /** Offer the email-and-password form; otherwise only an API key can be pasted. */
  passwordSignIn: boolean;
  /** The permissions to change the library a person may give, none where that is off. */
  upkeep: { permissions: readonly string[]; chosen: boolean };
  /** The email to put back in the form after a failed attempt. Never the password. */
  email?: string;
  error?: string;
  status?: number;
}

export function signInPage(view: SignInPage): Response {
  const target = new URL(view.redirectUri);
  const returnsTo =
    target.protocol === "http:" ? "an app on this computer" : escapeHtml(target.host);
  const code = (names: readonly string[]) => names.map((p) => `<code>${p}</code>`).join(", ");
  const permissions = code(REQUIRED_PERMISSIONS);
  const offersUpkeep = view.upkeep.permissions.length > 0;
  const upkeep = code(view.upkeep.permissions);
  const keysUrl = escapeHtml(`${view.immichUrl}/user-settings?isOpen=api-keys`);
  const error = view.error ? `<p class="error" role="alert">${escapeHtml(view.error)}</p>` : "";
  const request = `<input type="hidden" name="request" value="${escapeHtml(view.request)}">`;

  const keyForm = `<ol>
<li>Open <a href="${keysUrl}" target="_blank" rel="noopener noreferrer">Immich &rarr; Account Settings &rarr; API Keys</a>
and sign in as usual.</li>
<li>Create a key with only these permissions: ${permissions}, plus <code>tag.read</code>
to search by tag and <code>asset.statistics</code> to count how many photos match.${
    offersUpkeep ? `\nAdd ${upkeep} only if this app may also move photos to the trash.` : ""
  }</li>
<li>Paste the key below.</li>
</ol>
<form method="post" action="/authorize">
${request}
<input type="hidden" name="method" value="key">
<label for="api_key">Immich API key</label>
<input id="api_key" name="api_key" type="password" required autocomplete="off" spellcheck="false">
<button type="submit">Connect with this key</button>
</form>`;

  // Off unless ticked. It says what the permission allows, which is more than this server does.
  const upkeepChoice = `<label class="choice"><input type="checkbox" name="upkeep" value="on"${
    view.upkeep.chosen ? " checked" : ""
  }>Also let this app move photos to the trash</label>
<p class="note">Leave this off unless you want it: an app can be misled by text it reads in a photo.
What is in the trash can be restored until Immich deletes it. Immich has no permission for the trash
alone, so the key (${upkeep}) could also delete for good; this server never does.</p>
`;

  const passwordForm = `<form method="post" action="/authorize">
${request}
<input type="hidden" name="method" value="password">
<label for="email">Immich email</label>
<input id="email" name="email" type="email" required autocomplete="username" autocapitalize="none"
 spellcheck="false" value="${escapeHtml(view.email ?? "")}">
<label for="password">Immich password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
${offersUpkeep ? upkeepChoice : ""}<button type="submit">Sign in and connect</button>
</form>
<p class="note">Your password is sent to Immich once, to create a ${
    offersUpkeep
      ? "key for this app, read-only unless you tick the box"
      : "read-only key for this app"
  }. It is
not stored. To disconnect later, delete that key in Immich (Account Settings, API Keys).</p>
<p class="note">Connected from ${escapeHtml(view.clientName)} before? If it reuses that connection,
signing in again replaces it, and another device using it will ask you to sign in again. To cut
off an old device for certain, delete its key in Immich.</p>
<details>
<summary>Use an API key instead</summary>
${keyForm}
</details>`;

  return page(
    "Connect your Immich photos",
    `<h1>Connect your Immich photos</h1>
<p>An app that calls itself <strong>${escapeHtml(view.clientName)}</strong> is asking to search and
view your photos. After you connect, you return to ${returnsTo}.</p>
<p class="warn"><strong>Only continue if you started this yourself, just now, in your own app.</strong>
If someone sent you a link to this page, close it: connecting would give them your photos.</p>
${error}
${
  view.passwordSignIn
    ? passwordForm
    : `${keyForm}
<p class="note">${
        offersUpkeep ? `Without ${upkeep} the key can only read.` : "The key can only read."
      } To disconnect later, delete it in Immich.</p>`
}`,
    view.status ?? 200,
  );
}

export function errorPage(message: string, status = 400): Response {
  return page(
    "Could not connect",
    `<h1>Could not connect</h1><p>${escapeHtml(message)}</p>`,
    status,
  );
}
