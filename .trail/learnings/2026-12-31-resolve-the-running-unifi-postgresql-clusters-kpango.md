---
title: Resolve the running UniFi PostgreSQL clusters after firmware upgrades
author: Kpango
date: 2026-12-31
branch: swarm-mission/unifi-sync-20270101-071434-3123014-a5e2a6
id: l-5c70f91d
scope: repo
status: active
src: agent
touches:
  - unifi/data/udm-pg-tune/clusters.sh
  - unifi/data/udm-pg-tune/install.sh
  - unifi/data/udm-pg-tune/rollback.sh
  - unifi/scripts/udm-audit.sh
  - unifi/scripts/unifi-sync.sh
---

## Decided

- Use `pg_lsclusters` to match the running apps and main clusters by name and expected port, not the PostgreSQL major version in `/etc/postgresql`. A firmware upgrade moved both from 14 to 18 and left the intended tuning unapplied.
- Treat `on` and `pglz` as the same desired `wal_compression` setting. A PostgreSQL 18 session with `wal_compression=on` reports `pglz`.

- Pin each SQL probe to the exact cluster: `runuser -u postgres -- env -i PATH="$PATH" psql --dbname=postgres --cluster <version>/<name>`. Inherited `PGHOST`/`PGHOSTADDR`/`PGPORT`/`PGSERVICE`/`PGDATABASE`/`PGOPTIONS` can silently retarget the probe.
- Install reloads only; success requires a fresh connection to report a changed `pg_conf_load_time` plus all desired settings. Explicit rollback removes the managed drop-in, reloads every discovered cluster even when the file is absent, continues past a per-cluster failure, and exits nonzero.

## Watch out

- Query the live settings in one SQL result row; checking just the drop-in contents misses reload or override failures. Do not relax the durability checks (`fsync` and `full_page_writes`).
- Never trust an immediate post-reload probe: reload is asynchronous, so a stale first row can look healthy.

In the code: `unifi/data/udm-pg-tune/clusters.sh`, `unifi/data/udm-pg-tune/install.sh`, `unifi/data/udm-pg-tune/rollback.sh`, `unifi/scripts/udm-audit.sh`, and `unifi/scripts/test-udm-pg-tune.sh`.
