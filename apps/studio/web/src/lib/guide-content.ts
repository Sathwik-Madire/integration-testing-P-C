/**
 * The words of the Windows guide, as data. The Guide page (components/guide) draws it and docs/guide-windows.md is the same text in Markdown
 * (guide-content.test.ts checks that every section title is in that file). Plain strings only: inline `code`, **bold** and [text](#/guide/section)
 * are the only marks, and nothing here is ever used as HTML.
 */

export type GuideBlock =
  | { t: 'p'; text: string }
  | { t: 'steps'; items: string[] }
  | { t: 'list'; items: string[] }
  | { t: 'note' | 'warn'; title: string; text: string }
  | { t: 'code'; label: string; text: string }
  | { t: 'table'; head: string[]; rows: string[][] }
  | { t: 'parts' };

export interface GuideSection {
  id: string;
  title: string;
  /** One line under the heading, and in the contents list's tooltip. */
  summary: string;
  blocks: GuideBlock[];
}

/** The boxes of the "what is in the app" picture, outermost first. The page draws them nested; the Markdown file draws them as text. */
export const GUIDE_PARTS: { name: string; text: string }[] = [
  { name: 'The Orkest AI window', text: 'What you see and click. It only shows Studio.' },
  { name: 'Studio', text: 'The screens and the engine behind them. It listens only on this computer (address 127.0.0.1, port 4100).' },
  { name: 'Node.js and Python, built in', text: 'Run Studio and the checking tools. You install nothing for them.' },
  { name: 'Skills', text: 'The instructions the coding agent follows. Locked until you sign in.' },
  { name: 'Your projects folder', text: 'Your requirements, plans, models and generated code stay on this computer.' },
];
export const GUIDE_OUTSIDE: { name: string; text: string }[] = [
  { name: 'Company sign-in (Keycloak)', text: 'Opens in your browser. Your administrator gives you the account.' },
  { name: 'Company secret store (OpenBao)', text: 'Keeps keys. Gives the skills key to people who are signed in.' },
  { name: 'Coding agent (for example Claude Code)', text: 'A separate program you install and sign in to. Studio hands it each step.' },
];

export const GUIDE_TITLE = 'Orkest AI Studio for Windows: the guide';
export const GUIDE_INTRO = 'Everything you need to install the Windows app, start it, set up the coding agent and build your first project, in the order you need it. Written for the Windows setup file (the .exe).';

