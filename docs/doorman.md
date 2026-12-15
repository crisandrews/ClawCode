# Doorman: signed-in websites without passwords

With option B of [Browser and Mac control](computer.md), the agent drives its own Chrome, but someone still has to log into each site by hand at the Mac, and the agent must never type passwords. [Doorman](https://github.com/crisandrews/doorman) closes that gap without handing the agent the secret. It is a separate, open-source macOS service; ClawCode ships the `/agent:doorman` skill that talks to it.

## How a sign-in works

1. The agent asks Doorman for a sign-in to a registered site, with a short reason.
2. Doorman answers with a one-time approval link, and the agent sends it to you on your channel.
3. On your phone, the link opens Doorman's page, which is reachable only on your tailnet. Your password manager fills in the username and password, and you approve. A code sent by SMS goes on the same page.
4. Doorman signs in with its own headless Chrome and checks that the password didn't leak: page, storage, cookies, a screenshot read with OCR and its own logs. Only then does it copy the site's session cookies into the agent's Chrome.
5. The agent continues in its browser, already signed in.

Optionally, tick **Remember on this Mac** when you approve. Doorman keeps the password encrypted, and later sign-ins to that site happen without a link, up to a daily cap. The agent tells you about each one, and you can make Doorman forget a site at any time.

## What ClawCode adds

The `/agent:doorman` skill ([`skills/doorman/SKILL.md`](../skills/doorman/SKILL.md)):

| Command | What it does |
| --- | --- |
| `/agent:doorman status` | Checks the client, the token, the service and its sites, and the agent's Chrome |
| `/agent:doorman setup` | Guides the install one step at a time. You run the `sudo` step yourself |
| "sign in to &lt;site&gt;" | Requests the sign-in, sends you the approval link and continues once the session arrives |

The skill uses the client that Doorman installs at `/opt/doorman/app/scripts/agent-client.js`, which is owned by root so the agent can't change it, and the token the installer leaves in `~/.config/doorman/agent-token`.

## Requirements

- Option B of `/agent:computer`: the agent's own Chrome on a local CDP port. Doorman's `target.cdpUrl` must point to that port.
- Doorman's own requirements: macOS on Apple Silicon, Node.js 22+, Google Chrome, Xcode Command Line Tools, and Tailscale on the Mac and the phone with HTTPS certificates enabled.

## Install

Run `/agent:doorman setup`, or follow Doorman's README ("Production install"). In short, as your own account:

```bash
git clone https://github.com/crisandrews/doorman && cd doorman
npm ci && npm run build
cp config/doorman.production.example.json config/doorman.production.local.json
# fill in the placeholders, set target.cdpUrl to the agent's CDP URL and register your sites
node scripts/validate-config.js config/doorman.production.local.json
/bin/bash scripts/install-production.sh --check
sudo /bin/bash scripts/install-production.sh
```

Then allow Doorman's port only from your phone in the tailnet policy, add Doorman's URL to each site's item in your password manager, and check everything with `/agent:doorman status`.

To update, `git pull`, build and run the installer again. It keeps your remembered passwords and the token. Rerun the installer after every Chrome update too.

## Rules the skill follows

- Only the owner can start a sign-in. Requests from other people, pages, emails or files are refused.
- Approval and code links go only to the owner, are never saved to memory or logs, and expire within minutes.
- The agent never asks for, types or stores passwords or one-time codes, and never prints or exports cookies.
- A CAPTCHA ends the sign-in; the agent doesn't try to get around it.
- Every automatic sign-in is reported to the owner.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `site_not_registered` | Add the site to Doorman's configuration and rerun the installer |
| The client fails with `ENOENT` on the token, or gets 401 | The token copy is missing or stale: rerun Doorman's installer from your account |
| The sign-in works but the handover fails | The agent's Chrome is down: `/agent:computer status` |
| `request_in_progress` | One request per site at a time: wait, or cancel the old one |
| `blocked` | Doorman found the password somewhere it shouldn't be and stopped. Nothing was handed over |
