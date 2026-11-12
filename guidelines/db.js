'use strict';
/*
 * guidelines/db.js — Delivery Guidelines data on RDS (moved off Supabase, 2026-11-07).
 *
 * Same RDS database and PG_* keys as the cost tab (cost.js), its own schema `guidelines`
 * (GUIDELINES_PG_USER / GUIDELINES_PG_PASSWORD, if set, give it its own DB user):
 *   guidelines          one row per Slack message of #team-production-delivery-guidelines
 *   guideline_versions  the text before each edit
 *   clients             enterprise list (Metabase card 13259's query, read from ClickHouse)
 *   images              Slack attachments + their ~20 KB webp thumbnails (bytea; no S3, as spot-qc)
 * The tables are created on boot if missing. If the app's DB user can't create the schema,
 * the log prints the SQL to run once as the RDS admin.
 */
const { Pool } = require('pg');

let pool = null;

// GUIDELINES_PG_* (optional) override the shared PG_* keys: the shared user (PG_USER) is
// read-only, and this page writes (Slack webhook, nightly sync, copy).
function conn(config) {
  const host = config.GUIDELINES_PG_HOST || config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host) return null;
  const own = !!config.GUIDELINES_PG_USER;
  return {
    host: host,
    port: Number(config.GUIDELINES_PG_PORT || config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.GUIDELINES_PG_DATABASE || config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: own ? config.GUIDELINES_PG_USER : (config.PG_USER || config.PGUSER || config.DB_USER),
    password: own ? config.GUIDELINES_PG_PASSWORD : (config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD),
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false },   // RDS, inside the VPC (PG_SSL=false: local test DB)
    max: 4,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000
  };
}

function configured(config) { return !!conn(config); }

function db(config) {
  if (pool) return pool;
  const c = conn(config);
  if (!c) throw new Error('RDS is not configured (no PG_HOST in APP_SECRETS)');
  pool = new Pool(c);
  pool.on('error', function (e) { console.error('[guidelines] pg pool error:', e.message); });
  return pool;
}

const SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS guidelines;
CREATE TABLE IF NOT EXISTS guidelines.guidelines (
  slack_ts    text PRIMARY KEY,
  thread_ts   text,
  channel_id  text,
  text        text NOT NULL DEFAULT '',
  client      text,
  ent_id      text,
  team        text,
  category    text,
  author_id   text,
  author_name text,
  images      jsonb NOT NULL DEFAULT '[]',
  permalink   text,
  posted_at   timestamptz,
  edited_at   timestamptz,
  is_deleted  boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  raw         jsonb
);
CREATE INDEX IF NOT EXISTS guidelines_updated_at ON guidelines.guidelines (updated_at);
CREATE TABLE IF NOT EXISTS guidelines.guideline_versions (
  id         bigserial PRIMARY KEY,
  slack_ts   text NOT NULL,
  text       text,
  edited_at  timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS guidelines.clients (
  enterprise_id text PRIMARY KEY,
  name          text NOT NULL,
  stage         text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS guidelines.images (
  path         text PRIMARY KEY,
  content_type text,
  data         bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);`;

async function migrate(config) {
  try {
    await db(config).query(SCHEMA_SQL);
    console.log('[guidelines] schema ready');
    return true;
  } catch (e) {
    console.error('[guidelines] could not create the schema (' + e.message + '). Run this once as the RDS admin, then GRANT the app user:\n' +
      SCHEMA_SQL + '\nGRANT USAGE, CREATE ON SCHEMA guidelines TO <app user>;\nGRANT ALL ON ALL TABLES IN SCHEMA guidelines TO <app user>;\nGRANT ALL ON ALL SEQUENCES IN SCHEMA guidelines TO <app user>;');
    return false;
  }
}

const q = function (config, sql, params) { return db(config).query(sql, params); };

module.exports = { configured: configured, db: db, migrate: migrate, q: q };
