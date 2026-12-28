import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

/**
 * SQLite lives in ~/.atlas, deliberately outside any repo: deleting a checkout must never delete
 * the history of what was done in it (SPEC §2).
 *
 * `ATLAS_HOME` can point it elsewhere. That is the seam the tests use to run the real schema and
 * the real queries against a throwaway database instead of mocking the store.
 */
export const ATLAS_HOME = process.env.ATLAS_HOME ?? join(homedir(), '.atlas')
export const DB_PATH = join(ATLAS_HOME, 'atlas.sqlite')

export type Db = Database.Database

/**
 * Migrations are append-only. Each entry runs once, in order, inside a transaction, and the applied
 * count is stored in `user_version`. Never edit a shipped migration — add another.
 */
interface Migration {
  name: string
  sql: string
  /**
   * This migration rebuilds a table (SQLite cannot alter a CHECK constraint, so the table has to be
   * recreated). It runs with foreign keys off and `legacy_alter_table` on — both set *outside* the
   * transaction, because a PRAGMA inside one is silently a no-op, which is how the first attempt at
   * `006` left every child table's REFERENCES pointing at a table it had just dropped.
   */
  rebuild?: boolean
}

const MIGRATIONS: Migration[] = [
  {
    name: '001_init',
    sql: `
      CREATE TABLE settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE projects (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        root            TEXT NOT NULL UNIQUE,
        default_branch  TEXT NOT NULL DEFAULT 'main',
        remote          TEXT NOT NULL DEFAULT 'origin',
        worktree_dir    TEXT NOT NULL DEFAULT '.worktrees',
        branch_prefix   TEXT NOT NULL DEFAULT 'feature/',
        created_at      TEXT NOT NULL,
        last_opened_at  TEXT
      );

      -- Sub-projects: the unit of work inside a project. These carry status; projects do not.
      CREATE TABLE sub_projects (
        id          TEXT PRIMARY KEY,
        project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key         TEXT,
        title       TEXT NOT NULL,
        slug        TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'not_started'
                      CHECK (status IN ('not_started','wip','completed','archived')),
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        UNIQUE (project_id, slug)
      );

      -- Sub-tickets. sub_project_id is nullable: a one-off ticket has a branch but no sub-project.
      CREATE TABLE tickets (
        id              TEXT PRIMARY KEY,
        project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        sub_project_id  TEXT REFERENCES sub_projects(id) ON DELETE SET NULL,
        key             TEXT NOT NULL,
        title           TEXT NOT NULL,
        slug            TEXT NOT NULL,
        branch          TEXT NOT NULL,
        base_type       TEXT NOT NULL DEFAULT 'branch' CHECK (base_type IN ('branch','ticket')),
        base_branch     TEXT,
        base_ticket_id  TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        status          TEXT NOT NULL DEFAULT 'not_started'
                          CHECK (status IN ('not_started','in_progress','in_review','qa','done','blocked')),
        status_override TEXT,
        status_overridden_at TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        UNIQUE (project_id, branch)
      );

      CREATE INDEX idx_tickets_project ON tickets(project_id);
      CREATE INDEX idx_tickets_sub_project ON tickets(sub_project_id);

      CREATE TABLE worktrees (
        id            TEXT PRIMARY KEY,
        ticket_id     TEXT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
        project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path          TEXT NOT NULL,
        branch        TEXT NOT NULL,
        state         TEXT NOT NULL DEFAULT 'creating'
                        CHECK (state IN ('creating','ready','held','broken','removing','removed')),
        held_reason   TEXT,
        ephemeral     INTEGER NOT NULL DEFAULT 0,
        copied_files  TEXT,
        error         TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      -- A session targets either a worktree or the project's main checkout.
      CREATE TABLE sessions (
        id               TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id        TEXT REFERENCES tickets(id) ON DELETE CASCADE,
        target_kind      TEXT NOT NULL DEFAULT 'worktree' CHECK (target_kind IN ('worktree','project')),
        title            TEXT,
        sdk_session_id   TEXT,
        cwd              TEXT NOT NULL,
        model            TEXT,
        role             TEXT,
        permission_mode  TEXT NOT NULL DEFAULT 'default',
        state            TEXT NOT NULL DEFAULT 'idle'
                           CHECK (state IN ('idle','running','awaiting_permission','interrupted','error','closed')),
        last_error       TEXT,
        started_at       TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        ended_at         TEXT
      );

      CREATE INDEX idx_sessions_project ON sessions(project_id, last_activity_at DESC);
      CREATE INDEX idx_sessions_ticket ON sessions(ticket_id);

      -- Usage is accumulated per session. lastContextTokens is NOT the sum of input_tokens:
      -- every turn resends the conversation, so the window figure comes from the latest turn only.
      CREATE TABLE session_usage (
        session_id          TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        input_tokens        INTEGER NOT NULL DEFAULT 0,
        output_tokens       INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
        total_cost_usd      REAL    NOT NULL DEFAULT 0,
        num_turns           INTEGER NOT NULL DEFAULT 0,
        last_context_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at          TEXT NOT NULL
      );

      -- Render cache for transcripts. The SDK's own jsonl is the durable copy; losing this is safe.
      CREATE TABLE session_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq         INTEGER NOT NULL,
        kind        TEXT NOT NULL,
        payload     TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE (session_id, seq)
      );
    `,
  },
  {
    name: '002_worktree_facts',
    sql: `
      -- The start point a worktree was branched from, kept so a rebase can be reasoned about even
      -- after the base branch has moved (M4 needs it; the create flow is what can record it).
      ALTER TABLE tickets ADD COLUMN base_sha_at_create TEXT;

      -- Whether the overlays were stamped, and when the post-create install last ran. Both are
      -- facts about the worktree on disk, not about the ticket.
      ALTER TABLE worktrees ADD COLUMN overlay_applied INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE worktrees ADD COLUMN last_install_at TEXT;
    `,
  },
  {
    name: '003_context_index',
    sql: `
      -- The index over <repo>/.atlas/contexts. Files are the truth: every row here is derived from
      -- one on disk and is rebuilt from it on startup and on change (SPEC §8). Deleting this table
      -- loses nothing but a search.
      CREATE TABLE context_docs (
        id          TEXT NOT NULL,
        project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        scope       TEXT NOT NULL CHECK (scope IN ('project','subproject','ticket','topic')),
        title       TEXT NOT NULL DEFAULT '',
        tags        TEXT NOT NULL DEFAULT '',
        applies_to  TEXT NOT NULL DEFAULT '',
        updated_at  TEXT NOT NULL DEFAULT '',
        updated_by  TEXT NOT NULL DEFAULT '',
        size        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, id)
      );

      CREATE INDEX idx_context_docs_scope ON context_docs(project_id, scope);

      -- FTS over the body, which is not stored in context_docs: there is one copy of the text, on
      -- disk, and this is an index of it rather than a second copy to keep in step.
      CREATE VIRTUAL TABLE context_docs_fts USING fts5(
        doc_id UNINDEXED,
        project_id UNINDEXED,
        title,
        tags,
        body,
        tokenize = 'porter unicode61'
      );

      -- A write to project or topic scope, waiting for a human. Held in the database rather than in
      -- memory because it is work the model already did: quitting the app must not throw it away.
      CREATE TABLE context_proposals (
        id            TEXT PRIMARY KEY,
        project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        scope         TEXT NOT NULL CHECK (scope IN ('project','topic')),
        doc_key       TEXT NOT NULL,
        title         TEXT NOT NULL DEFAULT '',
        body          TEXT NOT NULL,
        reason        TEXT NOT NULL DEFAULT '',
        state         TEXT NOT NULL DEFAULT 'pending'
                        CHECK (state IN ('pending','accepted','rejected')),
        proposed_at   TEXT NOT NULL,
        decided_at    TEXT
      );

      CREATE INDEX idx_context_proposals_project ON context_proposals(project_id, state);
    `,
  },
  {
    name: '004_context_extras',
    sql: `
      -- Documents an engineer ticked for a sub-project's sessions, on top of what the scopes already
      -- entitle them to (SPEC §8). Owned by the sub-project rather than by a session: the choice is
      -- about a piece of work, and it has to outlive the session that was open when it was made.
      --
      -- source_project_id may differ from project_id: a cross-project source. It is read as text and
      -- never as a writable directory, so no row here can widen what a session may edit.
      CREATE TABLE context_extras (
        sub_project_id    TEXT NOT NULL REFERENCES sub_projects(id) ON DELETE CASCADE,
        source_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        doc_id            TEXT NOT NULL,
        added_at          TEXT NOT NULL,
        PRIMARY KEY (sub_project_id, source_project_id, doc_id)
      );
    `,
  },
  {
    name: '005_pull_requests',
    sql: `
      -- The PR cache (SPEC §9). Every row is a copy of what GitHub said, so this table is
      -- disposable: dropping it costs one poll. It exists so the queue draws instantly on open and
      -- so "PRs by me, last 7 days" can be counted without a network call per screen.
      --
      -- The identity flags are resolved at poll time against the authenticated login. Storing them
      -- rather than the login means the queue never has to ask "who am I" to group a row.
      CREATE TABLE pull_requests (
        project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        number          INTEGER NOT NULL,
        url             TEXT NOT NULL,
        title           TEXT NOT NULL,
        state           TEXT NOT NULL,
        is_draft        INTEGER NOT NULL DEFAULT 0,
        author          TEXT NOT NULL DEFAULT '',
        base_ref        TEXT NOT NULL DEFAULT '',
        head_ref        TEXT NOT NULL DEFAULT '',
        review_decision TEXT NOT NULL DEFAULT '',
        requested_me    INTEGER NOT NULL DEFAULT 0,
        mine            INTEGER NOT NULL DEFAULT 0,
        reviewed_by_me  INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT '',
        updated_at      TEXT NOT NULL DEFAULT '',
        merged_at       TEXT,
        fetched_at      TEXT NOT NULL,
        PRIMARY KEY (project_id, number)
      );

      CREATE INDEX idx_pull_requests_state ON pull_requests(project_id, state);

      -- One row per review atlas started. Kept after the ephemeral worktree is gone: it is the
      -- history the chooser's cost estimate is read from, and the record of what was already looked
      -- at — a review is not free, and offering to run the same one twice should at least say so.
      CREATE TABLE pr_reviews (
        id            TEXT PRIMARY KEY,
        project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        number        INTEGER NOT NULL,
        mode          TEXT NOT NULL CHECK (mode IN ('skill','interactive')),
        skill         TEXT,
        session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        worktree_path TEXT NOT NULL,
        findings_path TEXT NOT NULL,
        state         TEXT NOT NULL DEFAULT 'running'
                        CHECK (state IN ('running','done','failed')),
        error         TEXT,
        started_at    TEXT NOT NULL,
        finished_at   TEXT
      );

      CREATE INDEX idx_pr_reviews_pr ON pr_reviews(project_id, number);
    `,
  },
  {
    name: '006_catchup_sessions',
    rebuild: true,
    /*
     * A third kind of session: `catchup`, the per-project session that is briefed with every other
     * session in its project (`catch-up.ts`).
     *
     * SQLite cannot alter a CHECK constraint, so the table is rebuilt — the documented twelve-step
     * dance, minus the steps that do not apply here (no views, and the foreign keys that point *at*
     * sessions are declared by the other tables, which this does not touch).
     *
     * `legacy_alter_table` is why the order below is safe: without it, renaming `sessions` would
     * rewrite the REFERENCES clauses in `pr_reviews` and `session_events` to point at the renamed
     * table, and dropping it afterwards would leave them pointing at nothing.
     */
    sql: `
      ALTER TABLE sessions RENAME TO sessions_old;

      CREATE TABLE sessions (
        id               TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id        TEXT REFERENCES tickets(id) ON DELETE CASCADE,
        target_kind      TEXT NOT NULL DEFAULT 'worktree'
                           CHECK (target_kind IN ('worktree','project','catchup')),
        title            TEXT,
        sdk_session_id   TEXT,
        cwd              TEXT NOT NULL,
        model            TEXT,
        role             TEXT,
        permission_mode  TEXT NOT NULL DEFAULT 'default',
        state            TEXT NOT NULL DEFAULT 'idle'
                           CHECK (state IN ('idle','running','awaiting_permission','interrupted','error','closed')),
        last_error       TEXT,
        started_at       TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        ended_at         TEXT
      );

      INSERT INTO sessions SELECT * FROM sessions_old;

      DROP TABLE sessions_old;

      CREATE INDEX idx_sessions_project ON sessions(project_id, last_activity_at DESC);
      CREATE INDEX idx_sessions_ticket ON sessions(ticket_id);
    `,
  },
  {
    name: '007_session_effort',
    /*
     * Reasoning effort, per session, beside the model it applies to. A plain column add, with no
     * table rebuild: as far as the database is concerned effort is free-form, because which levels
     * exist is the SDK's answer (`supportedModels()` reports them per model), not atlas's.
     */
    sql: `ALTER TABLE sessions ADD COLUMN effort TEXT;`,
  },
]

