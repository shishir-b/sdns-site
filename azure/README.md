# Azure deployment

The site is split into a static frontend and a serverless API. The frontend is in `static/`; the Node.js Azure Functions API and its tests are in `api/`. Azure Table Storage replaces Google Sheets. Razorpay remains the payment provider. No paid app server or provisioned SQL database is required.

## Azure resources

1. Create an Azure Storage account and a table named `Registrations`.
2. Create a Function App on the Consumption plan using Node.js 20. Enable its system-assigned managed identity. Give that identity the **Storage Table Data Contributor** role on the Storage account.
3. Configure these Function App settings:
   - `AZURE_TABLE_URL`: `https://<storage-account>.table.core.windows.net/Registrations`
   - `ADMIN_PASSWORD`: the shared admin password. Keep it in Function App settings, never in the frontend or repository.
   - `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`: Razorpay API credentials.
   - `ALLOWED_ORIGINS`: the exact Static Web App origin, for example `https://lemon-pebble-085ebec00.6.azurestaticapps.net` (no trailing slash).
   - Optionally set `MARATHON_AMOUNT_PAISE` (default `10100`) and `CASH_AMOUNT_PAISE` (default `20000`).
4. Create an **Azure Static Web App** on the Free plan, connect this GitHub repository, and select the branch you deploy from. In the build setup, enter:
   - App location: `/azure/static`
   - API location: leave blank (the API is a separate Function App)
   - Output location: leave blank (the static files are already built)
   Azure creates a GitHub Actions workflow. After the first deployment, copy the site's `https://...azurestaticapps.net` URL into the Function App's `ALLOWED_ORIGINS` setting.
5. Set `apiBaseUrl` in `static/config.js` to the Function App origin, for example `https://<function-app>.azurewebsites.net`. Do not add `/api` to that value. Commit and push this change to the selected branch to trigger the Static Web App deployment.
6. Deploy the Functions project from this directory's `api/` folder with Azure Functions Core Tools (`func azure functionapp publish <function-app-name>`).

The Function App also needs its normal `AzureWebJobsStorage` setting for the Functions runtime. It can use the same Storage account. Configure CORS in **both** places: set `ALLOWED_ORIGINS` as a Function App application setting, and in the Function App's **API → CORS** page add the same exact Static Web App origin to the allowed origins, then save and restart the Function App. The Azure Functions host handles CORS preflight requests before the API code runs, so setting only `ALLOWED_ORIGINS` may still leave browser requests blocked. Do not use `*` for the production origin. For local development, set `AZURE_TABLE_SAS_TOKEN` to a short-lived table SAS in local environment settings instead of using managed identity; do not commit local settings or SAS values.

## Admin site

Open `/admin.html` on the Static Web App, sign in with `ADMIN_PASSWORD`, and use the dashboard to search registrations, filter by payment status, export CSV, and mark cash registrations as paid. Unpaid online attempts remain `Pending` in storage so a captured payment can be retried for verification, but are excluded from the admin registrations list and counts; cash registrations remain visible as `Cash Due`. There is no admin token-signing secret: the API checks the shared password for admin requests over HTTPS. The page keeps the password in `sessionStorage` only for the current browser tab; signing out clears it. Use a unique password and do not put it in `config.js`, source control, or a URL.

## Updating and redeploying

Push changes to the branch selected when creating the Static Web App; its GitHub Actions workflow deploys `azure/static/` automatically. Changes under `azure/api/` need a separate `func azure functionapp publish <function-app-name>` deployment. Keep `apiBaseUrl` pointed at the Function App, and keep `ALLOWED_ORIGINS` set to the exact Static Web App URL.

### Deploying the API with GitHub Actions (Flex Consumption)

The repository includes `.github/workflows/deploy-function.yml`, which uses Azure login with GitHub OpenID Connect (OIDC). Flex Consumption does not use Kudu Zip Deploy or publish-profile authentication, so do not use `AZURE_FUNCTIONAPP_PUBLISH_PROFILE`.

1. In Microsoft Entra ID, create an app registration for GitHub deployment. Under **Certificates & secrets → Federated credentials**, add a GitHub Actions credential for this repository and the `master` branch (`shishir-b/sdns-site`).
2. In the Function App's **Access control (IAM)**, grant the app registration's service principal the **Contributor** role scoped to this Function App.
3. In GitHub, add these repository Actions secrets: `AZURE_CLIENT_ID` (app registration's Application/Client ID), `AZURE_TENANT_ID` (Directory/Tenant ID), and `AZURE_SUBSCRIPTION_ID` (the subscription containing the Function App). Never put credentials in the repository.
4. Run **Actions → Deploy Azure Functions API → Run workflow** once. Afterward, pushes to `master` that change `azure/api/` deploy the API automatically.

The workflow requests an OIDC token (`id-token: write`) and deploys with Azure authentication and remote build; it does not need a publish profile. If using a plan other than Flex Consumption, check that plan's supported deployment method before reusing this workflow.

## Validate locally

Run the API unit tests with `node --test azure/api/test.js`. The API uses only Node.js built-ins and the Azure Functions v4 Node.js programming model; it does not require npm packages.
