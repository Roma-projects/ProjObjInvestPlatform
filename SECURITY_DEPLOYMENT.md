# Security deployment notes

The repository has no Kubernetes workload, Ingress, NetworkPolicy, StorageClass, or Secret manifests. Compose hardening is configured in the repository; cluster controls below must be applied to the actual cluster before exposing it.

## Kubernetes TLS and network boundaries

- Configure a TLS certificate on the public Ingress, redirect HTTP to HTTPS, and set HSTS at the TLS edge. Point the Ingress Service to Nginx port `8080`.
- Restrict Nginx to traffic from the Ingress/load balancer. The Ingress must overwrite `X-Forwarded-Proto` and `X-Forwarded-For`; add only its real source CIDRs to `nginx/trusted-proxies.conf`. Otherwise client IP rate limits will see the proxy address, or forwarded headers could be spoofed.
- Ingress TLS termination encrypts browser→Ingress only. It does not encrypt Ingress→Nginx or pod-to-pod connections. Use a service mesh with strict mTLS for all service traffic, or configure TLS on each backend and point service URLs/DSNs at verified TLS endpoints. Keep certificate verification enabled and provide the right CA bundle.
- Apply default-deny NetworkPolicies in the application namespace and allow only the required flows: Ingress→Nginx; Nginx→Gateway/Notification; Gateway→API services; each service→its own database/cache plus the required broker and external providers. Database, Redis, and RabbitMQ services should have no public Service or host port.
- Store JWT, service-to-service and datastore passwords in Kubernetes Secrets backed by encryption at rest/KMS and narrow RBAC, or an external secret manager. Enable encryption at rest for etcd and persistent volumes at the cluster/provider layer. Docker named volumes in local Compose are not encrypted.

The application URL settings accept HTTPS/TLS schemes (`https://`, `rediss://`, `amqps://`, Mongo `tls=true`, and PostgreSQL `ssl=require`) so they can target TLS-enabled cluster services. Compose defaults use private bridge networking for development and do not provide end-to-end service mTLS or encrypted volumes.

### What Compose exposes and encrypts

- `nginx` is the public HTTP entry point on `${HTTP_PORT:-8080}`. Compose serves local development over plain HTTP; it is not a production TLS terminator.
- MongoDB and RabbitMQ Management are published only on host loopback (`127.0.0.1:${MONGO_PORT:-27017}` and `127.0.0.1:${RABBITMQ_UI_PORT:-15672}`). They are reachable from the Docker host, not from remote hosts by default. PostgreSQL, Redis, RabbitMQ AMQP, Tinode, and application ports have no host port mapping.
- App containers join the private `backend` bridge; Nginx joins both `edge` and `backend`. These are Compose network boundaries, not per-service NetworkPolicies: peers on `backend` can generally reach one another. Use Kubernetes NetworkPolicies or a firewall/service mesh for per-workload allow-lists.
- PostgreSQL starts with TLS enabled and generated self-signed server material in `postgres_tls`. Tinode uses HTTPS internally with certificate verification enabled at Nginx. Do not interpret this as universal verified TLS: most Compose PostgreSQL application DSNs and RabbitMQ/MongoDB URLs use their non-TLS schemes, and Compose does not configure service mTLS. Configure verified TLS and CA trust explicitly for production endpoints.
- `postgres_data`, `mongo_data`, `redis_data`, and `rabbitmq_data` hold datastore state. `public_uploads`, `private_uploads`, `auth_avatars`, `parsers_storage`, and `messaging_uploads` hold files. `postgres_tls` and `tinode_tls` hold generated certificates/keys. None of the Docker volumes is encrypted by Compose.

## Fresh local deployment / destructive reset

Use this only when intentionally discarding **all** data for this Compose project. The reset deletes PostgreSQL and MongoDB records (including users, listings, moderation cases, messages, and catalog), Redis state, RabbitMQ queues, uploaded files, parser/Tinode media, and generated TLS certificates in the project's named volumes. It does not rotate `.env` secrets or delete images. Back up anything that must survive first.

Run from the repository root in PowerShell 7. The command sequence removes only resources belonging to the Compose project `real-estate-business-platform`; it does not run a global Docker volume prune.

```powershell
docker compose config --quiet
if ($LASTEXITCODE -ne 0) { throw 'Compose configuration is invalid; refusing destructive reset.' }

docker compose down --volumes --remove-orphans
if ($LASTEXITCODE -ne 0) { throw 'Could not stop/remove this Compose project.' }

# Rebuild every locally-built service from current source and refresh base images.
docker compose build --pull --no-cache
if ($LASTEXITCODE -ne 0) { throw 'Image build failed; do not start the deployment.' }

# Creates clean volumes. Compose waits for TLS generation, PostgreSQL/MongoDB,
# bootstrap jobs, permissions, and service health checks using depends_on.
docker compose up --detach --force-recreate --remove-orphans
if ($LASTEXITCODE -ne 0) { throw 'Compose deployment did not start successfully.' }

docker compose ps --all
docker compose logs --tail 100 postgres-bootstrap mongo-bootstrap volume-permissions
```

