<#
.SYNOPSIS
  1-to-1 Supabase-to-Supabase Database Migration Script (Windows PowerShell)
.DESCRIPTION
  Dumps roles, schema (extensions, enums, tables, indexes, functions, triggers, RLS),
  auth.users/identities, and all public data + sequences from a source Supabase DB
  and restores them into a target Supabase DB using Session Pooler (port 5432).
#>

param(
  [Parameter(Mandatory = $true)]
  [string]$SourceDbUrl,

  [Parameter(Mandatory = $true)]
  [string]$TargetDbUrl,

  [string]$WorkDir = "$PSScriptRoot\migration_dump"
)

$ErrorActionPreference = "Stop"

# --- Pre-flight tool checks ---
foreach ($cmd in @("psql", "pg_dump")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Error "Required PostgreSQL client tool '$cmd' was not found on PATH. Install PostgreSQL client tools (e.g. 'winget install PostgreSQL.PostgreSQL') and reopen PowerShell."
    exit 1
  }
}

$useNpxSupabase = $false
if (-not (Get-Command "supabase" -ErrorAction SilentlyContinue)) {
  if (Get-Command "npx" -ErrorAction SilentlyContinue) {
    $useNpxSupabase = $true
    Write-Host "[INFO] Global 'supabase' CLI not found; using 'npx supabase'." -ForegroundColor Yellow
  } else {
    Write-Error "Neither 'supabase' CLI nor 'npx' was found on PATH."
    exit 1
  }
}

function Invoke-SupabaseDump {
  param([string[]]$DumpArgs)
  if ($useNpxSupabase) {
    & npx --yes supabase db dump @DumpArgs
  } else {
    & supabase db dump @DumpArgs
  }
  if ($LASTEXITCODE -ne 0) { throw "supabase db dump failed with exit code $LASTEXITCODE" }
}

New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
$rolesFile = Join-Path $WorkDir "roles.sql"
$rolesCleanFile = Join-Path $WorkDir "roles_clean.sql"
$schemaFile = Join-Path $WorkDir "schema.sql"
$authUsersFile = Join-Path $WorkDir "auth_users_data.sql"
$dataFile = Join-Path $WorkDir "data.sql"
$verifySql = Join-Path $PSScriptRoot "verify_migration.sql"

Write-Host "`n[1/6] Verifying Source & Target connectivity..." -ForegroundColor Cyan
& psql "$SourceDbUrl" -c "SELECT current_database(), version();" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Failed to connect to Source DB." }
& psql "$TargetDbUrl" -c "SELECT current_database(), version();" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Failed to connect to Target DB." }

Write-Host "[2/6] Dumping custom roles, schema, auth.users, and public data..." -ForegroundColor Cyan
Invoke-SupabaseDump @("--db-url", $SourceDbUrl, "-f", $rolesFile, "--role-only")
Invoke-SupabaseDump @("--db-url", $SourceDbUrl, "-f", $schemaFile)
Invoke-SupabaseDump @("--db-url", $SourceDbUrl, "-f", $dataFile, "--use-copy", "--data-only")

# Dump auth.users & auth.identities so public.profiles(id) FK is satisfied
& pg_dump "$SourceDbUrl" --data-only --use-copy --table=auth.users --table=auth.identities -f "$authUsersFile"
if ($LASTEXITCODE -ne 0) { throw "pg_dump of auth.users failed." }

Write-Host "[3/6] Filtering Supabase built-in system roles from roles.sql..." -ForegroundColor Cyan
$builtInPattern = '\b(postgres|anon|authenticated|service_role|supabase_admin|supabase_auth_admin|supabase_storage_admin|supabase_realtime_admin|supabase_read_only_user|authenticator|dashboard_user|pgbouncer|pgsodium_keyiduser|pgsodium_keyholder|pgsodium_keymaker)\b'
(Get-Content $rolesFile) | Where-Object { $_ -notmatch $builtInPattern } | Set-Content $rolesCleanFile

Write-Host "[4/6] Restoring custom roles & schema into Target DB..." -ForegroundColor Cyan
if ((Get-Item $rolesCleanFile).Length -gt 0) {
  & psql "$TargetDbUrl" --single-transaction --variable ON_ERROR_STOP=1 -f "$rolesCleanFile"
  if ($LASTEXITCODE -ne 0) { throw "Restore of roles_clean.sql failed." }
}

& psql "$TargetDbUrl" --single-transaction --variable ON_ERROR_STOP=1 -f "$schemaFile"
if ($LASTEXITCODE -ne 0) { throw "Restore of schema.sql failed." }

Write-Host "[5/6] Restoring auth.users and public data + sequences into Target DB..." -ForegroundColor Cyan
& psql "$TargetDbUrl" --single-transaction --variable ON_ERROR_STOP=1 -f "$authUsersFile"
if ($LASTEXITCODE -ne 0) { throw "Restore of auth_users_data.sql failed." }

& psql "$TargetDbUrl" --single-transaction --variable ON_ERROR_STOP=1 -f "$dataFile"
if ($LASTEXITCODE -ne 0) { throw "Restore of data.sql failed." }

Write-Host "[6/6] Running verification comparison on Source vs Target..." -ForegroundColor Cyan
$srcOut = Join-Path $WorkDir "source_verify.txt"
$tgtOut = Join-Path $WorkDir "target_verify.txt"
& psql "$SourceDbUrl" -f "$verifySql" > $srcOut
& psql "$TargetDbUrl" -f "$verifySql" > $tgtOut

$diff = Compare-Object (Get-Content $srcOut) (Get-Content $tgtOut)
if ($diff) {
  Write-Warning "Differences detected between Source and Target verification outputs:"
  $diff | Format-Table -AutoSize
  exit 1
} else {
  Write-Host "`n[SUCCESS] 1-to-1 Supabase migration verified! Table counts, RLS policies, and sequences match identically." -ForegroundColor Green
}
