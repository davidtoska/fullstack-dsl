# Into production

For the application that [the Go target](go-target.md) generates. The `README.md` in the generated folder has the same settings and commands, with your application's own name and clients.

- [Before you start](#before-you-start): a checklist
- [Build and start](#build-and-start)
- [TLS and a proxy](#tls-and-a-proxy)
- [The first workspace](#the-first-workspace)
- [In a container](#in-a-container)
- [Settings](#settings)
- [Watching it](#watching-it)
- [Backup and restore](#backup-and-restore)
- [Upgrading](#upgrading)
- [What you must see to yourself](#what-you-must-see-to-yourself)

## Before you start

- [ ] `--check --typecheck --targets go` gives no errors, and you have read every warning. A warning is something the application does not do.
- [ ] The specification and the generated `.fullstack-dsl.json` are under version control.
- [ ] TLS is in front of the application, and `-public-url` is set to the `https://` address.
- [ ] `-trusted-proxies` names the proxy.
- [ ] The database is on a local disk, in a folder only the application's user can read.
- [ ] `backup` runs on a schedule, and the copies leave the machine.
- [ ] You have restored a backup once.
- [ ] Something looks at `/readyz`, and at how much room the disk has.
- [ ] `-timezone` is set, or `i18n.defaultTimezone` in the specification.
- [ ] You have signed in as each role and seen what it sees.

## Build and start

This needs Go 1.26 or later, on the machine that builds. The machine that runs it needs nothing.

```bash
npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --targets go --out generated
cd generated/app
go build -o app .
./app -addr 127.0.0.1:8080 -db /var/lib/desk/app.db
```

`app` is one file, with pages, styles and database schema inside. It makes the database at the first start.

**One process per database file.** SQLite takes one writer at a time and needs a local disk, not a network share. Failed sign-ins are counted in memory. If one machine is not enough, this target is not for you.

## TLS and a proxy

The application speaks plain HTTP. Put a proxy in front that ends TLS and passes on the `Host` header. With Caddy:

```text
desk.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

```bash
APP_PUBLIC_URL=https://desk.example.com APP_TRUSTED_PROXIES=127.0.0.1 ./app -db /var/lib/desk/app.db
```

- **`-public-url`** with `https` makes browsers send the cookies over HTTPS only, and stay on HTTPS. Without it the log warns you when the application can be reached from other machines.
- **`-trusted-proxies`** lets the application believe the proxy about where people come from. Without it everyone seems to come from one address, and the limit on sign-in attempts per address is raised to 2000, so that a crowd is not shut out together. Anyone who reaches the application through the proxy can then hold back someone else's account by guessing its password, and anyone on a private network can get the higher limit by sending the header themselves.

## The first workspace

Whoever makes the first workspace becomes its administrator. Where sign-up is closed, or there is a single organisation, that is the first visitor. The page therefore asks for a setup code: the log says where to go, with the code in the link. Only on your own machine do you just open the page, as long as nothing points to a proxy: no `-public-url`, `-trusted-proxies` or `-secure-cookies`, and a request made to the machine's own address. Choose the code yourself with `APP_SETUP_TOKEN` if the log is hard to get at.

With open sign-up anyone may make a workspace of their own, so no code is asked for, and `APP_SETUP_TOKEN` has no effect.

Whether more workspaces can be made is decided by `signup` at level 3, or `allowSelfServiceSignup` at the other levels.

There is no email. An administrator adds a member with a temporary password, which must be replaced at the first sign-in. If the administrator is locked out:

```bash
./app -db app.db reset-password kari@example.com
```

## In a container

The generated folder has a `Dockerfile`. It builds the program and puts it in an image without a shell, run by an ordinary user, with the database under `/data`:

```bash
docker build -t desk generated/app
docker run -p 127.0.0.1:8080:8080 -v desk-data:/data -e APP_PUBLIC_URL=https://desk.example.com desk
```

This `Dockerfile` is checked as text, but has not been built as part of the project's own tests. Try it before you rely on it.

## Settings

Every flag can also be set in the environment, and a flag given wins.

| Flag | Environment | Meaning |
| --- | --- | --- |
| `-addr` | `APP_ADDR` | Address to listen on. By default `127.0.0.1:8080` |
| `-db` | `APP_DB` | The database file. By default `app.db` |
| `-public-url` | `APP_PUBLIC_URL` | The address people use, such as `https://desk.example.com`. **Set this** |
| `-secure-cookies` | `APP_SECURE_COOKIES` | Only send cookies over HTTPS, also without `-public-url` |
| `-trusted-proxies` | `APP_TRUSTED_PROXIES` | Addresses or networks of the proxies in front, with commas between |
| `-setup-token` | `APP_SETUP_TOKEN` | The setup code, instead of one made up at start. Without effect where sign-up is open |
| `-timezone` | `APP_TIMEZONE` | The zone times are shown and read in, such as `Europe/Oslo`. By default the specification's, then the server's own, which in a container is UTC |
| `-api-origins` | `APP_API_ORIGINS` | Other origins whose pages may call the [JSON API](go-target.md#the-json-api) |
| `-log-format` | `APP_LOG_FORMAT` | `text` or `json` |
| `-shutdown-timeout` | `APP_SHUTDOWN_TIMEOUT` | How long requests may take to finish when the program is stopped. By default `8s` |
| `-version` | | Print the version, and stop |

## Watching it

- `GET /healthz` answers while the program runs. `GET /readyz` answers 200 when the database can be read, and 503 while the program stops. Neither shows whether the disk has room.
- The log goes to stderr. Each request gives a line with its id, route, status, duration, and the ids of the user and the workspace. It holds neither the address nor what was searched for.
- The id is also in the header `X-Request-Id`, and on the page people see when the fault is the server's.
- Failed sign-ins are logged with the email address and where they came from. Treat the log as personal data.
- Administrators see sign-ins, and changes to members, under *Security log*. Entries are kept for a year.

Sign-in is held back after 8 failed attempts in ten minutes for one account from one address, and after 100 from one address. Behind a proxy that `-trusted-proxies` does not name, the last limit is 2000.

## Backup and restore

```bash
mkdir -p backups
./app -db app.db backup backups/app-$(date +%F).db
```

This writes a complete copy, also while the application runs, and checks it. It never overwrites a file.

**Do not copy `app.db` itself** while the application runs. The latest changes are in `app.db-wal`, and a copy without them opens as if nothing were missing.

A backup holds everything the database does, password hashes too. Guard it as you guard the database.

To restore: stop the application, delete `app.db`, `app.db-wal` and `app.db-shm`, and put a copy of the backup where `app.db` was.

## Upgrading

1. Change the specification, generate, and build.
2. Try it on a copy: `./app -db copy.db migrate -dry-run`. Make the copy with `backup`.
3. Stop the old version. It must not overlap with the new one.
4. Start the new one. If the tables have changed, it writes a backup beside the database (`app.db.before-….bak`) and changes them in one transaction: all of it, or nothing.

New entities, optional fields, fields with a default, enum values, roles and indexes need nothing from you.

What would lose or invent data is refused. You get a list of every table and column, how many rows it concerns, and what to do. The old version can still use the database. You decide with:

```bash
./app -db app.db migrate -rename tickets.title=subject          # a column
./app -db app.db migrate -rename tickets=cases                  # a table
./app -db app.db migrate -rename tickets.priority.urgent=high   # a value of an enum, or a role
./app -db app.db migrate -allow-data-loss                       # delete what has no place any more
```

`-rename` can be repeated, and combined with `-allow-data-loss`. A dry run takes the same flags.

Good to know:

- **Rows that break a new rule** have no way through: a tighter limit, something that is now unique, a required field with no default. Correct the rows with the old version first, or loosen the specification.
- **Rows that break a new reference** are found during the change, not by `-dry-run`. Everything is then rolled back, and you are told how many.
- **A text cannot be renamed to a reference.** The list does not suggest it: a reference holds the key of another record, and a company's name is not one. Make the records in the new version, and give the old texts up.
- **Text that becomes a number** is refused when it is no number, or would be another one. With `-allow-data-loss` a number that does not fit gets the nearest value, and what is no number becomes empty. If the field is required, there is no way through but correcting it first. The list says how many there are of each.
- **Fewer decimals** in a field are refused when a number there has more than the field now holds. `-allow-data-loss` rounds to the nearest. More decimals always fit. When a floating-point number becomes a decimal, only its first 15 digits count: what comes after them is there because a computer cannot write 0.1 exactly.
- **Workspaces are never joined.** If the new version does not keep records apart by workspace, and the database has more than one, the upgrade is refused whatever flags you give. With one workspace nothing is asked.
- **A single organisation cannot become several workspaces** when it has records. Nothing in them says which workspace they belong to, and in a wrong one nobody would see them. The upgrade is refused, also when you rename a column to `tenant_id`, unless that column holds the ids of workspaces. Decide this before you put real data in.
- **The trait `owned` cannot be added** to an entity that has records, since they have no owner. Leave the trait out, or begin with an empty database. The other traits can be added at any time.
- **Workspaces without a plan get the first one**, and the list says how many. That is every workspace from before the specification had plans. What they already have over a limit stays; only new records and members are held back.
- **Someone else may write, or migrate, meanwhile.** The plan is made again once the database is locked, and nothing is changed if the tables are no longer the same.
- **A change of meaning is not seen** when the column stays the same. A text field that becomes a date is stored the same way, and what is in it is not checked.
- **The history** of a renamed entity stays under its old name.
- **To go back**, restore the backup and start the old version.

## What you must see to yourself

The application does not have:

- email: no invitations, and no "forgot my password"
- a second factor
- a way to change a workspace's plan, or to delete a workspace
- deletion of old audit entries
- jobs, schedules, webhooks and commands from the specification

[go-target.md](go-target.md#what-it-does-not-do-yet) has the full list.
