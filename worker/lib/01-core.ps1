# 01-core.ps1 -- framing/io helpers, deadlines
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- framing / io
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
  [Console]::InputEncoding = $script:utf8NoBom
  [Console]::OutputEncoding = $script:utf8NoBom
} catch { }

# The stdio JSON helpers (Esc/JsonOf/OneLine/Err/ArgOf/IntArg/StrArg/BoolArg/Dict/
# Split-Err) are shared verbatim with indicator-server.ps1 via ps-stdio.ps1; the
# escaping contract ("absent vs null" fields, 7-bit clean pipe) is documented there.
# Send-Ok/Send-Err stay here: they write $script:W.stats, which is worker-owned.
# $PSScriptRoot here is worker/lib, not worker/: the shared framing lives one level up.
. (Join-Path $PSScriptRoot '..\ps-stdio.ps1')

function Send-Ok($id, $result) {
  $script:W.stats.commands += 1
  $r = [ordered]@{ id = $id; ok = $true }
  if ($null -ne $result) { $r['result'] = $result }
  $r['stats'] = $script:W.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

function Send-Err($id, $code, $message) {
  $script:W.stats.commands += 1
  $script:W.stats.refused += 1
  $r = [ordered]@{ id = $id; ok = $false; code = [string]$code; error = (OneLine $message) }
  $r['stats'] = $script:W.stats
  [Console]::Out.Write((JsonOf $r))
  [Console]::Out.Write("`n")
  [Console]::Out.Flush()
}

function ListOf($o) {
  if ($null -eq $o) { return @() }
  if ($o -is [System.Collections.IEnumerable] -and -not ($o -is [string])) { return @($o) }
  return @($o)
}

# deadline helpers -------------------------------------------------------------
function TickNow { return [Diagnostics.Stopwatch]::GetTimestamp() }
function MsFrom($startTick) { return [Math]::Round(([Diagnostics.Stopwatch]::GetTimestamp() - $startTick) / 10000.0, 1) }
function Set-Deadline($ms) {
  if ($ms -le 0) { $script:W.dl = [Int64]::MaxValue } else { $script:W.dl = (TickNow) + ([Int64]$ms * 10000) }
}
function Test-Deadline($what) {
  if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) {
    Err 'deadline_exceeded' ("budget exhausted during " + $what)
  }
}
function BudgetLeftMs {
  if ($script:W.dl -eq [Int64]::MaxValue) { return 9.0E+14 }
  $left = ($script:W.dl - (TickNow)) / 10000.0
  if ($left -lt 0) { return 0 }
  return [Math]::Round($left, 1)
}

