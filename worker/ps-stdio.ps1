# ps-stdio.ps1 -- stdio JSON framing helpers shared verbatim by the two resident
# PowerShell processes: uia-worker.ps1 (the UIA worker) and indicator-server.ps1
# (the overlay indicator).
#
# Each host loads this file at the top of its framing/io section:
#   . (Join-Path $PSScriptRoot 'ps-stdio.ps1')
# Dot-sourcing keeps the caller's scope, so the functions below run against the
# host's script scope and the $script:escCache initialised below lands there.
# (scripts/regression-worker.ps1 loads these functions by AST extraction instead,
# which skips top-level assignments, so it initialises $script:escCache itself.)
#
# HOST-AGNOSTIC RULE: none of these functions may reference $script:W, $script:S
# or any other host-owned variable. A dot-sourced function body resolves $script:
# against whichever host loaded it, so one host-specific reference would silently
# break in the other process.
#
# Send-Ok / Send-Err are deliberately NOT shared: the worker writes $script:W.stats,
# the indicator writes $script:S.stats and decorates every result with exStyles and
# the last palette. Those shapes are per-host contracts, so they stay in their hosts.
#
# SAVED AS UTF-8 WITH BOM, CONTENT ASCII-ONLY: Windows PowerShell 5.1 decodes a
# BOM-less .ps1 with the system codepage, so an unlabelled file is one editor save
# away from mojibake. ASCII-only source cannot be corrupted that way.
#
# Escaping contract: every response line is escaped to pure ASCII -- chars > 0x7E
# become \uXXXX so the byte stream on the pipe is 7-bit clean regardless of the
# codepage the pipe was created with. JsonOf preserves the "absent vs null"
# distinction: a field explicitly marked [DBNull]::Value is emitted as JSON null,
# ordinary $null values stay dropped.

$script:escCache = @{}

function Esc([string]$s) {
  if ($null -eq $s) { return '' }
  $t = $s.Replace('\', '\\').Replace('"', '\"')
  $t = $t.Replace("`b", '\b').Replace("`f", '\f').Replace("`n", '\n').Replace("`r", '\r').Replace("`t", '\t')
  if ($t.Length -gt 0 -and $t -notmatch '[^\x20-\x7E]') { return $t }
  $sb = New-Object System.Text.StringBuilder
  $chars = $t.ToCharArray()
  for ($i = 0; $i -lt $chars.Length; $i++) {
    $c = $chars[$i]
    $code = [int]$c
    if ($code -ge 32 -and $code -le 126) {
      [void]$sb.Append($c)
    } else {
      $key = [string]$code
      $rep = $script:escCache.Item($key)
      if ($null -eq $rep) {
        $rep = '\u' + $code.ToString('x4')
        if ($script:escCache.Count -lt 4096) { $script:escCache[$key] = $rep }
      }
      [void]$sb.Append($rep)
    }
  }
  return $sb.ToString()
}

function JsonOf($o) {
  if ($null -eq $o) { return 'null' }
  if ($o -is [bool]) { if ($o) { return 'true' } else { return 'false' } }
  if ($o -is [string]) { return '"' + (Esc $o) + '"' }
  if ($o -is [System.Collections.IDictionary]) {
    $parts = New-Object System.Collections.Generic.List[string]
    # GetEnumerator(), never $o.Keys: PowerShell's member lookup resolves `$dict.Keys` to the VALUE
    # of a dictionary entry literally named "keys" before it resolves the .Keys property, so a
    # result field called `keys` serialized as {} (the iteration walked the string 'shift' and
    # indexed the dictionary by character). Enumerator entries are immune to member shadowing.
    foreach ($entry in $o.GetEnumerator()) {
      $k = $entry.Key
      $v = $entry.Value
      # A field explicitly marked [DBNull]::Value is emitted as JSON null. Ordinary $null values
      # stay dropped (many consumers distinguish "absent" from "null", e.g. act.before/after), so
      # an intentional null has to be opted into case by case.
      if ($v -is [System.DBNull]) { [void]$parts.Add('"' + (Esc ([string]$k)) + '":null'); continue }
      # Reference equality, not value equality: PowerShell answers TRUE to
      # `$null -eq $false`, `$null -eq 0`, `$null -eq @()` and `$null -eq ''`, so a
      # value test silently deletes performedCount=0, truncated=false and empty
      # names as well. The "absent vs null" contract is preserved for real nulls.
      if ([Object]::ReferenceEquals($v, $null)) { continue }
      [void]$parts.Add('"' + (Esc ([string]$k)) + '":' + (JsonOf $v))
    }
    if ($parts.Count -eq 0) { return '{}' }
    return '{' + ([string]::Join(',', $parts)) + '}'
  }
  if ($o -is [System.Management.Automation.PSCustomObject]) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($kk in $o.PSObject.Properties) {
      if ($null -eq $kk.Value) { continue }
      [void]$parts.Add('"' + (Esc $kk.Name) + '":' + (JsonOf $kk.Value))
    }
    if ($parts.Count -eq 0) { return '{}' }
    return '{' + ([string]::Join(',', $parts)) + '}'
  }
  if ($o -is [byte] -or $o -is [int16] -or $o -is [int32] -or $o -is [int64] -or $o -is [uint32] -or $o -is [sbyte] -or $o -is [uint16] -or $o -is [uint64]) {
    return [string]([long]$o)
  }
  if ($o -is [double] -or $o -is [single] -or $o -is [decimal]) {
    $d = [double]$o
    if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 'null' }
    if ($d -eq [Math]::Floor($d) -and [Math]::Abs($d) -lt 9.0E+15) { return ([long]$d).ToString([System.Globalization.CultureInfo]::InvariantCulture) }
    return $d.ToString('R', [System.Globalization.CultureInfo]::InvariantCulture)
  }
  if ($o -is [System.Collections.IEnumerable]) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($it in $o) { [void]$parts.Add((JsonOf $it)) }
    return '[' + ([string]::Join(',', $parts)) + ']'
  }
  return '"' + (Esc ([string]$o)) + '"'
}

