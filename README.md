# jupyterlite-persist

Let JupyterLite users keep their work in browser storage, a local folder, Google Drive, GitHub, Exosphere Workspace or Jetstream, with each deployment choosing which options to show. No server needed.

A student opens the site and works as usual: their work is saved in the browser. A small control in the top bar shows where work is saved. Clicking it lets them pick somewhere that lasts, such as a folder on their computer or an online account, so their work opens on any device.

## Storage options

| `id` | Where work goes | Needs |
|---|---|---|
| `github` | A private repository the student picks in their GitHub account | A GitHub App and a small relay that you set up ([below](#github)) |
| `google-drive` | A `<folder>` folder in the student's Google Drive | An OAuth client ID that you create ([below](#google-drive)) |
| `local-folder` | A folder the student picks on their computer | Chrome or Edge on a computer |
| `exosphere` | `~/<folder>` in the student's [Exosphere Workspace](https://ws.exosphere.app) files | A free Exosphere Workspace account |
| `jetstream` | `~/<folder>` in the student's [js2.cloud](https://js2.cloud) files | An ACCESS account with a Jetstream2 allocation |

Browser storage is always available and is what students start with.

## Configuration

Add a `persist` section to `jupyter-config-data` in your site's `jupyter-lite.json`. Only the options you list are shown, in that order.

```json
{
  "jupyter-lite-schema-version": 0,
  "jupyter-config-data": {
    "persist": {
      "backends": ["github", "google-drive", "local-folder"],
      "folder": "Data8",
      "github": {
        "clientId": "Iv23li...",
        "appSlug": "data8-saver",
        "relay": "https://jupyterlite-persist-github.example.workers.dev"
      },
      "google-drive": {
        "clientId": "1234567890-abc.apps.googleusercontent.com"
      }
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `backends` | `[]` | Options to show. `[]` shows no control. `"all"` shows every built-in option that is configured. |
| `folder` | `"JupyterLite"` | Folder name used in online accounts. |
| `copyCourse` | `false` | Adds “Copy whole course” for students saving to a folder. Best for courses whose files no longer change: copied files don't get later course fixes. |
| `privacy` | none | Link to your privacy policy, shown at the bottom of the save-location chooser. Google requires one for Drive. |
| `startWaitMs` | `8000` | How long the page waits, on load, to reconnect a returning student before showing browser storage. |
| `github.repo` | `"<folder>-work"` | Repository name suggested when a student creates one. |
| `github.template` | none | `owner/name` of a template repository to create from. |

Client IDs are public and belong in this file. Secrets never do.

Any Puter-based service can be added under its own id by giving its addresses:

```json
"persist": {
  "backends": ["myschool"],
  "myschool": {
    "label": "My School Workspace",
    "description": "Your school files.",
    "guiOrigin": "https://workspace.example.edu",
    "apiOrigin": "https://api.workspace.example.edu",
    "puterJs": "https://js.workspace.example.edu/v2/"
  }
}
```

## Google Drive

The site asks Google for the `drive.file` permission only: it can see and change the files it creates and nothing else in the student's Drive. Sign-in tokens last about an hour, stay in the browser tab, and are never stored on a server.

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Google Drive API**.
2. Under **Google Auth platform**, set it up as **External**. Under **Data Access**, add only `https://www.googleapis.com/auth/drive.file`.
3. Under **Clients**, create a **Web application** client. Add your site's origin (for example `https://you.github.io`, with no path) to **Authorized JavaScript origins**. Leave redirect URIs empty.
4. Put the client ID in `jupyter-lite.json`. The client secret is not used.

While the app is in **Testing**, only listed test users (up to 100) can sign in, and their access lasts 7 days. Publishing an app that only uses `drive.file` does not need Google's review. Schools that restrict Google Workspace apps may need to allow the client ID.

## GitHub

Students create a private repository (or use one they have), install your GitHub App on that repository only, and sign in. The app asks for **Contents: read and write** and nothing else, so the site can't reach any other repository. Each save is a commit.

GitHub won't let a web page finish sign-in on its own, so a tiny stateless relay holds the app's client secret and swaps the sign-in code for a token. It is in [`relay/github`](relay/github) and runs on a free Cloudflare Workers account.

### The GitHub App

Create it under **Settings → Developer settings → GitHub Apps → New GitHub App**:

- **Callback URL** and **Setup URL**: `<your site>/extensions/jupyterlite-persist/static/github-callback.html`, for example `https://you.github.io/course/extensions/jupyterlite-persist/static/github-callback.html`. Turn wildcard matching off.
- **Expire user authorization tokens**: on. **Request user authorization during installation**, **device flow** and the **webhook**: off.
- **Repository permissions → Contents**: read and write. Everything else: no access.
- **Where can this GitHub App be installed**: any account.

Put the app's **client ID** (not the numeric app ID) and its **slug** (the last part of `github.com/apps/<slug>`) in `jupyter-lite.json`. Generate a client secret for the relay only.

### The relay

```bash
cd relay/github
npm install
cp .dev.vars.example .dev.vars   # fill in the client ID and secret; never commit it
npm run dev                      # http://localhost:8787
```

To deploy, set `GITHUB_CLIENT_ID`, `ALLOWED_ORIGINS` (your site's origin) and `ALLOWED_REDIRECTS` (the callback URL) in `wrangler.jsonc`, then:

```bash
npx wrangler secret put GITHUB_CLIENT_SECRET
npm run deploy
```

The relay only answers your site's origin, only accepts the registered callback URL, requires a PKCE verifier, never returns refresh tokens, and keeps no logs.

## How it works

- Course files are never copied. The student's storage holds only files they create or edit, and unedited course files are read from the site. A fix to a course file reaches every student who has not edited that file.
- Course files can't be deleted. Deleting a student's edited copy brings back the course version.
- When the course changes a notebook a student has edited, they're told on their next visit. “Get update” applies the change to every cell they haven't edited and keeps their answers. If the course changed a cell they edited, or the file isn't a notebook, the new version is saved next to theirs as `hw03 (course update).ipynb` instead, and later updates reuse that copy while it's unedited.
- On connection, files the student changed in browser storage are copied over. Nothing is overwritten: if the online copy exists too and its contents differ, the browser version is saved next to it as `name (from this browser).ext`. If another account has used this browser before, the student is asked before anything is copied.
- If an online service can't be reached, or a sign-in expires, saves go to browser storage and are sent when it is back. If the file changed elsewhere in the meantime, the queued version is saved as `name (offline copy).ext` instead.
- Shared computers: choosing “This browser” signs out. It sends waiting changes first, removes that account's checkpoints from the browser and forgets the account. Offline copies are removed from browser storage once they are sent, and a waiting change is not sent if the browser copy changed after it was queued. A returning visit names the account it is saving to, with a “Not you? Sign out” button, and a new tab asks Google or GitHub which account to use instead of pre-filling the last one.
- Each storage option implements a small file-store interface (`list`, `stat`, `read`, `write`, `mkdir`, `remove`, `move`) in `src/backends/`. `src/store-drive.ts` turns any file store into a JupyterLab drive.

## Requirements

JupyterLite 0.9 (JupyterLab 4.7).

## Development

Build with node 24 or newer and a Python environment that has `jupyter-builder`:

```bash
npm install
npm run build
npm test
```

The built extension is in `jupyterlite_persist/labextension`. To try it in a JupyterLite site without publishing, point the site's build at the folder that contains it:

```bash
jupyter lite build --FederatedExtensionAddon.extra_labextensions_path=../jupyterlite-persist/jupyterlite_persist
```

## Logos

The Exosphere, Jetstream, Google Drive and GitHub logos in `style/icons/` belong to their owners and are used only to label sign-in options for those services. Exosphere Workspace is a modified version of [Puter](https://github.com/HeyPuter/puter).

## License

MIT
