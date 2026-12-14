# Deploy

Fuochista is a plain Docker image (see `Dockerfile`) deployed as the Dokku app `fuochista` on the household VPS (ADR 0002). Self-hosters use `docker-compose.yml` with the same environment variables.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `SESSION_SECRET` | yes | Signs the session cookie, at least 32 characters. |
| `SECURE_COOKIES` | no | `true` by default; `false` only for plain-HTTP local use. |
| `DATABASE_PATH` | no | The SQLite file. The image defaults to `/data/fuochista.db`. |
| `PORT` | no | The image listens on 5000. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | no | Web Push keys from `npm run vapid-keys`. Without them push is off. Generate them once: new keys invalidate every phone's subscription. |
| `VAPID_SUBJECT` | with the keys | A `mailto:` or `https:` contact the push services can reach. |

## First deploy on Dokku (once)

On the VPS:

```sh
dokku apps:create fuochista            # already done in the VPS prep
dokku domains:set fuochista fuochista.fabiolazzaroni.dev
dokku storage:create fuochista
dokku storage:mount fuochista /var/lib/dokku/data/storage/fuochista:/data
dokku config:set --no-restart fuochista SESSION_SECRET="$(openssl rand -base64 48)"
# Push: run `npm run vapid-keys` on the dev machine, then
# dokku config:set --no-restart fuochista VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:...
dokku ports:set fuochista http:80:5000 https:443:5000
dokku git:set fuochista deploy-branch main
```

From the dev machine:

```sh
git remote add dokku dokku@<vps>:fuochista
git push dokku <branch>:main
```

Dokku commands from the dev machine run over SSH as `ssh dokku@<vps> <command>` (the deployer's key is already registered with Dokku, no sudo needed). On Windows, load the key into the Windows `ssh-agent` and make git use the Windows OpenSSH client, since Git for Windows' bundled `ssh` doesn't see that agent: `$env:GIT_SSH_COMMAND = "C:/Windows/System32/OpenSSH/ssh.exe"`.

Then create the household accounts on the VPS:

```sh
ssh -t dokku@<vps> run fuochista node src/cli/create-user.ts <username>   # prompts for the password (hidden)
```

The SQLite file lives in `/var/lib/dokku/data/storage/fuochista` on the host, so it survives redeploys. TLS comes from the letsencrypt plugin: it was enabled during the VPS prep; on a fresh app run `dokku letsencrypt:enable fuochista` after the first deploy.