function OneLine([string]$s) {
  if ($null -eq $s) { return '' }
  $t = $s.Replace("`r", ' ').Replace("`n", ' ')
  if ($t.Length -gt 400) { $t = $t.Substring(0, 400) + '~' }
  return $t
}

function Err($code, $message) {
  throw ('ERR|' + $code + '|' + $message)
}

function ArgOf($A, $name) { if ($null -eq $A) { return $null } ; if (-not $A.Contains($name)) { return $null }; return $A[$name] }
function IntArg($A, $name, $default) {
  $v = ArgOf $A $name
  if ($null -eq $v -or $v -is [string] -and ([string]$v).Length -eq 0) { return $default }
  try { return [int][double]$v } catch { return $default }
}
function StrArg($A, $name, $default) {
  $v = ArgOf $A $name
  if ($null -eq $v) { return $default }
  if ($v -is [string]) { return $v }
  return [string]$v
}
function BoolArg($A, $name, $default) {
  $v = ArgOf $A $name
  if ($null -eq $v) { return $default }
  if ($v -is [bool]) { return $v }
  $s = ([string]$v).ToLowerInvariant()
  if ($s -eq 'true' -or $s -eq '1' -or $s -eq 'yes') { return $true }
  if ($s -eq 'false' -or $s -eq '0' -or $s -eq 'no') { return $false }
  return $default
}

# Normalises a handler argument that may arrive as PSCustomObject into a hashtable.
# Scalars pass through unchanged; every caller gates on -is [IDictionary] before use,
# so the loose return is safe in both hosts.
function Dict($o) {
  if ($null -eq $o) { return $null }
  if ($o -is [System.Collections.IDictionary]) { return $o }
  if ($o -is [System.Management.Automation.PSCustomObject]) {
    $h = @{}
    foreach ($kk in $o.PSObject.Properties) { $h[$kk.Name] = (Dict $kk.Value) }
    return $h
  }
  return $o
}

# Splits a caught ErrorRecord into (code, message). ERR|-thrown errors keep their
# declared code; raw exceptions are classified -- a released UIA element is
# element_gone, COM/method failures surface as uia_error, anything else is
# internal_error.
function Split-Err($errRecord) {
  $msg = $errRecord.Exception.Message
  if ($null -eq $msg) { $msg = '' }
  if ($msg.StartsWith('ERR|')) {
    $parts = $msg.Split('|', 3)
    if ($parts.Count -ge 3) { return @($parts[1], $parts[2]) }
    if ($parts.Count -eq 2) { return @($parts[1], '') }
  }
  $ex = $errRecord.Exception
  $code = 'internal_error'
  if ($ex -is [System.Runtime.InteropServices.InvalidComObjectException]) { $code = 'element_gone' }
  elseif ($ex -is [System.Runtime.InteropServices.COMException]) { $code = 'uia_error' }
  elseif ($ex -is [System.Management.Automation.MethodInvocationException]) { $code = 'uia_error' }
  return @($code, $msg)
}
