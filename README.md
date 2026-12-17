# Microsoft Onboarding & Offboarding Automation System (OAS)

A self-hosted automation platform for managing employee onboarding and offboarding workflows integrated with Microsoft Graph, an inventory system (Snipe-IT or the in-house AMS), Zammad ticketing and (optionally) Microsoft Teams notifications. Requests are created from the HR self-service page or the admin dashboard.

**Tech Stack**: Node.js + Express + Microsoft Graph API + Docker

---

## 📋 Table of Contents

- [Features](#features)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Configuration](#configuration)
  - [Microsoft Graph API Setup](#microsoft-graph-api-setup)
  - [Configuration Model](#configuration-model)
  - [Environment Variables](#environment-variables)
  - [Access Roles](#access-roles)
  - [Multi-Tenant Setup](#multi-tenant-setup)
  - [Company Matcher Configuration](#company-matcher-configuration)
- [Running the Application](#running-the-application)
- [Docker Setup](#docker-setup)
- [API Endpoints](#api-endpoints)
- [Integrations](#integrations)
  - [Inventory: Snipe-IT or AMS](#inventory-snipe-it-or-ams)
  - [Zammad Ticketing System](#zammad-ticketing-system)
  - [Equipment Ordering](#equipment-ordering)
  - [PTO Procurement (Workflow IT orders)](#pto-procurement-workflow-it-orders)
- [HR Self-Service Page](#hr-self-service-page)
- [Teams Notifications (Optional)](#teams-notifications-optional)
- [Project Structure](#project-structure)
- [Important Notes](#important-notes)

---

## Features

- **Employee Onboarding**: Automated workflow for new employee setup
- **Employee Offboarding**: Automated workflow for employee offboarding
- **Microsoft Graph Integration**: 
  - Create and manage user accounts in Azure AD
  - Assign licenses
  - Manage group memberships
- **Multi-Tenant Support**: Manage multiple Azure AD tenants/organizations
- **Per-Task Notes**: Free-text internal note field on every onboarding/offboarding task
- **License Status Indicator**: Onboarding tasks show whether the target user already has a Business Premium license (not found / no license / licensed)
- **Inventory Integration** (Snipe-IT or AMS): Automated asset assignment to new employees and check-in on offboarding
- **Zammad Integration**: Automatic ticket creation for IT support tasks
- **Task Management**: Track and manage onboarding/offboarding tasks
- **Web Dashboard**: User-friendly interface for monitoring and managing tasks
- **Progress Dashboard**: HR-friendly read-only onboarding progress page (`/progress`)
- **HR Self-Service Page**: Restricted `/hr` page where HR staff can submit simplified onboarding/offboarding requests without seeing the full admin dashboard
- **Teams Notifications** *(optional)*: Post an @mention notification to a Teams channel via Power Automate whenever an HR-page task is created
- **Settings Management**: Edit access lists, email recipients, integration switches, reminders and the company matcher from the dashboard (stored in `server/db/settings.json`, separate from the secrets in `.env`)

---

## Prerequisites

Before you begin, ensure you have:

- **Node.js**: v18 or higher
- **npm**: Latest version
- **Docker & Docker Compose** (optional, for containerized deployment)
- **Microsoft Azure Tenant**: Access to Azure AD
- **Microsoft Graph API** credentials
- **Snipe-IT or AMS instance** (optional, for asset management)
- **Zammad Instance** (optional, for ticketing)

---

## Installation

### 1. Clone the Repository

```bash
git clone <repository-url>
cd OAS
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Create Environment File

Copy the example environment file:

```bash
cp .env.example .env
```

### 4. Configure the `.env` File

See the [Configuration](#configuration) section below for detailed setup instructions.

---

## Configuration

### Microsoft Graph API Setup

To enable the system to manage users and licenses in Azure AD, you need to create an Azure app registration with the required permissions.

#### Step 1: Create App Registration in Azure

1. Go to [Azure Portal](https://portal.azure.com)
2. Navigate to **Azure Active Directory** > **App registrations**
3. Click **New registration**
4. Enter app name (e.g., "OAS - Onboarding Automation")
5. Choose appropriate account type and click **Register**

#### Step 2: Configure API Permissions

Your app registration must have the following **Microsoft Graph** application permissions:

| Permission | Type | Description | Status |
|-----------|------|-------------|--------|
| **Group.ReadWrite.All** | Application | Read and write all groups | Required |
| **LicenseAssignment.ReadWrite.All** | Application | Manage all license assignments | Required |
| **Mail.Send** | Application | Send mail as any user | Required |
| **Organization.Read.All** | Application | Read organization information | Required |
| **User.Read.All** | Application | Read all users' full profiles | Required |
| **User.ReadWrite.All** | Application | Read and write all users' full profiles | Required |

**To add these permissions:**

1. In your app registration, go to **API permissions**
2. Click **Add a permission**
3. Select **Microsoft Graph**
4. Choose **Application permissions**
5. Search for each permission listed above and add them
6. Click **Grant admin consent for [Your Organization]**

#### Step 3: Create Client Secret

1. Go to **Certificates & secrets**
2. Under **Client secrets**, click **New client secret**
3. Set an expiration period
4. Copy the **Value** (you'll need this for `.env`)

#### Step 4: Get Tenant Information

1. In app registration overview, copy:
   - **Application (client) ID** → Use for `{TENANT}_CLIENT_ID`
   - **Directory (tenant) ID** → Use for `{TENANT}_TENANT_ID`

---

### Configuration Model

Configuration is split into two places. Every key lives in exactly one of them:

| Where | What | Who writes it | When changes apply |
|---|---|---|---|
| `.env` | Secrets and deployment parameters: session secret, tenant credentials, `REDIRECT_URI`, mail sender, integration URLs/API keys, external API secrets | You, by hand. The app **never** writes it (mounted read-only in Docker) | After a restart |
| `server/db/settings.json` | Business settings: access lists (admins / spectators / HR), mail recipients, integration on/off switches, inventory system (Snipe-IT / AMS) and Snipe-IT prefixes, Zammad default customer, reminder defaults, company matcher | The **Settings** window in the admin dashboard (or you, by hand) | Immediately, no restart |

Rule of thumb: an integration's URL and key are secrets → `.env`; whether the integration is switched on is a business setting → `settings.json`.

**`settings.json` details**
- Not committed to git (`.gitignore`): it is per-deployment runtime data and contains internal emails and group IDs. `server/db/settings.example.json` shows the format.
- Saved atomically (temp file + rename). The previous version is kept as `settings.json.bak`, and every save is appended to `settings-audit.log` (who, when, which fields changed).
- Saves use optimistic locking: if someone else saved since you opened Settings, your save is rejected with "Settings were changed since you opened them" — reload and apply your change again.
- You can edit the file by hand while the app is running; it is re-read when it changes. If a manual edit makes it invalid JSON, the app keeps using the last good version and logs an error.
- Validation on save: at least one admin, you cannot remove yourself from admins, valid emails, unique company keys, tenants must exist in `TENANTS`, and an integration can only be switched **on** when its URL/key are set in `.env`.

**First start / migration from the old layout.** If `settings.json` does not exist, the app creates it on startup and imports the old `.env` keys that are present (`ALLOWED_EMAILS`, `ALLOWED_SPECTATORS`, `ALLOWED_HR`, `LICENSE_REQUEST_TO/CC`, `ASSETS_REQUEST_TO/CC`, `REMINDER_NOTIFICATION_TO`, `ONBOARDING_DEFAULT_REMINDER_DAYS`, `SNIPEIT_ENABLED`, `SNIPEIT_LAPTOP_PREFIX`, `SNIPEIT_MONITOR_PREFIX`, `ZAMMAD_ENABLED`, `ZAMMAD_DEFAULT_CUSTOMER`, `TEAMS_NOTIFICATIONS_ENABLED`, `PTO_ENABLED`, `COMPANY_MATCHER_*`). After that these keys are ignored, and every startup logs a warning listing the ones still in `.env` so you can delete them. On a brand-new install, either put `ALLOWED_EMAILS=you@company.com` into `.env` before the first start, or create `server/db/settings.json` from the example with your email in `access.admins`.

### Environment Variables

Create a `.env` file in the project root (start from `.env.example`):

```env
# Application Settings
PORT=3000
NODE_ENV=production

# Session Security
SESSION_SECRET=your-very-secure-random-string-here

# SSO
REDIRECT_URI=https://your-app-domain.com/auth/callback

# Multi-Tenant Setup
TENANTS=COMPANY1,COMPANY2

# Tenant 1: COMPANY1
COMPANY1_TENANT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
COMPANY1_CLIENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
COMPANY1_CLIENT_SECRET=your-client-secret-here

# Tenant 2: COMPANY2
COMPANY2_TENANT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
COMPANY2_CLIENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
COMPANY2_CLIENT_SECRET=your-client-secret-here

# Default License Usage Location (e.g., US, AZ, GB)
DEFAULT_USAGE_LOCATION=US

# Email sender (recipients are set in Settings)
MAIL_SENDER_UPN=noreply@company.com

# Inventory: Snipe-IT or AMS (pick the system, and Snipe-IT prefixes, in Settings)
SNIPEIT_URL=https://inventory.company.com
SNIPEIT_API_KEY=your-snipeit-api-key-here
AMS_URL=https://ams.company.com  # base address, without /api/v1
AMS_API_KEY=your-ams-api-key-here

# Zammad (switch on/off and default customer in Settings)
ZAMMAD_URL=https://zammad.company.com
ZAMMAD_API_TOKEN=your-zammad-api-token-here

# Teams Notifications (Optional - see "Teams Notifications" section below)
TEAMS_NOTIFICATIONS_WEBHOOK_URL=  # Power Automate flow trigger URL

# PTO (switch on/off in Settings)
PTO_API_URL=https://pto.example.com
PTO_API_SCOPE=api://<pto-app-id>/.default
PTO_TENANT=COMPANY1

# Debugging
TEST_RECIPIENT=  # Optional: redirect all emails to this address for testing
```

### Access Roles

Access lists are edited in **Settings → Access** (stored in `settings.json` → `access`):

- **Admins** (`admin` role): full access to the main dashboard (`/`), `/progress` and `/hr`.
- **Spectators** (`spectator` role): redirected to `/progress` after login; read-only progress dashboard only.
- **HR** (`hr` role): redirected to `/hr` after login; HR self-service page and `/progress` only — no access to `/tasks`, `/offboarding`, `/settings`, or `/inventory`.

The role is re-checked on every request, so removing someone or changing their role takes effect immediately, even for an open session. If you ever lock yourself out, add your email to `access.admins` in `server/db/settings.json` by hand — no restart needed.

---

### Multi-Tenant Setup

If you manage multiple Azure AD tenants (e.g., different companies or departments):

```env
TENANTS=COMPANY1,COMPANY2,COMPANY3

COMPANY1_TENANT_ID=xxxxx-xxxxx-xxxxx
COMPANY1_CLIENT_ID=xxxxx-xxxxx-xxxxx
COMPANY1_CLIENT_SECRET=xxxxx

COMPANY2_TENANT_ID=xxxxx-xxxxx-xxxxx
COMPANY2_CLIENT_ID=xxxxx-xxxxx-xxxxx
COMPANY2_CLIENT_SECRET=xxxxx

COMPANY3_TENANT_ID=xxxxx-xxxxx-xxxxx
COMPANY3_CLIENT_ID=xxxxx-xxxxx-xxxxx
COMPANY3_CLIENT_SECRET=xxxxx
```

Each tenant key in `TENANTS` must have corresponding `{KEY}_TENANT_ID`, `{KEY}_CLIENT_ID`, and `{KEY}_CLIENT_SECRET` variables.

---

### Company Matcher Configuration

Maps incoming requests to a company, its email domain and its Azure AD tenant. Companies are managed in **Settings → Company matcher** and stored in `settings.json` → `companies`:

```json
"companies": [
  {
    "key": "COMPANY1",
    "patterns": ["company1", "company1 llc", "ei-group"],
    "domain": "company1.az",
    "code": "C1",
    "tenant": "COMPANY1",
    "groups": []
  },
  {
    "key": "COMPANY3",
    "patterns": ["company3", "company3 llc"],
    "domain": "company3.az",
    "code": "NEO",
    "tenant": "COMPANY1",
    "groups": ["<group-object-id-1>", "<group-object-id-2>"]
  }
]
```

**Fields:**
- `key`: Unique identifier (letters, digits, `_`)
- `patterns`: Patterns that identify the company (matched against the company name / email)
- `domain`: Primary email domain for the company
- `code`: Short company code (license balance source)
- `tenant`: Which tenant credentials to use (must be listed in `TENANTS` in `.env`)
- `groups`: Azure AD group IDs that new users are added to by default (optional)
- `procurementCompany`: HCM company name sent to Workflow by [PTO Procurement](#pto-procurement-workflow-it-orders) (free text; Workflow rejects unknown names and lists the valid ones). Empty = equipment cannot be ordered for this company

---

## Running the Application

### Development Mode

```bash
npm run dev
```

This starts the server with auto-reload on file changes.

### Production Mode

```bash
npm start
```

Access the web dashboard at `http://localhost:3000` (or your configured domain)

---

## Docker Setup

### Using Docker Compose (Recommended)

1. Ensure Docker and Docker Compose are installed
2. Configure your `.env` file
3. Run:

```bash
docker-compose up -d
```

This will:
- Build the Docker image
- Start the container
- Map port 3000
- Mount `.env` **read-only** (the app never writes it) and the `server/db/` directory read-write (tasks, `settings.json`, its backup and audit log)

`server/db/` is mounted as a whole directory on purpose: `settings.json` is replaced atomically via rename, which does not work on a single-file bind mount.

### View Logs

```bash
docker-compose logs -f microsoft-oas
```

### Stop the Application

```bash
docker-compose down
```

### Rebuild After Code Changes

```bash
docker-compose down
docker-compose up -d --build
```

---

## API Endpoints

### Health Check

```http
GET /health
```

Returns application status.

### Tasks Management

```http
GET /tasks                    # Get all tasks
GET /tasks/meta/options      # Get task options/metadata
GET /tasks/:id               # Get specific task
PATCH /tasks/:id             # Update task
DELETE /tasks/:id            # Delete task
POST /tasks/:id/approve      # Approve task
POST /tasks/:id/procurement/orders   # PTO Procurement: create the missing Workflow orders (safe to repeat)
POST /tasks/:id/procurement/refresh  # PTO Procurement: re-read the status of open orders now
GET /pto-person/jobs[?status=active|all][&taskId=]  # PTO user jobs (PTO Procurement)
POST /pto-person/jobs/:id/force      # Run a PTO user job now (re-checks the PTO tenant first if waiting for sync)
DELETE /pto-person/jobs/:id          # Delete a PTO user job
```

### Settings Management

```http
GET /settings                # { revision, updatedAt, updatedBy, settings, environment }
PATCH /settings              # Body: { revision, settings: { <section>: {...} } }
GET /settings/procurement/item-types              # Item keys Workflow accepts (?refresh=1 skips the 10 min cache)
GET /settings/procurement/microsoft-id?email=...  # Entra object ID of a user in the PTO tenant
```

`settings` has the sections `access`, `mail`, `reminders`, `integrations`, `companies` (see `server/db/settings.example.json`). Sections not sent are left unchanged. `revision` must be the value from the last GET, otherwise the response is `409`. `environment` is read-only: tenants, `REDIRECT_URI`, mail sender and whether each integration's URL/key is set in `.env` (secret values are never returned).

### Authentication

```http
GET /auth/login              # Initiate SSO login
GET /auth/callback           # OAuth callback
POST /auth/logout            # Logout
```

### Progress Dashboard

```http
GET /progress                # Read-only progress page (admin + spectator + hr)
GET /progress/tasks          # Onboarding tasks feed for progress page
GET /progress/user-role      # Viewer role + whether PTO Procurement is on
```

The page shows each task's onboarding stage. With **PTO Procurement** on, it also shows every selected equipment item with its Workflow order status (not ordered / in progress with the current stage / closed / error), read from the orders OAS polls. Nothing on the page is editable. With Procurement off, equipment is not shown. (The old manually toggled "pending/delivered" asset statuses and `server/db/asset_statuses.json` are no longer used; the file can be deleted.)

### HR Self-Service Page

```http
GET /hr                      # HR page (admin + hr roles only)
GET /hr/companies            # Company dropdown options + Teams notification enabled flag
GET /hr/users                # Tenant-scoped user search (Line Manager / Employee pickers)
GET /hr/mention-users        # Cross-tenant user search (Teams @mention picker)
GET /hr/teams-defaults       # Get the saved default Teams note/mentions (per request type)
POST /hr/teams-defaults      # Save the default Teams note/mentions (per request type)
POST /hr/onboarding          # Create a simplified onboarding task
POST /hr/offboarding         # Create a simplified offboarding task
```

---

## Integrations

### Inventory: Snipe-IT or AMS

Assign IT assets (laptops, monitors) to new employees and check them in on offboarding. Two inventory systems are supported, one at a time, chosen in **Settings → Inventory system**: **Snipe-IT** or **AMS** (the in-house Asset Management System). They work independently: assets picked in one are never sent to the other.

**What it does (both systems):**
- Onboarding: pick free laptops/monitors on the task; on approve OAS queues an assign job, tries it at once, then every 5 minutes until the new user appears in the inventory system (gives up after 24 h, see **Settings → Pending assign tasks**). Each asset keeps its own result, so a retry never hands an asset out twice, and an asset that cannot go to the user (e.g. already someone else's) fails at once instead of being retried.
- Offboarding: lists what the leaver holds and checks it in before the accounts are deleted.

| | Snipe-IT | AMS |
|---|---|---|
| Picking free assets | By asset-tag prefix (laptop / monitor prefix in Settings) | By type: Laptop = every PC (mini PCs `MPC-` too), Monitor = monitors |
| Offboarding | Checks in the assets you tick | Takes back everything the person holds (assets incl. phones, plus accessories); assets go to **In storage** |
| History | — | Every change shows in the asset history as "Via OAS", naming the admin who approved / executed it |

**Setup:**
1. Set the URL and key of the system in `.env` and restart: `SNIPEIT_URL` + `SNIPEIT_API_KEY`, or `AMS_URL` + `AMS_API_KEY` (`AMS_URL` is the base address of AMS, without `/api/v1`; the key is issued to OAS by IT in AMS)
2. In **Settings → Inventory system**, pick the system (for Snipe-IT also set the laptop/monitor asset-tag prefixes)

**Switching systems.** Pending assign jobs of the previous system are not moved: on their next run they are marked **Skipped** ("provider changed") and the task log says to assign those assets by hand in the old system. Assets already picked on an unapproved task in the old system are dropped from it.

Settings files written before AMS existed (`integrations.snipeit.enabled`) are read as "Snipe-IT" or "Disabled", and the job file `server/db/snipeit_assign.json` is moved to `server/db/inventory_assign.json` on first start.

### Zammad Ticketing System

Automatically create a support ticket for every onboarding or offboarding request submitted from the [HR Self-Service Page](#hr-self-service-page). Admins can also create a ticket manually for any task from the dashboard.

**Features:**
- Automatic ticket creation for both employee onboarding and offboarding
- Tracks equipment return and system access removal
- Integrates with existing ticketing workflow

**Setup:**
1. Set `ZAMMAD_URL` and `ZAMMAD_API_TOKEN` in `.env` and restart
2. In **Settings → Zammad**, switch it on and set the default customer (used when the requester cannot be resolved)

### Equipment Ordering

The **Equipment** tab of an onboarding task has checkboxes for laptop, monitor, keyboard, mouse and headphones. On approve, the selected items can be ordered in two independent ways, both **off by default**:

- **Equipment request email** (**Settings → Email → Assets**): one email for everything selected, sent to the configured recipients. When the switch is off, no equipment email is sent and the email block is hidden on tasks.
- **PTO Procurement** (**Settings → PTO → Procurement**): one Workflow IT order per item, with status tracking. See below.

### PTO Procurement (Workflow IT orders)

Creates standard IT orders for a new employee in Workflow (Procurement) and reads their status back. Each order becomes a normal request in the IT flow, handled on the board by IT and Procurement as usual.

**PTO user first (part of PTO Procurement, no separate switch)**

At the very end of approve, OAS tells PTO about the new hire so PTO creates the PTO user, and only then creates the Workflow orders. With the PTO user in place, Workflow files the orders on behalf of the new employee; otherwise the name only goes into the order description.

- Request: `POST {PTO_API_URL}/api/pto/external/onboarded-employees` (same token; the OAS app needs the `PtoEmployees.Create` app role). Body: `microsoftId` (Object ID in the **PTO tenant**), `email`, `fullName`, `company` (the company's `procurementCompany`), `position`, `isResident` (boolean), `joinDate`, and the optional `fullNameAzerbaijani`, `leaveDate`, `grade`, `idSerialNumber`, `birthDate` (dates `yyyy-MM-dd`; empty optional fields are left out).
- **User in the PTO tenant**: sent right away. **User in another tenant**: the job waits until cross-tenant (MTO) sync makes the user visible in the PTO tenant (the Object ID lookup, every 5 min). After **24 h** the lookup stops, nothing is sent to PTO and the orders start anyway.
- PTO's answer:

  | Answer | Job status | Then |
  |---|---|---|
  | 2xx `created` / `already_created` / `already_in_pto` | `completed` | orders start |
  | 2xx `needs_hr` (PTO e-mailed HR; reasons shown) | `needs_hr` | orders start |
  | 400, or required data missing in OAS | `failed` (no retry) | orders start |
  | 401/403, other status, timeout | retried every 5 min (up to 24 h) | orders start after **15 min** of failed attempts; sending keeps retrying |

- The job never changes the task status. It is shown on the task under **Activity → Waiting in background → PTO user** (Force / Delete); results go to the task's execution log. Console logs carry only task id, outcome and HTTP status.
- While the job holds the orders back, **Create missing orders** is blocked. Deleting a waiting job releases it (orders then must be created by hand).
- With PTO on, **Position** and **Residency** are compulsory (HR form, task editor, approve); join date always is. Grade (dropdown G0–G5), ID serial number and birth date are optional fields on both pages, shown only while PTO is on.

**How it works**
- After the PTO user step, OAS creates **one order per selected item** (a laptop and a monitor are two orders). Each order has its own reference `OAS-<taskId>-<item>`; sending the same reference again returns the existing order, so approving again or pressing **Create missing orders** never creates duplicates.
- The order is sent with the **admin who approved** as the requester (Workflow decides itself whether to file it on behalf of the new employee). The requester sees the request, gets its emails and can cancel it, and must be an active member of a team in the IT flow.
- The new employee is sent as name, e-mail (`newEmployeeEmail`, the UPN; Workflow uses it to file the order on behalf of the new employee) and start date (position is not sent; Workflow would only print it in the description). The company is sent as the HCM name set on the task's company (`procurementCompany`); that company's director approves the order.
- **Item details**: when several checkboxes map to one shared Workflow item type (e.g. keyboard, mouse and headphones all mapped to `peripheral`), each order also sends `itemDetails` with the exact item ("Keyboard", "Mouse", "Headphones"). It is left out when the item type already names the item (laptop → `laptop`).
- **Comment** (optional, up to 2000 characters): the **Comment** field on the task's Equipment tab is sent as `comment` with every order of that task. It is shown only while Procurement is on.
- Status is polled: on startup and then every 4 hours for every open order, until it is `Closed`. **Refresh status** on the task checks immediately. Stage changes are written to the task's execution log. `Closed` alone does not say delivered or cancelled — the stage name does, so it is shown as text.
- Errors (missing Microsoft ID, unknown item type, company not mapped, requester not in the IT flow, ...) are shown on the order and in the task log (they do not change the task status); fix the cause and press **Create missing orders**.

**Setup**
1. The PTO/Workflow team grants the `PtoEmployees.Create` and `ProcurementOrders.ReadWrite` application permissions (admin consent) to the same app registration OAS uses for PTO. Nothing changes in `.env`: the API is on the same host (`PTO_API_URL`, base path `/api/procurement/external`), with the same token and `PTO_API_SCOPE`. OAS drops its cached token and retries once on 401/403, so a token issued before the grant is replaced automatically.
2. **Settings → PTO**: the PTO integration must be on; switch **Procurement** on.
3. **Item types**: press **Load from Workflow** and set the Workflow item key for each equipment checkbox (empty = never ordered). Peripherals usually share one key; OAS then adds `itemDetails` itself.
4. **Requesters**: for every admin who approves tasks, press **Look up** (finds the Entra object ID in the PTO tenant) or paste the Microsoft ID.
5. **Company matcher**: set **Procurement company** on each company to its HCM company name, as agreed with the Workflow team (case is ignored).
6. The API runs on production only (other environments answer 503) and there is no test environment: agree a first real order with the Workflow team as the end-to-end test.

---

## HR Self-Service Page

A restricted page (`/hr`) that lets HR staff submit onboarding/offboarding requests without exposing the full admin dashboard (no license assignment, no inventory (Snipe-IT / AMS), no Graph user deletion, etc. — see below for what still happens automatically in the background).

**Access:** Only users in the **HR** access list (see [Access Roles](#access-roles)) and admins. After SSO login, HR users are redirected straight to `/hr` and can also open `/progress`; every other route (`/`, `/tasks`, `/offboarding`, `/settings`, `/inventory`) returns `403 Forbidden` for this role.

**Onboarding tab** — fields: Name Surname (single field — typed as one string, e.g. "Jane Doe", and split automatically into first/last name), Company (dropdown, built from [Company Matcher Configuration](#company-matcher-configuration)), Position *(optional)*, Mobile Number *(optional)*, Line Manager (searched from the company's tenant), Date (native date picker only — no manual typing). Only Name Surname, Company, Line Manager and Date are required to submit. While PTO is on, a PTO block adds Residency *(required)*, Full name (Azerbaijani), Contract end date, Grade, ID serial number and Birth date *(optional)*, and Position becomes required.

**Offboarding tab** — fields: Company (dropdown), Employee (searched from the company's tenant), Date.

Submitted requests are created as normal `pending` tasks in the same store the admin dashboard manages — an HR submission is equivalent to an admin manually creating a draft task and filling in the basic fields. The admin then continues processing it as usual (License/Assets/Groups + Approve for onboarding; choose related accounts/assets + Execute for offboarding). If Zammad is enabled, a support ticket is also created automatically for the request.

Each tab optionally includes a **Teams Notification** block — see below. It only appears when Teams notifications are enabled in Settings.

---

## Teams Notifications (Optional)

When enabled, creating a task from the [HR page](#hr-self-service-page) can post a message to a Microsoft Teams channel, optionally @mentioning specific people (e.g. "Offboarding - Jane Doe" + "@IT Colleague, please revoke her badge access."). **This feature is fully optional** — if you don't need it, leave it switched off in Settings (the default) and skip this section entirely; nothing else in the app depends on it.

Delivery goes through a **Power Automate Workflow**, not a direct Microsoft Graph API call — Graph's `ChannelMessage.Send` permission only exists as a *Delegated* permission (no Application/app-only variant), which doesn't fit this app's daemon/service-account backend. Power Automate avoids having to manage a delegated user token for a bot account.

### Step 1 — Create the Power Automate flow

1. In Microsoft Teams, right-click the target channel → **Workflows** → search for and select the template **"Post to a channel when a webhook request is received"** (or create it directly at [make.powerautomate.com](https://make.powerautomate.com) with the trigger **"When a Teams webhook request is received"**).
2. Pick the Team and channel where notifications should be posted, then create the flow.

> This trigger's request format is fixed by Microsoft to a Bot-Framework-style `attachments` envelope — there is no editable "Schema" field, and that's expected. The flow just needs to relay whatever card it receives; the app builds the full card itself (see Step 2).

### Step 2 — Configure the flow to relay the card as-is

The default flow generated by the template already has the right shape. Make sure it looks like this:

```
Trigger: When a Teams webhook request is received
For_each (@triggerOutputs()?['body']?['attachments'])
  └── Compose            → Input: @item()?['content']
  └── Post card in a chat or channel
        Adaptive Card field = @{outputs('Compose')}
        Team / Channel = the ones you picked in Step 1
```

Do **not** try to reconstruct the card manually inside the flow (e.g. with `concat()`/variables) — building the message, mention list, and JSON escaping is handled entirely by this app's backend (`server/services/teamsNotify.js`); the flow's only job is to relay `attachments[0].content` to the channel.

### Step 3 — Get the trigger URL and configure `.env`

1. Save the flow, then open the trigger step — it now shows an **HTTP POST URL**. Copy it.
2. Treat this URL as a secret (it works like a password — anyone with it can post to your channel). Add it directly to `.env` on the server (it is **not** editable from the web Settings UI, for the same reason `ZAMMAD_URL`/`SNIPEIT_URL`/`AMS_URL` aren't):
   ```env
   TEAMS_NOTIFICATIONS_WEBHOOK_URL=https://your-flow-trigger-url...
   ```
3. Restart the app, then switch the feature on in **Settings → Teams notifications** (stored as `integrations.teams.enabled` in `settings.json`). Switching it on is rejected with a clear error if the webhook URL above isn't set in `.env` yet — the same rule applies to Zammad, Snipe-IT, AMS and PTO.

### Step 4 — Test the flow directly (before relying on the app)

```powershell
$json = @'
{
  "type": "message",
  "attachments": [
    {
      "contentType": "application/vnd.microsoft.card.adaptive",
      "content": {
        "type": "AdaptiveCard",
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "version": "1.4",
        "body": [
          { "type": "TextBlock", "weight": "Bolder", "size": "Medium", "text": "Offboarding - Test User", "wrap": true },
          { "type": "TextBlock", "text": "<at>Test Mention</at> please double-check this.\n\nDate: 2026-01-01", "wrap": true }
        ],
        "msteams": {
          "entities": [
            { "type": "mention", "text": "<at>Test Mention</at>", "mentioned": { "id": "someone@yourcompany.com", "name": "Test Mention" } }
          ]
        }
      }
    }
  ]
}
'@

Invoke-RestMethod -Uri "<your trigger URL>" -Method Post -ContentType "application/json" -Body $json
```

Check the channel: the mention should render as a clickable, highlighted `@Test Mention`, not literal `<at>` text. If it doesn't render as a mention, double-check that the `<at>...</at>` text inside `body` matches the corresponding `entities[].text` **exactly**, and prefer the person's Azure AD Object ID over their email for `mentioned.id` if rendering is unreliable.

### How the message is built

Once wired up, every HR-page submission with Teams notifications enabled sends a message built in this order:
1. **Title** (auto-generated: `Onboarding - {Name}` / `Offboarding - {Employee}`)
2. **A fixed details block**, always included — Company / Position / Name / Mobile number / Line Manager / Date for onboarding; Company / Name / Date for offboarding
3. **Free-text note** (optional, typed by HR)
4. **Mention lines** (optional, each a person picked via a cross-tenant search + a short custom message)

The note and mention list can be pre-filled from a saved default: each tab has a **Save as Default** button that stores the current note + mentions as the shared starting point for that request type (onboarding/offboarding) — the same default is pre-filled for every HR user and on every new request, until someone saves a new one. Editing or removing a mention for one specific request never changes the saved default.

Because the details block is always included, a notification is sent for every submission (as long as the feature is enabled) — there's no "empty" case to skip. A failed delivery (bad URL, flow down, etc.) is logged and never blocks task creation, and a mentioned person who no longer exists in Entra simply renders as plain (non-clickable) text instead of breaking the message.

---

## Project Structure

```
OAS/
├── public/                          # Frontend assets
│   ├── index.html                  # Main HTML file
│   ├── app.js                      # Frontend JavaScript
│   ├── progress.js                 # Progress page JavaScript
│   ├── hr.js                       # HR self-service page JavaScript
│   ├── styles.css                  # Frontend styles
│   └── images/                     # Image assets
├── server/                          # Backend application
│   ├── server.js                   # Main server file
│   ├── parser.js                   # Company matcher and name helpers
│   ├── middleware/
│   │   └── requireAuth.js          # Authentication middleware (admin/spectator/hr role gates)
│   ├── routes/
│   │   ├── auth.js                 # Authentication endpoints
│   │   ├── tasks.js                # Task management endpoints
│   │   ├── settings.js             # Settings management endpoints
│   │   ├── inventory.js            # Inventory endpoints (config, free assets, assign jobs)
│   │   ├── offboarding.js          # Offboarding workflow
│   │   └── hr.js                   # HR self-service page endpoints
│   ├── services/
│   │   ├── auth.js                 # Authentication service
│   │   ├── graph.js                # Microsoft Graph API wrapper
│   │   ├── mail.js                 # Email service
│   │   ├── offboardingPayload.js   # Shared offboarding task payload builder (admin + HR page)
│   │   ├── teamsNotify.js          # Teams notification Adaptive Card builder/sender (optional feature)
│   │   ├── teamsDefaultsStore.js   # Saved default Teams note/mentions per request type (HR page)
│   │   ├── inventory.service.js    # Picks the inventory system chosen in Settings
│   │   ├── inventoryAsset.js       # Asset shape shared by both systems
│   │   ├── inventoryHttp.js        # HTTP helper for both systems (timeout, retryable errors)
│   │   ├── snipeit.service.js      # Snipe-IT client
│   │   ├── ams.service.js          # AMS client
│   │   ├── inventoryAssignStore.js # Assign jobs storage (inventory_assign.json)
│   │   ├── inventoryAssignWorker.js # Assign jobs worker (retries until the user appears)
│   │   ├── taskStore.js            # Task storage service
│   │   ├── tenantConfig.js         # Tenant configuration
│   │   ├── settingsService.js      # Business settings (settings.json): load/cache, validation, atomic save, audit
│   │   ├── pto.service.js          # PTO API client (token, positions, shared request helper)
│   │   ├── procurement.service.js  # PTO Procurement: Workflow IT orders per task + status polling
│   │   ├── ptoPersonStore.js       # PTO user jobs storage (pto_person_jobs.json)
│   │   ├── ptoPersonWorker.js      # PTO user: tell PTO about the new hire, then start the orders
│   │   ├── zammad.service.js       # Zammad ticketing service
│   ├── views/
│   │   ├── progress.html           # Progress page template
│   │   └── hr.html                 # HR self-service page template
│   └── db/                          # Data storage
│       ├── settings.json           # Business settings (created on first start, git-ignored)
│       ├── settings.example.json   # Example / format reference for settings.json
│       ├── settings.json.bak       # Previous settings version (git-ignored)
│       ├── settings-audit.log      # Who changed which settings and when (git-ignored)
│       ├── tasks.json              # Tasks database
│       ├── inventory_assign.json   # Inventory assign jobs (Snipe-IT / AMS)
│       └── teamsDefaults.json      # Saved default Teams note/mentions per request type (created on demand, git-ignored)
├── .env.example                     # Environment variables example
├── .dockerignore                    # Docker ignore file
├── docker-compose.yml               # Docker Compose configuration
├── Dockerfile                       # Docker build file
├── package.json                     # Node.js dependencies
└── README.md                        # This file
```

---

## Important Notes

### Data Storage
- Tasks are stored in `server/db/tasks.json` (JSON file-based storage)
- Business settings are stored in `server/db/settings.json` (see [Configuration Model](#configuration-model))
- Inventory assign jobs (Snipe-IT / AMS) are stored in `server/db/inventory_assign.json`
- Duplicate key: `fullName + startDate` (prevents duplicate employee entries)

### Email Handling
- Outgoing emails use the sender account configured in `MAIL_SENDER_UPN`
- For testing/development: Set `TEST_RECIPIENT` to redirect all emails to a test address
- Email recipients are configured per request type (licenses, assets, reminders) in Settings

### Security
- Session secret should be a strong random string in production
- All API endpoints except `/health` and `/api/external/*` (which uses API-key authentication) require SSO authentication
- Access model (three roles, set by which list in **Settings → Access** a user's email appears in; re-checked on every request):
  - Admins → `admin`: full dashboard access (`/`) + progress (`/progress`) + HR page (`/hr`)
  - Spectators → `spectator`: progress-only access (`/progress`)
  - HR → `hr`: HR self-service page (`/hr`) + progress (`/progress`) only
- Secrets stay in `.env`, which the app only reads; the Settings UI shows whether a secret is set, never its value
- In production, ensure `SESSION_SECRET` is set to a secure value

### Missing Fields
- Incomplete tasks can be edited/updated through the web dashboard

### Debugging
- Check application logs for detailed error information
- Use Docker logs for container-based deployments: `docker-compose logs -f`

### Production Deployment
- Change `NODE_ENV=production`
- Use strong `SESSION_SECRET` (generate with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
- Configure `REDIRECT_URI` with your production domain
- Ensure SSL/TLS is enabled (use reverse proxy like Nginx)
- Use `TEST_RECIPIENT` only for testing, disable in production
- Regularly rotate client secrets and API tokens

---

## Troubleshooting

### Application won't start
- Verify all required environment variables are set in `.env`
- Check Node.js version: `node --version` (should be v18+)
- Clear `node_modules` and reinstall: `rm -rf node_modules && npm install`

### Cannot create users in Azure AD
- Verify Microsoft Graph API permissions are granted (use "Grant admin consent")
- Check tenant ID, client ID, and client secret are correct
- Ensure the application identity has sufficient permissions

### Emails not sending
- Verify `MAIL_SENDER_UPN` account has Mail.Send permission
- Check recipient email addresses in configuration
- If testing, verify `TEST_RECIPIENT` is set correctly

### Docker container issues
- Check logs: `docker-compose logs -f microsoft-oas`
- Verify `.env` file is in the project root
- Ensure `server/db/` directory has write permissions

### An integration toggle won't save / "Save failed" in Settings
- Expected validation: switching Teams notifications, Zammad, Snipe-IT, AMS or PTO **on** is rejected until its URL/key is set in `.env` and the app has been restarted (see [Teams Notifications](#teams-notifications-optional), Step 3). The Settings window shows "Not set in .env" next to each missing secret.
- The check only runs when a switch goes from off to on, so it never blocks saving other settings.

### "Settings were changed since you opened them"
- Someone else (or a manual edit of `settings.json`) saved in the meantime. Close and reopen Settings, then apply your change again.

### Locked out / nobody can log in
- Add your email to `access.admins` in `server/db/settings.json` on the server. The file is re-read automatically; no restart needed.
- On first start the access lists are imported from `ALLOWED_EMAILS` / `ALLOWED_SPECTATORS` / `ALLOWED_HR` in `.env`; if those were empty, `access.admins` is empty too.

### settings.json got corrupted
- The app keeps running with the last good version and logs `[settings] Failed to read ...`. Restore `server/db/settings.json.bak` or fix the JSON by hand.

### Teams message sends but @mentions show as plain text
- The `<at>Name</at>` text must match **exactly** between the visible message and the corresponding `entities[].text` entry — verify both sides in `server/services/teamsNotify.js` if you've customized it.
- Try using the person's Azure AD Object ID instead of their email for `mentioned.id`.

---

## Support & Contributing

For issues, questions, or contributions, please contact the development team or open an issue in the repository.

---

**Last Updated**: August 2026  
**Version**: 1.1.0