export const GUIDE: GuideSection[] = [
  {
    id: 'what-is',
    title: 'What Orkest AI is',
    summary: 'The app, what is inside it and what is not.',
    blocks: [
      { t: 'p', text: 'Orkest AI Studio turns a requirements document (a BRD) or a Pega export into a working workflow application, one reviewed stage at a time. You read each plan, answer its questions and approve it. Nothing moves on without your approval.' },
      { t: 'p', text: 'The Windows app is one installed program. It opens one window, starts Studio inside it, and keeps everything on your computer.' },
      { t: 'parts' },
      { t: 'note', title: 'What is not inside', text: 'The coding agent (Claude Code, Codex and others) is a separate product. You install it and sign in to it yourself. Java and Maven, which Camunda builds need, are also yours to install. See [Before you start](#/guide/before-you-start).' },
    ],
  },
  {
    id: 'before-you-start',
    title: 'Before you start',
    summary: 'What the computer, your accounts and your network need.',
    blocks: [
      { t: 'p', text: 'Check this list first. Most problems come from a missing item here.' },
      { t: 'table', head: ['You need', 'Details'], rows: [
        ['Windows', '64-bit Windows 10 or 11. The setup file is for x64 computers. The window needs Microsoft Edge WebView2, which comes with Windows 11 and current Windows 10. The installer warns you if it is missing.'],
        ['Disk space', 'The setup file is about 164 MB. The installed size was not measured: leave room for the app, your projects and the tools below.'],
        ['Internet or company network', 'Needed to sign in and to open the skills. If your company uses a VPN, turn it on first.'],
        ['A company account', 'Your administrator creates it in the company sign-in service (Keycloak) and tells you your email address. See [People and access](#/guide/people-access).'],
        ['A coding agent and its account', 'Install one coding agent, for example Claude Code, and have an account it can sign in with. See [Set up the coding agent](#/guide/agent).'],
        ['Java 21 or newer and Maven', 'Required for Camunda 7, Camunda 8, Pega and Kogito builds, because the generated application is Java. Install Java (for example from adoptium.net) and Maven (maven.apache.org). Studio checks for both.'],
        ['Camunda 8 Run or Camunda 7 Run', 'Recommended: it runs your process live and runs its tests on this computer. Download it from camunda.com and unpack it in C:\\camunda or your Downloads folder. No Docker needed.'],
        ['Git', 'Recommended. Studio keeps each generated project in its own Git repository and warns if Git is missing.'],
      ] },
      { t: 'note', title: 'You do not need Node.js or Python', text: 'The app carries its own copies of both. Installing your own does not change how the app runs.' },
    ],
  },
  {
    id: 'install',
    title: 'Install',
    summary: 'Which file to run, what Windows may say, where it goes.',
    blocks: [
      { t: 'warn', title: 'Run the setup file, never the bare Orkest-AI.exe', text: 'The file to send and to run is **Orkest-AI_<version>_x64-setup.exe** (for example Orkest-AI_0.1.0_x64-setup.exe). A bare Orkest-AI.exe, such as the one in a build folder, has none of the app\'s files next to it and opens a "Set up Orkest AI Studio" screen instead.' },
      { t: 'steps', items: [
        'Save the setup file somewhere you can find it, such as Downloads.',
        'Double-click it. It installs for your own Windows user only, so it does not ask for administrator rights.',
        'If Windows shows "Windows protected your PC" (SmartScreen), the file is not signed with a publisher certificate. If your company sent you this file, choose **More info**, then **Run anyway**. If you are not sure where it came from, stop and ask.',
        'If the installer says Microsoft Edge WebView2 is missing, finish the install, then install "WebView2 Runtime" from microsoft.com. The app will not open until you do.',
        'Read the notice and choose **I Agree**.',
        'At the end the installer asks whether to add your organization\'s certificate authority to this computer. Read the choice below, then answer.',
        'Open **Orkest-AI** from the Start menu.',
      ] },
      { t: 'note', title: 'The certificate question', text: 'Your company sign-in page uses a private certificate authority, so a browser does not know it. **Yes** adds that one certificate to the Trusted Root Certification Authorities list for every user of this computer, and Windows asks for an administrator\'s permission. The installer first checks the file has not been changed. **No** still installs the app; your browser then shows a security warning on the sign-in page. Uninstalling removes exactly that certificate again. Choose No if you are not sure.' },
      { t: 'p', text: '**Where it installs.** By default in your own folder, `%LOCALAPPDATA%\\Programs\\Orkest-AI` (type that into the File Explorer address bar to open it). Your projects are created inside it as you work. Tauri\'s per-user default is used; confirm in File Explorer if your company changed it.' },
      { t: 'p', text: '**Add the certificate later.** Open PowerShell as an administrator (right-click, Run as administrator) and run:' },
      { t: 'code', label: 'Add the company certificate (administrator PowerShell)', text: '& "$env:LOCALAPPDATA\\Programs\\Orkest-AI\\Orkest-AI.exe" --trust-ca install "$env:LOCALAPPDATA\\Programs\\Orkest-AI\\trust"' },
      { t: 'p', text: '**Uninstall.** Windows Settings, Apps, Installed apps, Orkest-AI, Uninstall. See [Updating, backups and uninstall](#/guide/update-uninstall) before you do.' },
    ],
  },
  {
    id: 'first-start',
    title: 'First start',
    summary: 'The start screen, signing in and coming back to the window.',
    blocks: [
      { t: 'steps', items: [
        'Open Orkest-AI. The start screen shows a progress bar and five steps: Finding the app files, Preparing the app, Checking the runtime, Starting Studio, Opening Studio.',
        'Wait. It usually takes about 30 seconds and longer the first time. After the first start the screen estimates the time from how long the last start took. If it is still going after two minutes, Studio reports that it did not finish and offers **Try again**.',
        'Studio opens on a **Sign in to Orkest-AI** screen. Press **Sign in**.',
        'Your web browser opens the company sign-in page. Enter your email and password. A first-time person with a temporary password is asked to choose a new one.',
        'When the browser says you are done, go back to the Orkest AI window. It comes to the front and opens Studio by itself. While you sign in, the window shows "Finish signing in in your browser".',
      ] },
      { t: 'note', title: 'If the window does not come back', text: 'Press **Back to sign-in** (or **Try again**) in the window. If it still stays on the notice, close the app and open it again, then sign in once more. Use the browser that opened itself; the sign-in finishes in the app window, not in the browser tab.' },
      { t: 'p', text: 'Only one copy of the app runs at a time. Opening it a second time brings the first window to the front.' },
      { t: 'p', text: 'The window opens at 1360 by 860 and can be made as small as 960 by 620.' },
      { t: 'note', title: 'Cannot reach the sign-in service?', text: 'Studio shows "Orkest-AI cannot reach the sign-in service" and tries again by itself with longer waits. Turn on your network or VPN. Your work is safe. See [Troubleshooting](#/guide/troubleshooting).' },
    ],
  },
  {
    id: 'agent',
    title: 'Set up the coding agent',
    summary: 'Install one agent, sign in to it, choose it in Settings.',
    blocks: [
      { t: 'p', text: 'Studio does not write code itself. It hands each step to a coding agent program on your computer. Studio never sees your agent sign-in: each agent keeps its own.' },
      { t: 'table', head: ['Agent', 'Install and sign in (from Studio\'s own help)'], rows: [
        ['Claude Code (checked on real runs)', 'Install it from its official installation guide. Open a new terminal and run `claude --version`: a version number means it is installed. Then run `claude`, sign in when asked, and close it. You do this once.'],
        ['OpenCode (checked on real runs)', 'Install it, then run `opencode --version`. Used also for your own model server (the Custom model option).'],
        ['Codex CLI', 'Run `npm install -g @openai/codex` (or install the Codex app). Check with `codex --version`. Sign in with `codex login` and finish in the browser it opens.'],
        ['Cursor CLI, Kiro CLI, Antigravity CLI, Devin CLI', 'Follow each maker\'s own install guide. Studio has not yet been checked on a real run with these, and Settings marks them.'],
      ] },
      { t: 'steps', items: [
        'Install your agent and sign in to it in a terminal, as in the table.',
        'In Studio open **Settings**, then **Coding agent**.',
        'Press **Select** on your agent. Studio looks for the program and saves your choice at once. A tag on the card says whether it was found.',
        'If it was not found, open the **Where it is installed** section. In PowerShell run `(Get-Command claude -CommandType Application -All | Select-Object -First 1).Source` (use your agent\'s command name) and paste the one line it prints into the path box. A path ending in .exe or .cmd both work.',
        'Choose a **Model** from the list the agent itself offers, and an **Effort**: low is quicker and cheaper, high is slower and more careful. Both save when you click. Leave them empty to use the agent\'s own defaults.',
        'Test it: **Settings, Check this computer** should show the coding agent as working. The agent name also shows at the top of every page.',
      ] },
      { t: 'warn', title: 'Only administrators change Settings', text: 'A developer sees Settings as view only (the navigation says so). If the agent has to be chosen or changed, ask an administrator. The choice is locked while the agent is working on a project.' },
      { t: 'note', title: 'Optional protected environment', text: 'On Windows, Claude Code and Codex can run through WSL inside a locked-down Linux environment (the switch "Run through WSL" in Settings). It is optional, needs WSL on the computer, and each agent must be signed in inside it once. If you do not use it, ignore it.' },
    ],
  },
  {
    id: 'first-project',
    title: 'Create your first project',
    summary: 'Upload, choose a pipeline, plan, approve, build.',
    blocks: [
      { t: 'steps', items: [
        'Choose **New project**. Add your requirements document. Studio accepts PDF, Word (.docx, .doc), Markdown and text files, and pictures (png, jpg, webp, tiff). It checks every file before it saves it.',
        'Give the project a name and choose what you are building with (Camunda 8, Camunda 7 and so on). For Camunda choose the version. Say whether the workflow should include an AI agent: choose No unless you need one.',
        'Press Create. Studio reads the requirements once and builds a map of them (the requirements graph). Everything after that works from the map.',
        'Open the project. The stages run left to right across the top. Open the current stage.',
        'A plan stage starts with a short interview: Studio asks the open questions one at a time with a recommendation and the reason. Your answers become the plan. Studio does not guess missing requirements.',
        'Read the plan, then **Approve** it. If you change an earlier approved plan, later work is marked stale and only the affected stages are redone.',
        'Code stages write and check the application. Studio may ask your permission before it downloads software or uses the internet; Decline or Accept in the chat.',
      ] },
      { t: 'p', text: 'Studio never deploys, starts instances or triggers workflows outside this computer unless you ask it to.' },
      { t: 'table', head: ['Pipeline', 'Where you start', 'Stages and what each produces'], rows: [
        ['Camunda 8', 'New project, engine Camunda 8', '1 Implementation plan (document). 2 BPMN and DMN models. 3 Backend plan. 4 Backend (Spring Boot). 5 Database design. 6 Database implementation (stages 5 and 6 are skipped if the app keeps no data). 7 Frontend (React). Then 8a code checks, 7b security review, 8b tests, and 9 live run on your local Camunda 8 Run. Plans and models need your approval.'],
        ['Camunda 7', 'New project, engine Camunda 7', 'The same shape: implementation plan, BPMN, backend plan, backend, database design and implementation, frontend, security review, tests, live run on Camunda 7 Run.'],
        ['Pega to Camunda 8', 'Migration, Pega tab: upload the Pega export (.zip), read its graph, then build', 'Studio imports the Pega plan as the already-approved Stage 1, then follows the Camunda 8 stages. The Pega files are read once.'],
        ['Pega to Camunda 7', 'Migration, Pega tab', 'A mapping matrix (every Pega workflow and step mapped to Camunda 7), then BPMN, backend plan, backend, database, frontend, security, tests.'],
        ['Camunda 7 to 8 migration', 'Migration, Camunda 7 to 8: type the path of your Camunda 7 project or upload files', 'Inventory and graph, assessment, models, forms, code plan, code migration, test migration, readiness. Your Camunda 7 project is only read, never changed. Data migration and cluster deployment run only after your own recorded approval. A green result shows which checks ran, not that the migration is correct.'],
      ] },
      { t: 'note', title: 'Where the work is', text: 'Each stage shows its documents, models, code and checks on the outputs plate beside the chat. The chat is where you answer questions and approve.' },
    ],
  },
  {
    id: 'keys',
    title: 'Keys and secrets',
    summary: 'Which keys exist, who makes them, where they live.',
    blocks: [
      { t: 'table', head: ['Key', 'Who creates it', 'Where it is kept', 'What you do'], rows: [
        ['Your sign-in (email and password)', 'An administrator creates the account', 'The company sign-in service', 'Sign in. Never share it.'],
        ['Coding agent sign-in', 'You, with the agent\'s own account', 'The agent keeps it', 'Sign in once in a terminal. Studio never sees it.'],
        ['Pega service key', 'Studio, automatically on first start', 'Studio\'s secret store', 'Nothing. It is generated and reused.'],
        ['Skills key', 'A developer creates it the first time; only administrators change (rotate) it', 'The company secret store', 'Sign in, with network access. After sign-in the secret store releases it to the app.'],
        ['AI model provider keys (only for workflows with an AI agent)', 'You get them from the provider', 'The secret store, saved from Settings, AI model providers', 'Paste the key into its field in Settings. A saved key is never shown again.'],
        ['Camunda Hub credentials (connector lists)', 'You get them from Camunda', 'The secret store, saved from Settings', 'Enter them in Settings, Connectors.'],
      ] },
      { t: 'warn', title: 'Never type a key into the chat', text: 'The chat is for answers and approvals. Keys go only into the Settings fields built for them. A key placed in a .env file or in Windows settings is ignored and the computer check names it as a warning.' },
      { t: 'note', title: 'About the skills key', text: 'The skills (the agent\'s instructions) are shipped encrypted. The company secret store releases the key to signed-in people according to their role (administrator or developer). Offline, or if the store cannot be reached, the skills stay locked and Studio asks you to sign in and connect. Removing your account or role stops further releases.' },
    ],
  },
  {
    id: 'people-access',
    title: 'People and access',
    summary: 'Roles, invitations and first sign-in.',
    blocks: [
      { t: 'p', text: 'Every person has exactly one role.' },
      { t: 'table', head: ['Role', 'Can do'], rows: [
        ['Administrator', 'Everything a developer can, plus the People page, changing Settings, and managing keys in the secret store.'],
        ['Developer', 'Build projects, answer questions and approve. Sees Settings as view only. Cannot open People.'],
      ] },
      { t: 'p', text: '**For administrators: invite a person.**' },
      { t: 'steps', items: [
        'Open **People**, then **Invite a person**.',
        'Enter the email address and choose the role.',
        'Either send the invitation email only, or also set a password yourself. If you set one, you can require a new password at first sign-in and tell the person the password yourself.',
        'Press **Send invitation** (or **Add person**). The invitation link works for three days, and the person sets a password on the sign-in page.',
        'A person who has not finished shows as "Invited". Use **Resend invitation** on their row.',
      ] },
      { t: 'p', text: '**First sign-in with a temporary password.** Sign in as in [First start](#/guide/first-start). If the administrator asked for a new password, the sign-in page asks you to choose one before you continue.' },
      { t: 'note', title: 'Wrong passwords', text: 'After 3 wrong tries the sign-in waits 90 seconds. Wait, then try again.' },
      { t: 'note', title: 'One-time setup in Keycloak (administrators)', text: 'The People page works only if the administrator\'s account may manage users in Keycloak, and Keycloak must be able to send email. If the page names a missing permission, see docs/keycloak-admin-setup.md.' },
    ],
  },
  {
    id: 'update-uninstall',
    title: 'Updating, backups and uninstall',
    summary: 'Get a newer version, keep your work, remove the app.',
    blocks: [
      { t: 'p', text: '**Update.** Close Orkest AI, run the newer setup file the same way as the first one. Back up your projects first (below). Check in Settings or after start that the project list is still there.' },
      { t: 'p', text: '**What to keep.** Your work is in these places. Copy them to somewhere safe from time to time.' },
      { t: 'table', head: ['Folder', 'What it holds'], rows: [
        ['`%LOCALAPPDATA%\\Programs\\Orkest-AI\\projects`', 'Generated projects: plans, models, code and approvals.'],
        ['`%LOCALAPPDATA%\\Programs\\Orkest-AI\\BRD`', 'The requirement files you uploaded.'],
        ['`%LOCALAPPDATA%\\Programs\\Orkest-AI\\backups`', 'What Studio keeps when you delete a project: approvals and history, requirements and documents (not generated code).'],
        ['`%USERPROFILE%\\.orkest-studio`', 'Studio\'s own settings, such as the coding agent you chose.'],
      ] },
      { t: 'p', text: '**Uninstall.** Windows Settings, Apps, Installed apps, Orkest-AI, Uninstall. It also removes the company certificate if you added it during install.' },
      { t: 'warn', title: 'Copy your projects before you uninstall', text: 'Your projects live inside the install folder. Whether the uninstaller leaves them has not been confirmed for this build, so copy the folders above first.' },
    ],
  },
  {
    id: 'troubleshooting',
    title: 'Troubleshooting',
    summary: 'Symptom, likely cause, what to do.',
    blocks: [
      { t: 'table', head: ['Symptom', 'Likely cause', 'What to do'], rows: [
        ['Blank or white window', 'Microsoft Edge WebView2 is missing or broken, or Studio stopped.', 'Install "WebView2 Runtime" from microsoft.com, then restart the app. If the start screen shows "Studio stopped", press **Try again** and open **Technical details**.'],
        ['"Port 4100 is already in use"', 'Orkest AI is already open in another window, or another program uses that port.', 'Close the other Orkest AI window (check the Task Manager), then press **Try again**. Your administrator can set a different port with the STUDIO_PORT setting.'],
        ['"Set up Orkest AI Studio" or "folder not found"', 'The installed app is damaged, or you ran the bare Orkest-AI.exe from a build folder.', 'Uninstall, then reinstall with Orkest-AI_<version>_x64-setup.exe. Never run the bare exe. "Choose the Orkest-AI folder" is only for developers.'],
        ['"Studio\'s screens have not been built yet"', 'A build that was assembled without its screens.', 'Reinstall from a complete setup file, or ask whoever built it.'],
        ['The sign-in page says it started in another browser window', 'An old build of the app.', 'Update to the newest setup file. Newer builds finish the sign-in in the app window.'],
        ['The window stays on "Finish signing in in your browser"', 'The sign-in finished in the browser but did not hand back.', 'Press **Back to sign-in**; if needed close and reopen the app and sign in again.'],
        ['Cannot reach the sign-in service (Keycloak)', 'No network or VPN, or the service is down.', 'Turn on the network or VPN. Studio tries again by itself. Then ask your administrator.'],
        ['Browser shows a certificate warning on sign-in', 'The company certificate authority was not added.', 'Add it with the administrator command in [Install](#/guide/install), or ask your administrator.'],
        ['"Sign-in is not set up yet"', 'This computer has no sign-in settings file.', 'Ask the administrator who prepared the app. A non-administrator cannot fix this.'],
        ['Invitation email failed', 'Keycloak cannot send email, or it is not set up.', 'The person is still added. Fix Keycloak email, then press **Resend invitation**. An error saying "HTTP method not allowed" (405) means a proxy or firewall in front of Keycloak blocks PUT and POST requests: ask whoever looks after Keycloak to allow them. A 500 means Keycloak itself failed: check its logs.'],
        ['The People page names a missing permission', 'The administrator\'s Keycloak account may not manage users.', 'See docs/keycloak-admin-setup.md, then sign out and in again.'],
        ['Coding agent not found', 'It is not installed, not signed in, or Studio cannot find its path.', 'Follow [Set up the coding agent](#/guide/agent): check the version in a terminal, press **Select** again, or paste the path.'],
        ['Skills are locked or unavailable', 'You are offline, signed out, or the secret store cannot be reached, or your account has no role for it.', 'Sign in, connect to the network or VPN, and retry. If it names a missing role or a key not yet provided, ask an administrator.'],
        ['The antivirus quarantines or blocks the app', 'A security product dislikes an unsigned app with built-in runtimes.', 'Do not turn the antivirus off. Ask your IT team to allow the install folder `%LOCALAPPDATA%\\Programs\\Orkest-AI`, then reinstall.'],
        ['"The app\'s skills could not be prepared"', 'The packed skills file is damaged or does not match the app.', 'Reinstall from a fresh setup file.'],
        ['Java or Maven reported missing', 'Not installed, or not on the PATH.', 'Install Java 21 or newer and Maven, open a new window of the app, and check again under Settings, Check this computer.'],
      ] },
    ],
  },
  {
    id: 'help',
    title: 'Where to get help',
    summary: 'What to send support, and what never to send.',
    blocks: [
      { t: 'p', text: 'Ask your administrator first. When you contact support, send:' },
      { t: 'list', items: [
        'What you were doing and what the screen said, as a screenshot.',
        'The text under **Technical details** on the start screen, when it shows one (the last lines Studio printed).',
        'The result of **Settings, Check this computer**.',
        'The setup file name and version (for example 0.1.0).',
        'Your Windows version.',
      ] },
      { t: 'p', text: 'Studio keeps its own files in `%USERPROFILE%\\.orkest-studio`, and each project keeps its approvals and history in the project\'s own `.agents` folder. The app does not write a general log file you need to collect.' },
      { t: 'warn', title: 'Never send secrets', text: 'Do not send passwords, keys, tokens, .env files, sign-in links or the skills key. Support will never ask for them. If you pasted one by mistake, tell your administrator so it can be replaced.' },
    ],
  },
];

/** Every id the guide offers, in order. */
export const GUIDE_IDS = GUIDE.map((s) => s.id);
