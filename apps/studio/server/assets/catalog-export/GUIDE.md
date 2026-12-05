# Publish your templates to Camunda Hub with GitHub

This ZIP was made by Orkest AI Studio. It holds your connector template(s) and the two GitHub workflow files that send them to your
organization's Camunda Hub catalog. You set it up once; after that, a change to a template reaches the catalog by itself.

**Nothing in this ZIP is secret.** Your Camunda Client ID and Client secret are never in it. You add them to GitHub yourself (step 4).

## What is in this ZIP

| Path | What it is |
|------|------------|
| `templates/<template id>/<template id>.json` | The connector template |
| `templates/<template id>/README.md` | Its README. The text at the top (between the `---` lines) tells Hub which file is the template |
| `.github/workflows/sync-catalog.yml` | Sends the templates to Camunda Hub when something changes on the `main` branch |
| `.github/workflows/check-versions.yml` | Checks a pull request: a changed template needs a higher `version` |
| `GUIDE.md` | This guide |

## Before you start: do you already have a catalog repository?

If your organization already uses Camunda's own `catalog-template` repository (it has a `scripts/sync-catalog.sh`), **do not use the two
workflow files here**. Copy only the template folder from `templates/` into that repository, as a folder next to the others, and let
its own workflow publish it. Then skip to "Updating a template" below.

Otherwise, follow the steps.

## Step 1: Create a GitHub account and a repository

1. Go to <https://github.com> and sign up (or sign in).
2. Click **New repository**. Give it a name such as `camunda-catalog`. Choose **Private** unless you want the templates public.
3. Click **Create repository**.

## Step 2: Put the files in the repository

1. Unzip this file on your computer.
2. In the new repository click **Add file > Upload files**.
3. Drag in the **contents** of the unzipped folder: the `templates` folder, the `.github` folder and `GUIDE.md`.
   Keep the folder names exactly as they are. If your file manager hides the `.github` folder, turn on "show hidden files".
4. Click **Commit changes** and keep **Commit directly to the main branch**.

## Step 3: Create a Camunda API client

1. Open Camunda Hub and go to **Organization > Administration API** (the page with "Client credentials").
2. Click **Create new credentials**. Give it a name such as `github-catalog`.
3. Under **Hub Scopes** tick **Get**, **Create** and **Update**. Tick **Delete** only if you want to be able to take a template down.
4. Create it, and copy the **Client ID** and the **Client secret** now. **The secret is shown only once.**

## Step 4: Give GitHub the Client ID and Client secret

1. In your repository open **Settings > Secrets and variables > Actions**.
2. Under **Repository secrets** click **New repository secret** and add these two. The names must match exactly:

| Name | Value |
|------|-------|
| `CAMUNDA_CONSOLE_CLIENT_ID` | the Client ID |
| `CAMUNDA_CONSOLE_CLIENT_SECRET` | the Client secret |

3. You do not need anything else for Camunda SaaS. These optional **repository variables** (the Variables tab next to Secrets) change the defaults:

| Name | Default | When to change it |
|------|---------|-------------------|
| `CAMUNDA_OAUTH_URL` | `https://login.cloud.camunda.io/oauth/token` | Only for a different Camunda environment |
| `CAMUNDA_CONSOLE_OAUTH_AUDIENCE` | `api.cloud.camunda.io` | Only for a different Camunda environment |
| `CAMUNDA_HUB_BASE_URL` | `https://hub.camunda.io/api/v2` | Only for a different Camunda environment |
| `CATALOG_SOURCE` | `github-catalog` | A name that tells this repository's templates apart from others |

## Step 5: Run it

1. Open the **Actions** tab of your repository.
2. If GitHub asks, click **I understand my workflows, go ahead and enable them**.
3. Click **Sync catalog to Camunda Hub**, then **Run workflow**, then the green **Run workflow** button.
4. When the run turns green, open **Catalog** in Camunda Hub. Your template is there. Press **Refresh** in Orkest AI Studio to see it.

From now on the workflow runs by itself whenever something under `templates/` changes on the `main` branch.

## Updating a template

1. Change the template in Orkest AI Studio (Settings > Connectors > My templates > Edit). Studio raises the version for you.
2. Click **Export (.zip)** again and unzip it.
3. In your repository, replace the template's folder under `templates/` with the new one.
   Do this on a branch and open a **pull request**: the **Check template versions** workflow then checks the version.
4. Merge the pull request. The catalog updates.

**A changed template must have a higher `version` than the one in the catalog.** Camunda Hub refuses it otherwise.

## Important: the catalog is the complete list

Camunda treats each sync as the **complete wanted list** for this source. **A template whose folder is not in `templates/` is taken down from
the catalog.** So:

- Keep every template you want published in `templates/`. In Studio, **Export all (.zip)** gives you all of them at once.
- To take a template down on purpose, delete its folder and merge. (The client needs the **Delete** scope for this.)
- The workflow refuses to run when `templates/` is empty, so an empty folder cannot take the whole catalog down.

## A template does not run anything

A connector template only describes the form a modeler sees. The connector itself (for example a job worker) must be running in **your own
Camunda cluster** before a process that uses it can work. Camunda does not support partner and community connectors.

## If something goes wrong

Open the failed run in the **Actions** tab and read the red message.

| Message | What it means |
|---------|---------------|
| "Add the secrets CAMUNDA_CONSOLE_CLIENT_ID and ..." | A secret is missing or its name is misspelled (step 4) |
| "Camunda did not accept the Client ID and Client secret" | One of the two secrets is wrong. Create new credentials (step 3) and update both secrets |
| Camunda Hub answered 400 | A changed template kept its old version, or a README lost its front matter |
| Camunda Hub answered 401 or 403 | The client does not have the **Create** and **Update** Hub scopes (step 3) |
| "templates/ holds no template" | The folder is empty. Add the templates back |

## Keep the credentials safe

- Never write the Client ID or Client secret in a file, an issue or a pull request. Only in GitHub **Secrets**.
- If a secret may have leaked, delete the credentials in Camunda Hub, create new ones, and update both secrets.