Before running the reset, verify `.env` and every service-local `.env` referenced by Compose. Generate missing local values once with `pwsh -ExecutionPolicy Bypass -File scripts/generate-local-secrets.ps1`; do not use `-Rotate` as part of a volume reset unless rotating credentials is separately intended. Existing `.env` values are preserved, and database bootstrap provisions fresh roles/users from those values. The repository's legacy Mongo migration job is **not** part of this fresh-volume procedure: `mongo` initializes its root account on an empty volume, then `mongo-bootstrap` creates service-specific users. Do not run the legacy unauthenticated-volume migration against a newly initialized authenticated database.

Validation after startup:

```powershell
docker compose ps --all
docker compose exec postgres pg_isready -U $((Select-String '^POSTGRES_USER=' .env).Line.Split('=', 2)[1])
docker compose exec mongo mongosh --quiet --username $((Select-String '^MONGO_ROOT_USERNAME=' .env).Line.Split('=', 2)[1]) --password $((Select-String '^MONGO_ROOT_PASSWORD=' .env).Line.Split('=', 2)[1]) --authenticationDatabase admin --eval "db.adminCommand('ping').ok"
Invoke-WebRequest http://localhost:8080/health
```

The database checks above use values from the local root `.env`; do not paste their output or `.env` contents into issue trackers. A running container is not by itself a successful health check: inspect `docker compose ps --all` and service logs for failed health checks or bootstrap jobs.

## Pod security context

All Python Docker images run as UID/GID `10001`, with a read-only root filesystem, no privilege escalation, dropped Linux capabilities, and writable `/tmp` only in Compose. Nginx uses the unprivileged image. Tinode runs as UID/GID `1000:1000` (matching its TLS and uploads ownership) with no-new-privileges and all capabilities dropped. Its upstream entrypoint writes under `/opt/tinode`, `/var/log`, and `/botdata`, so the image assigns those runtime paths to that non-root user; its root filesystem remains writable. For Kubernetes, use writable volumes for the required Tinode runtime paths or provide a wrapper before enforcing `readOnlyRootFilesystem`. Apply the equivalent settings to every other container and init container:

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  seccompProfile:
    type: RuntimeDefault
  capabilities:
    drop: ["ALL"]
```

Set `fsGroup: 10001` or use a narrowly scoped volume-permissions init container for Listing uploads, Auth avatars, and Parser storage. Nginx uses UID `101`. Do not run the application containers privileged.

## Application protections in this repository

- Auth signs access/refresh JWTs with an RSA private key; only Auth receives it. Gateway has the corresponding public key and verifies RS256, so compromise of Gateway or another API service does not permit token signing. Gateway checks account blocks and moderator roles, strips caller-supplied identity headers, and uses a different 256-bit service token for each downstream. Auth↔Moderation and Listing↔Moderation use separate service tokens.
- The switch from HS256 invalidates existing access, refresh, and email-verification JWTs. Deploy the matching key pair to Auth and Gateway together; users must sign in again after deployment.
- Auth email verification uses an 8-digit one-time code bound to a short-lived challenge cookie, invalidates prior codes, allows five invalid guesses per challenge, and limits verification requests by IP. Email delivery has its own per-address limits.
- PostgreSQL roles/databases, MongoDB users/databases, and Redis ACL users are separated by service. Bootstrap jobs migrate existing PostgreSQL ownership and create MongoDB application users without removing data. Tinode is initialized by its upstream `init-db`: `tinode_app` has PostgreSQL `CREATEDB` (not superuser) and an empty `tinode_app` bootstrap database, because Tinode first connects to the username-named default database before creating `tinode_db`. Tinode's generated config is written under the container's writable `/tmp`; review `CREATEDB` if sharing a PostgreSQL cluster.
- User values in SQLAlchemy operations are bound parameters. The few fixed SQL statements in migration bootstrap are constants; the moderation database name is restricted to alphanumerics/underscore before quoting.
- Public raster uploads are decoded and re-encoded, limited to 25 million pixels, and stripped of metadata. PDF/MP4/MOV signatures are checked; uploads are streamed with size limits and IP rate limits.
- Python dependencies still use broad lower-bound requirements rather than a committed lockfile. CI must resolve and run an automated vulnerability audit on every dependency update and on a schedule; a successful audit is required before release.

## Existing MongoDB volume migration (preserve data)

The previous Compose configuration used MongoDB without authentication. Before recreating `mongo` with `--auth`, use the existing running MongoDB container (still on the old, unauthenticated Compose configuration) and the new root `.env` values:

```powershell
docker compose run --rm --no-deps mongo-legacy-auth-migration
docker compose up -d --force-recreate mongo
docker compose up --build -d
```

The migration job creates the MongoDB admin user and per-database application users in the existing data volume. It is idempotent. If the unauthenticated MongoDB container is already stopped, start the old configuration first; do not start an old data volume with `--auth` before the first admin user has been created.

For a **preserve-data** upgrade, `postgres-bootstrap` runs on startup and creates/upgrades the app roles, databases, and ownership in place. It does not drop databases or volumes. Do not use that migration procedure together with the destructive fresh-volume reset above.

## Dependency audit

Requirements are not pinned, so this repository cannot claim a fixed CVE inventory. Resolve compatible versions into a reviewed lockfile and run `pip-audit` against that lockfile in CI before production release. Update the lockfile and scan report as part of dependency upgrades.
