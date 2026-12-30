# Security model

a12s assumes the agent inside an agent computer may be confused or prompt-injected, and limits what it can reach and
change.

## Isolation

- The agent runs as uid 1000 on a read-only root filesystem with no privilege escalation, no added capabilities, no
  Docker socket and no host mounts unless the owner [attaches a folder](#attached-folders). Only the home drive,
  tmpfs and attached folders are writable.
- computerd runs as root with a minimal capability set (`CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL`) and
  `no-new-privileges`. Nothing else in the container runs as root.
- The journal and session record live in `/home/.a12s`, which the agent can neither open nor rename, so an agent
  can't read, edit or erase its own record.
- The harness comes from a read-only bundle. A prompt injection can't patch the harness and keep the patch across a
  sleep.
- Each agent computer and Service has its own isolated internal Docker network with isolated gateway mode. There is
  no direct path to host services, to other agent computers or to the Controller's owner API; the one way to an app
  on the host is an [external Service](services.md#external-services) the owner declares, through the proxy.
  Containers publish no ports.
- Agent computers and Services run under Docker's default seccomp profile, unless the Fleet sets
  `security.seccomp` on an agent computer (below).

## Seccomp

Some software in a custom image needs syscalls Docker's default profile blocks; Chromium's own sandbox, for example,
needs user namespaces (`clone`/`unshare` with `CLONE_NEWUSER`). `security.seccomp` gives one agent computer (or
every agent computer, from `defaults`) its own profile instead of turning that sandbox off:

```yaml
agent_computers:
  browser:
    image: ghcr.io/you/browser-agent:1
    security:
      seccomp: ./profiles/chromium.json     # relative to fleet.yaml
```

- **It replaces only the seccomp filter.** The agent computer keeps `no-new-privileges`, the same capabilities, the
  read-only root filesystem and everything else above. There is no privileged mode and no capability option.
- **Only the Fleet's owner sets it.** It comes from `fleet.yaml` or from an owner-token write through the SDK or the
  HTTP API, never from an image label or file, so a pulled image can't loosen its own sandbox. A prefix token's write
  that adds, changes or drops an agent computer's own `security.seccomp` is `403 forbidden`; it may change the rest of
  an agent computer the owner gave a profile, and remove it.
- **It travels inline.** In the Fleet file it is a path relative to the file (or the profile itself, as a mapping);
  `a12s up` reads the file and sends the profile's JSON. Through the SDK and the HTTP API, `security.seccomp` is the
  profile's JSON object; a path there is refused.
- **It is checked before anything changes.** `a12s up` and the Controller refuse a profile unless it is a seccomp
  profile in Docker's JSON format with only the known top-level fields (`defaultAction`, `defaultErrnoRet`, `architectures`,
  `archMap`, `syscalls`, `flags`), every syscall rule naming its syscalls and a valid `SCMP_ACT_*` action. Profiles
  that hand decisions to an outside process (`SCMP_ACT_NOTIFY`, `listenerPath`) are refused, and so is one that lists
  no syscalls with a default other than `SCMP_ACT_ALLOW`. Errors name the field:
  `agent_computers.browser.security.seccomp: ./profiles/chromium.json: …`.
- **It is visible.** The profile's sha256 is part of the agent computer's generation: changing the profile restages
  it at its next idle boundary, like any other change. `a12s up` prints `<name> runs with its own seccomp profile`,
  `a12s status` shows `seccomp sha256:…` on that agent computer's line, and its status in the API carries the digest
  as `seccomp`.
- A profile whose `defaultAction` is `SCMP_ACT_ALLOW` is accepted with a warning: it allows every syscall it does
  not list.

Start from [Docker's default profile](https://github.com/moby/profiles/blob/main/seccomp/default.json) and add only
what the software needs; the cookbook's
[browser-agent](https://github.com/coltonkirsten/a12s-cookbook/tree/main/examples/browser-agent) profile does that
for Chromium.

## Attached folders

[`attach`](fleet-file.md#attached-folders) mounts a folder of the machine running a12s into one agent computer. It
widens the boundary on purpose: the agent can read everything in that folder and, unless it is `readOnly`, change
and delete it. A prompt-injected agent can do the same, so attach only folders you would hand to the agent
yourself, keep them under version control, and use `readOnly: true` for anything it only needs to read.

- **Only the Fleet's owner sets it.** It comes from `fleet.yaml` or from an owner-token write. A prefix token's write
  that adds, changes or drops an agent computer's `attach` is `403 forbidden` (it may change the rest of one the owner
  gave a folder, and remove it); a narrow token, the gateway's included, can't write agent computers at all.
  `defaults` can't carry it, so code that creates agent computers never gets a host folder by accident.
- **Only the owner picks its image.** computerd runs as root, so the image decides what root can do to a writable
  host folder (on Linux, leave a setuid-root file in it). A prefix token's write that changes the image of an agent
  computer with an attached folder is `403 forbidden`.
- **Only that folder.** It is mounted at `/home/agent/<name>` and nothing above it is reachable. The checks are on
  the path, compared without case (macOS folders are case-insensitive):
  - Every write (CLI, SDK, HTTP API) refuses `/`, a path ending in `.sock`, any path with a `.docker` component,
    and `/run`, `/var/run`, `/private/var/run`, anything inside them and the folders that contain them.
  - `a12s up` also follows symlinks first, so those checks see the real folder, and refuses `~/.a12s` (every
    Fleet's owner token) and `~/.docker`, anything inside them and the folders that contain them, the home
    directory itself included. The Controller doesn't know your home directory: code that writes `attach` through
    the SDK or the HTTP API must not send one of those folders itself.
- **Everything else stays.** The agent computer keeps its user, capabilities, read-only root filesystem, seccomp
  profile and egress policy. `readOnly: true` makes the mount read-only in the kernel; the agent can't remount it.
- **Kept paths stay inside.** Each `keep` path is a drive of its own mounted over that path, so what the agent
  installs there (`node_modules`, `.venv`) never reaches the host folder. computerd hands only the root of each
  such drive to the agent, after checking that it is exactly a mount point below its home.
- **A mount can't be steered.** Docker follows a symlink at a mount's path, so an agent could leave
  `/home/agent/<name>` as a link to a root-only directory before the folder is attached. computerd checks, before it
  writes anything, that every attached folder and kept drive is mounted exactly at its own path, and otherwise
  refuses to start.
- **It is visible.** `a12s up` prints `<name> has <folder> at /home/agent/<name> (read-write)` for each one.

## Egress

Every agent computer's and Service's only route out is the Controller's validating egress proxy.

- Only hosts in `egress.allow` (plus the harness bundle's sign-in hosts) are reachable, over HTTPS (CONNECT to
  port 443). Plain `http://` to the internet is refused.
- The proxy resolves names itself and rejects private, link-local and cloud-metadata addresses and DNS rebinding.
  Raw UDP, external DNS and SSH are blocked; agents use HTTPS for git.
- A denied request becomes a `diagnostic` event in the agent computer's journal, so you see exactly what was blocked.
- `allow: ["*"]` permits any public host on any port, for experiments. Private and metadata addresses stay blocked.
  It's shown on every status line.
- Services reach other Services only through `uses:`, checked by the proxy before and independently of egress
  policy; see [Services](services.md#grants-and-reachability).
- On every plain-HTTP request it forwards to a Service the proxy sets `A12s-Caller` to the calling agent computer or
  Service, after removing any copy the caller sent, so a Service can tell callers apart without a secret per
  caller. It refuses a tunnel (`CONNECT`) to an `http` port, where a caller could write the header itself; a `tcp`
  port is tunneled and carries none ([Services: Caller](services.md#caller)).
- An [external Service](services.md#external-services) is the one route to an address outside the Fleet that
  egress policy doesn't decide: the owner names its host, agent computers that `uses:` it reach only its declared
  ports, over plain HTTP, and the Controller dials it. Private addresses are allowed there, since the owner chose it.

## Identity

- The Controller is a built-in certificate authority. Each agent computer and Service start gets a fresh certificate with
  a typed identity (`a12s://<fleet>/<kind>/<name>/<generation>`). The Controller accepts a certificate only while it
  is the live one for a running container; it is revoked before every stop, so a copied key is refused once the
  container stops.
- The Controller talks to computerd over mutual TLS.
- The owner API listens on `127.0.0.1` with a random bearer token in `~/.a12s/<fleet>/controller.json` (0600).
  On GCE, `api: { listen: internal }` also serves it on the Controller VM's internal address, over TLS only, with a
  certificate from the fleet's CA ([GCE driver](drivers/gce.md#reaching-the-api-from-the-vpc)).
- `a12s gateway` listens on `127.0.0.1`, answers only loopback host names, and needs a key made for each run (a
  cookie after the printed link is opened, or a bearer token) before it forwards `/v1/` with its scoped token.
- Other programs get one of the [tokens](#tokens) below instead of the owner token.
- Inside the Fleet, Services and agent computers call the Controller with their certificates and can do only what their
  `grants` say. Messages carry `via`, the authenticated principal, which no caller can set.

## Tokens

Three kinds of bearer token call the owner API:

- **The owner token** (the CLI, the console, `~/.a12s/<fleet>/controller.json`) may do everything.
- **A prefix token** (`a12s token create bizapp --prefix biz-`) gives an app its own lane. For agent computers,
  Services and credentials whose names start with `biz-` it may do everything the owner can: create, read, change,
  remove, send, read inboxes and events, sleep, wake, stop, shell and logs. Outside the prefix it
  sees and does nothing:
  - Reads are filtered: status, the agent computer and Service lists and the credential list show only names inside
    the prefix (status drops Fleet-wide warnings and orphans). Naming anything outside is `403 out_of_prefix`.
  - What its agent computers and Services point at must be inside the prefix too: `grants.send` and `uses`,
    including what they inherit from `defaults`. A default that points outside makes the write fail with
    `out_of_prefix`; the agent computer's own value (`grants: {send: []}`) overrides it.
  - It can't read or change the whole Fleet (`GET`/`PUT /v1/fleet`), so not `defaults`, and it can't create, list
    or remove tokens. It lists the drives of its names and removes only orphaned ones (see below).
  - Its specs may name any credential, so its agent computers can use the owner's keys without seeing them. It may
    set and remove only credentials whose names start with its prefix.
  - It can't set a seccomp profile (`security.seccomp`) or attach a host folder (`attach`): both widen the sandbox,
    so only the owner sets them. A write that adds, changes or drops either is `403 forbidden`.
  - It can't create, change or remove an [external Service](services.md#external-services), which points agents at
    an address outside the Fleet (`403 forbidden`); its agent computers may still `uses:` one in its prefix.
- **A narrow token** (`a12s token create dash --actions status,events --agent-computers a,b`) may make only those
  actions (`send`, `inbox`, `status`, `events`, `power`, `stop`, `drives`) on those agent computers (names, `biz-*`
  for every name starting with `biz-`, or `*`). It can't change the Fleet. Use it for read-only dashboards and
  webhooks; `a12s gateway` uses one.

Removing a drive destroys data, so a token other than the owner's (a prefix token, or a narrow token with `drives`)
removes only an **orphaned** drive: one whose agent computer or Service the Fleet no longer declares, and that
nothing has attached. A drive of a declared agent computer, asleep or awake, is `409 in_use`. A narrow token reaches
home and keep drives of its agent computers, never a Service's state drive. A cleanup job gets the least it needs
with `a12s token create janitor --actions drives --agent-computers 'biz-*'`.

Inside a prefix token's lane, egress (`allow: ["*"]` included), image and resources are its call, and its agent
computers can use any stored credential; only the seccomp profile and attached folders stay with the owner. One rule, the prefix, is easier to get
right than a dozen limits, and it leaves an app free to shape its own agent computers. Treat a prefix token like the
owner token for the agent computers it creates, and give it only to programs you trust that far. What it can't do is
reach, read or change anything outside its prefix.

## Secrets

See [Credentials](credentials.md). In short: in the Controller's state volume (`credentials.json`, 0600), on tmpfs
in the container, never in an image, config, argv or on a drive. Anyone with access to Docker can read the stored
file. No API call returns a value: `GET /v1/credentials` lists names only.

**The Claude login never enters an agent computer.** The egress proxy adds it to requests to the Claude API
([how](credentials.md#the-claude-login-stays-on-the-controller)), so an agent can use the model as that login but can't
read, copy or send the login anywhere. The login is in no log, event or error. Every other credential an agent computer
names is readable by its agent.

Claude Code can give each command it runs a token to its own session's message socket. a12s doesn't use that socket and
keeps Claude Code from opening it, so there is no such token.

## Inbox bodies are untrusted

Every Message body is rendered as untrusted data inside nonce-tagged frames, after a fixed safety block that tells
the agent so. See [Inbox](inbox.md#what-the-agent-sees).

## Honest limits

- Containers share the host kernel. Tenants that are hostile to each other need a sandboxed runtime (gVisor, Kata).
- Any host on an allowlist is a possible exfiltration channel.
- The agent approves its own tool calls inside its agent computer.
- MCP config the agent writes to its home drive (and a cloned repo's `.mcp.json`) is loaded after
  `restart_harness`.
- A Service program can copy its own secret into its state drive; choose Service programs the way you choose MCP
  servers.
- An agent can spend its Claude login: anything it runs can call the model through the proxy. Limit that with the
  login's own limits (a Claude Console spend limit, for an API key).
- Every credential but the Claude login is readable by the agents that name it, so give each the narrowest key that
  works. A credential file is still a file: the certificate registry and per-start lifetime limit the damage of a copied
  key, but can't prevent the copy.