function applyMigrations(db: Db): number {
  const current = db.pragma('user_version', { simple: true }) as number
  for (let i = current; i < MIGRATIONS.length; i++) {
    const migration = MIGRATIONS[i]
    if (!migration) break

    const run = db.transaction(() => {
      db.exec(migration.sql)
      if (migration.rebuild) {
        // Inside the transaction, so a rebuild that orphaned a row rolls the whole thing back
        // rather than leaving a database that opens and then fails on a join.
        const broken = db.pragma('foreign_key_check') as unknown[]
        if (broken.length > 0) {
          throw new Error(`${migration.name} left ${broken.length} orphaned row(s) behind`)
        }
      }
      // pragma cannot be parameterised; i + 1 is a loop index, not input.
      db.pragma(`user_version = ${i + 1}`)
    })

    if (!migration.rebuild) {
      run()
      continue
    }

    db.pragma('foreign_keys = OFF')
    db.pragma('legacy_alter_table = ON')
    try {
      run()
    } finally {
      db.pragma('legacy_alter_table = OFF')
      db.pragma('foreign_keys = ON')
    }
  }
  return db.pragma('user_version', { simple: true }) as number
}

let instance: Db | null = null
let schemaVersion = 0

export function openDb(): Db {
  if (instance) return instance
  mkdirSync(ATLAS_HOME, { recursive: true })
  const db = new Database(DB_PATH)
  // WAL so a long-running read never blocks a write; foreign keys are off by default in SQLite.
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  schemaVersion = applyMigrations(db)
  instance = db
  return db
}

export function getSchemaVersion(): number {
  return schemaVersion
}

export function closeDb(): void {
  instance?.close()
  instance = null
}
