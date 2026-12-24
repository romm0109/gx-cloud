# graph-execution Cloud: ERD

Every table with its fields and relationships. The reasoning behind each table is in [`data_models.md`](data_models.md).

Notation: `PK` primary key, `FK` foreign key, `UK` unique. Columns ending in `?` in the comment are nullable.

```mermaid
erDiagram
  %% ── Accounts ─────────────────────────────────────────────
  users {
    uuid id PK
    citext email UK
    text password_hash "? null without a password"
    timestamptz email_verified_at "?"
    timestamptz sessions_valid_after
    text default_provider "claude | codex"
    text claude_strong_model
    text claude_light_model
    text codex_strong_model
    text codex_light_model
    text default_autonomy "ask | decide"
    boolean default_task_approval
    text plan
    text timezone "?"
    timestamptz balance_since "?"
    timestamptz suspended_at "?"
    timestamptz created_at
    timestamptz updated_at
  }

  api_keys {
    uuid id PK
    uuid user_id FK
    text name
    text prefix
    bytea key_hash UK
    timestamptz expires_at "?"
    timestamptz last_used_at "?"
    timestamptz created_at
  }

  oidc_payloads {
    text model PK
    text id PK
    jsonb payload
    text grant_id "?"
    text uid "?"
    text user_code "?"
    uuid user_id FK "?"
    timestamptz expires_at "?"
    timestamptz consumed_at "?"
    timestamptz last_used_at "?"
    timestamptz created_at
  }

  user_identities {
    uuid id PK
    uuid user_id FK "UK with provider"
    text provider "google; UK with subject"
    text subject "found by (provider, subject), never by email"
    text email "display only"
    timestamptz created_at
    timestamptz updated_at
  }

  agent_credentials {
    uuid id PK
    uuid user_id FK "UK with provider"
    text provider "anthropic | openai"
    text kind "api_key"
    bytea ciphertext
    int encryption_key_version
    text hint
    text status "valid | invalid"
    timestamptz created_at
    timestamptz updated_at
  }

  %% ── GitHub and repos ─────────────────────────────────────
  github_connections {
    uuid id PK
    uuid user_id FK,UK
    bigint github_user_id UK
    text github_login
    bytea ciphertext
    int encryption_key_version
    text_array scopes
    text status "active | revoked"
    timestamptz last_checked_at
    timestamptz created_at
    timestamptz updated_at
  }

  repos {
    uuid id PK
    uuid user_id FK "UK with github_repo_id"
    bigint github_repo_id
    text full_name
    boolean is_private
    text default_base_branch "?"
    text_array allowed_hosts "max 10"
    text status "active | no_access | not_found"
    timestamptz last_checked_at
    timestamptz created_at
    timestamptz updated_at
  }

  repo_secrets {
    uuid id PK
    uuid repo_id FK "UK with name"
    text name
    bytea ciphertext
    int encryption_key_version
    timestamptz created_at
    timestamptz updated_at
  }

  repo_setups {
    uuid repo_id PK,FK
    jsonb spec
    int spec_version
    uuid created_by_run_id FK "?"
    timestamptz last_succeeded_at
    timestamptz created_at
    timestamptz updated_at
  }

  %% ── Runs ─────────────────────────────────────────────────
  runs {
    uuid id PK
    uuid user_id FK "active runs limited by plan"
    text title
    text prd_text "?"
    jsonb planned_test_cases "?"
    text prd_path "?"
    text provider "claude | codex"
    text access_mode "api_key | subscription"
    text autonomy "ask | decide"
    boolean task_approval
    text strong_model
    text light_model
    jsonb limits
    text status "13 RUN_STATUSES, moved only by moveRun"
    text end_reason "?"
    text end_detail "?"
    text end_kind "? ours | user | work | none"
    text end_cause "?"
    timestamptz cancel_requested_at "?"
    text resume_status "?"
    timestamptz step_started_at "?"
    bigint compute_used_ms
    timestamptz compute_counting_since "?"
    timestamptz hours_refunded_at "?"
    text sign_in_url "?"
    text sign_in_user_code "?"
    timestamptz sign_in_expires_at "?"
    int recovery_count
    smallint relay_failures "default 0"
    text checkpoint_ref "?"
    jsonb checkpoint_merged_task_ids "?"
    text checkpoint_phase "?"
    text idempotency_key "? UK with user_id"
    jsonb test_plan "?"
    timestamptz github_blocked_at "?"
    timestamptz github_hold_until "?"
    text github_hold_reason "? github_revoked | repo_access_lost"
    text github_hold_repo "? full name, repo_access_lost"
    timestamptz waiting_for_ai_since "? earliest of live sandboxes"
    timestamptz ai_resets_at "? AI usage limit reset, latest wins"
    timestamptz sign_in_link_due_at "?"
    timestamptz created_at
    timestamptz updated_at
    timestamptz ended_at "?"
    timestamptz purged_at "?"
  }

  run_repos {
    uuid id PK
    uuid run_id FK "UK with github_repo_id"
    uuid repo_id FK "?"
    bigint github_repo_id
    text full_name
    smallint position
    text base_branch
    text base_sha
    text head_branch
    text final_base_sha "?"
    text setup_source "? repo_file | saved | agent"
    text setup_problem "?"
    jsonb baseline_failures "default empty array"
    jsonb removed_files
    int pr_number "?"
    text pr_url "?"
    text pr_state "? draft | ready"
    text pushed_sha "?"
    jsonb engine_graph "?"
    text not_done_reason "?"
  }

  slices {
    uuid id PK
    uuid run_id FK
    smallint seq "UK with run_id"
    text title
    text summary
    uuid parent_slice_id FK "?"
    text state "pending | running | testing | recovering | passed | failed | skipped"
    text prd_excerpt "?"
    jsonb demo "?"
    text demo_gif_token "? UK"
    text failure_reason "?"
    text checkpoint_ref "?"
    jsonb checkpoint_merged_task_ids "?"
    timestamptz created_at
    timestamptz updated_at
  }

  slice_repos {
    uuid id PK
    uuid slice_id FK "UK with run_repo_id"
    uuid run_repo_id FK
    text head_branch
    text base_ref
    int pr_number "?"
    text pr_url "?"
    text pr_state "? draft | ready"
    text pushed_sha "?"
    jsonb engine_graph "?"
    text not_done_reason "?"
    text bundle_key "?"
    text final_base_sha "?"
    boolean setup_file_added
    jsonb test_cases "?"
    text publish_state "? pending | published | retrying | waiting_for_github | failed"
    text publish_error "?"
    timestamptz publish_failing_since "?"
    smallint publish_retries "default 0"
    text replaced_branch "?"
    jsonb removed_files
    timestamptz published_at "?"
  }

  tasks {
    uuid id PK
    uuid run_id FK
    smallint seq "UK with run_id"
    text engine_task_id "UK with run_id"
    uuid run_repo_id FK
    uuid slice_id FK "?"
    text title
    text spec
    text state
    text provider
    smallint attempt "restarts inside the run, up to 3"
    text activity "?"
    text summary "?"
    int lines_added
    int lines_deleted
    jsonb diff_files
    text transcript_ref "?"
    text failure_cause "?"
    text retry_verdict "? likely_to_work | unlikely_to_help | unclear"
    timestamptz started_at "?"
    timestamptz finished_at "?"
    timestamptz created_at
    timestamptz updated_at
  }

  task_deps {
    uuid task_id PK,FK
    uuid depends_on_id PK,FK
  }

  sandboxes {
    uuid id PK
    uuid run_id FK "UK with job, slice_id, generation"
    smallint generation
    text job "main | slice | demo"
    uuid slice_id FK "?"
    timestamptz step_deadline_at "?"
    smallint restarts "default 0"
    text provider "docker"
    text provider_sandbox_id "? UK"
    bytea run_token_hash UK
    bytea agent_token_hash "? UK"
    text status "creating | running | paused | lost | destroyed"
    timestamptz last_seen_at "?"
    timestamptz waiting_for_ai_since "?"
    bigint last_event_seq
    timestamptz created_at
    timestamptz updated_at
    timestamptz destroyed_at "?"
  }

  runner_commands {
    uuid id PK
    uuid run_id FK
    text type "answers | approval | hard_stop | cancel | prepare_pause | shutdown | build_slice | record_demo"
    uuid sandbox_id FK "?"
    jsonb payload
    timestamptz created_at
    timestamptz acked_at "?"
    timestamptz finished_at "?"
  }

  sign_in_codes {
    uuid id PK "the code's delivery id"
    uuid run_id FK
    bytea ciphertext
    int key_version
    timestamptz created_at
    timestamptz expires_at "created_at + 10 min"
  }

  worker_instances {
    text worker_id PK "Graphile worker id"
    timestamptz started_at
    timestamptz heartbeat_at
  }

  %% ── Escalations, questions and decisions ─────────────────
  escalations {
    uuid id PK
    uuid run_id FK
    uuid task_id FK
    text category "plan | spec | code"
    text reason
    jsonb evidence
    text status "reviewing | asked_user | resolved | dropped"
    timestamptz created_at
    timestamptz resolved_at "?"
  }

  questions {
    uuid id PK
    uuid run_id FK
    text kind "clarify | escalation | approval | follow_up"
    uuid sandbox_id FK "?"
    uuid escalation_id FK "?"
    uuid parent_question_id FK "?"
    uuid reasked_from_id FK "?"
    text prompt
    text reason
    jsonb evidence "?"
    jsonb options "2 to 4, one recommended"
    text recommendation_reason
    text status "open | answered | expired | withdrawn"
    timestamptz expires_at
    text answer_option_id "?"
    text answer_text "?"
    text answered_via "? web | agent"
    timestamptz answered_at "?"
    timestamptz created_at
  }

  question_blocks {
    uuid question_id PK,FK
    uuid task_id PK,FK
  }

  decisions {
    uuid id PK
    uuid run_id FK
    uuid escalation_id FK "?"
    uuid question_id FK "?"
    text decided_by "arbiter | user"
    text action
    text summary
    text reasoning
    text guidance "?"
    jsonb plan_changes
    timestamptz created_at
  }

  run_events {
    bigint id PK
    uuid run_id FK
    uuid task_id FK "?"
    text type
    jsonb data
    timestamptz created_at
  }

  %% ── Usage and notifications ──────────────────────────────
  usage_days {
    uuid id PK
    uuid user_id FK
    uuid run_id FK "UK with day, ?"
    date day
    integer ms
    text refund_reason "?"
    timestamptz refunded_at "?"
    timestamptz created_at
    timestamptz updated_at
  }

  hour_grants {
    uuid id PK
    uuid user_id FK
    text kind "trial | admin"
    bigint ms
    text reason "?"
    timestamptz created_at
  }

  trial_claims {
    bigint github_user_id PK
    uuid user_id FK "?"
    timestamptz claimed_at
  }

  %% usage_ledger: the old daily run limit, no longer written (data_models.md section 8)
  usage_ledger {
    uuid id PK
    uuid user_id FK
    uuid run_id FK "? UK with entry"
    text entry "charge | refund"
    smallint amount "+1 | -1"
    date day
    text reason "?"
    timestamptz created_at
  }

  notifications {
    uuid id PK
    uuid user_id FK "UK with dedupe_key"
    uuid run_id FK "?"
    uuid question_id FK "?"
    text kind "one of the 10 NOTIFICATION_KINDS"
    text dedupe_key
    text text
    text href
    boolean in_dashboard
    timestamptz read_at "?"
    timestamptz created_at
  }

  notification_deliveries {
    uuid id PK
    uuid notification_id FK "UK with channel"
    text channel "email | push | slack"
    text status "pending | sent | failed"
    smallint attempts
    text last_error "?"
    timestamptz sent_at "?"
  }

  notification_prefs {
    uuid user_id PK,FK
    text kind PK
    text channel PK "email | dashboard | push | slack"
    boolean enabled
  }

  push_subscriptions {
    uuid id PK
    uuid user_id FK
    text endpoint UK
    text p256dh
    text auth
    text label "?"
    timestamptz created_at
    timestamptz last_used_at
  }

  slack_connections {
    uuid user_id PK,FK
    bytea ciphertext
    int encryption_key_version
    text channel_name "?"
    timestamptz created_at
    timestamptz updated_at
  }

  %% ── Relationships ────────────────────────────────────────
  users ||--o{ api_keys : has
  users |o--o{ oidc_payloads : "OAuth grants and tokens"
  users ||--o{ agent_credentials : has
  users ||--o{ user_identities : "signs in with"
  users ||--o| github_connections : has
  users ||--o{ repos : selects
  repos ||--o{ repo_secrets : has
  repos ||--o| repo_setups : has
  runs |o--o{ repo_setups : "created by"

  users ||--o{ runs : starts
  runs ||--|{ run_repos : covers
  runs ||--o{ sandboxes : "runs in"
  slices |o--o{ sandboxes : "built or demoed in"
  runs ||--o{ runner_commands : "sends"
  sandboxes |o--o{ runner_commands : "addressed to"
  runs ||--o{ sign_in_codes : "waits to relay"
  repos |o--o{ run_repos : "copied into"
  runs ||--o{ tasks : has
  run_repos ||--o{ tasks : "works in"
  runs ||--o{ slices : "split into"
  slices |o--o{ slices : "stacks on"
  slices ||--o{ slice_repos : "has PR in"
  run_repos ||--o{ slice_repos : "carries"
  slices |o--o{ tasks : groups
  tasks ||--o{ task_deps : "depends"
  tasks ||--o{ task_deps : "is depended on"

  runs ||--o{ escalations : has
  tasks ||--o{ escalations : raises
  runs ||--o{ questions : asks
  sandboxes |o--o{ questions : "asked by"
  escalations |o--o{ questions : "asked as"
  questions |o--o| questions : "follow-up of"
  questions |o--o{ questions : "re-asked from"
  questions ||--o{ question_blocks : blocks
  tasks ||--o{ question_blocks : "blocked by"
  runs ||--o{ decisions : records
  escalations |o--o{ decisions : "resolved by"
  questions |o--o{ decisions : "answered by"
  runs ||--o{ run_events : logs
  tasks |o--o{ run_events : about

  users ||--o{ usage_days : "used hours"
  runs |o--o{ usage_days : "worked on"
  users ||--o{ hour_grants : "granted"
  users |o--o{ trial_claims : "claimed"
  users ||--o{ usage_ledger : "charged in"
  runs |o--o{ usage_ledger : "charged for"
  users ||--o{ notifications : receives
  runs |o--o{ notifications : about
  questions |o--o{ notifications : about
  notifications ||--o{ notification_deliveries : "sent as"
  users ||--o{ notification_prefs : sets
  users ||--o{ push_subscriptions : has
  users ||--o| slack_connections : has
```

`text_array` and `smallint_array` stand for Postgres `text[]` and `smallint[]` (Mermaid doesn't allow brackets in a type name).
