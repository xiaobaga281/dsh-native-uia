# 02-uia.ps1 -- UIA plumbing: patterns, rects, process names
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- uiA plumbing
$script:ctCache = @{}
function ControlTypeName($ct) {
  if ($null -eq $ct) { return 'Unknown' }
  $key = $null
  try { $key = $ct.Id } catch { }
  # Some providers return a partial ControlType with no Id. Hashtable.Item(null) throws,
  # and unknown types must not poison the shared cache for later, healthy nodes.
  if ($null -ne $key -and $script:ctCache.ContainsKey($key)) { return $script:ctCache[$key] }
  $n = ''
  try { $n = [string]$ct.ProgrammaticName } catch { }
  if ($n -ne '') { $n = ($n -split '\.')[-1] }
  if ([string]::IsNullOrEmpty($n)) { return 'Unknown' }
  if ($null -ne $key) { $script:ctCache[$key] = $n }
  return $n
}

$script:patCache = @{}
# GetSupportedPatterns() returns AutomationPattern objects (NOT AutomationPatternInfo): the
# usable name is $q.ProgrammaticName, shaped "ValuePatternIdentifiers.Pattern"; $q.Id is a bare
# int (10002) and has no ProgrammaticName, so reading $q.Id.ProgrammaticName yields '' for every
# node — read only ProgrammaticName.
#
# The COM call itself cannot be avoided (78% of nodes in a real tree are interactive, so filtering
# by type saves nothing), but the string work after it can: the same control type yields the same
# pattern set, and a 300-node tree is mostly repeats of a handful of types. Caching by the pattern
# signature keeps the per-node cost at the one round-trip instead of round-trip + regex + dedupe.
$script:patSetCache = @{}
function PatternsOf($el) {
  # Cached elements (snapshot subtree / find_text scan) build the list from the cached
  # availability with no cross-process round-trip; anything without a usable cache keeps the
  # live GetSupportedPatterns path below (the fallback is reserved for cache-read failures, and
  # the mock/test harnesses stub this whole function out).
  try {
    $cached = Cached-PatternsOf $el
    if ($null -ne $cached) { return ,$cached }
  } catch { }
  $names = @()
  try {
    $sp = $el.GetSupportedPatterns()
    if ($null -ne $sp) {
      # Build the signature cheaply, then look the friendly list up once per distinct signature.
      # Every value that reaches a Hashtable key or a List[string] is normalised to a non-empty
      # string first: a provider can report a pattern with no ProgrammaticName and no Id, and a
      # $null key throws "Key cannot be null" — which would fail the whole snapshot as
      # internal_error.
      $sigParts = New-Object System.Collections.Generic.List[string]
      foreach ($q in $sp) {
        $pk = ''
        try { $pk = [string]$q.ProgrammaticName } catch { $pk = '' }
        if ([string]::IsNullOrEmpty($pk)) {
          $qid = -1
          try { $qid = [int]$q.Id } catch { $qid = -1 }
          $pk = 'id:' + $qid
        }
        $sigParts.Add($pk) | Out-Null
      }
      $sig = ($sigParts | Sort-Object) -join '|'
      if ($sig -ne '') {
        $hit = $script:patSetCache[$sig]
        if ($null -ne $hit) { return ,$hit }
      }
      foreach ($pk in $sigParts) {
        if ([string]::IsNullOrEmpty($pk)) { continue }
        $friendly = $null
        if ($script:patCache.ContainsKey($pk)) { $friendly = $script:patCache[$pk] }
        if ($null -eq $friendly) {
          if ($pk -match '^(.*?)PatternIdentifiers\.Pattern$') {
            $friendly = $matches[1]
          } else {
            $n = ($pk -split '\.')[-1]
            $n = $n -replace 'Pattern$', ''
            $n = $n -replace 'Identifiers$', ''
            $friendly = $n
          }
          if ([string]::IsNullOrEmpty($friendly)) { continue }
          $script:patCache[$pk] = $friendly
        }
        if ($friendly -ne '' -and ($names -notcontains $friendly)) { $names += $friendly }
      }
      # Remember this exact pattern set for the next node that has the same one. Bounded: a
      # long-lived worker walking many windows must not grow this without limit.
      if ($sig -ne '' -and $script:patSetCache.Count -lt 512) { $script:patSetCache[$sig] = $names }
    }
  } catch { }
  return ,$names
}

# The pattern list of a CACHED element (one that came back from GetUpdatedCache or from a walker
# request overload): built from the cached Is*PatternAvailable properties — zero cross-process
# calls. Returns $null when the element carries no usable cache (a live element throws on
# GetCachedPropertyValue), which is the caller's signal to fall back to the live
# GetSupportedPatterns path. Every Is*PatternAvailableProperty the managed client has IS cached
# (probe-verified: all exist; IsLegacyIAccessiblePatternAvailableProperty does not — there is no
# managed wrapper type for that pattern, so it can neither be requested nor reported here, and
# LegacyIAccessible is deliberately absent from a cached pattern list: the capability table
# computer_act checks never names it and the rendered tree filters patterns
# through ACTIONABLE, which does not list it).
$script:cachedPatProps = @(
  'IsDockPatternAvailableProperty', 'IsExpandCollapsePatternAvailableProperty', 'IsGridItemPatternAvailableProperty',
  'IsGridPatternAvailableProperty', 'IsInvokePatternAvailableProperty', 'IsItemContainerPatternAvailableProperty',
  'IsMultipleViewPatternAvailableProperty', 'IsRangeValuePatternAvailableProperty', 'IsScrollItemPatternAvailableProperty',
  'IsScrollPatternAvailableProperty', 'IsSelectionItemPatternAvailableProperty', 'IsSelectionPatternAvailableProperty',
  'IsTableItemPatternAvailableProperty', 'IsTablePatternAvailableProperty', 'IsTextPatternAvailableProperty',
  'IsTogglePatternAvailableProperty', 'IsTransformPatternAvailableProperty', 'IsValuePatternAvailableProperty',
  'IsWindowPatternAvailableProperty'
)
function Cached-PatternsOf($el) {
  if ($null -eq $el) { return $null }
  $names = @()
  $any = $false
  foreach ($p in $script:cachedPatProps) {
    $v = $null
    try { $v = $el.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::$p) } catch { return $null }
    $any = $true
    if ($v -is [bool] -and $v) {
      $n = ([string]$p) -replace '^Is', '' -replace 'PatternAvailableProperty$', ''
      if ($n -ne '' -and ($names -notcontains $n)) { $names += $n }
    }
  }
  if (-not $any) { return $null }
  return $names
}

$patternTypes = @{
  Invoke            = [System.Windows.Automation.InvokePattern]
  Value             = [System.Windows.Automation.ValuePattern]
  Toggle            = [System.Windows.Automation.TogglePattern]
  SelectionItem     = [System.Windows.Automation.SelectionItemPattern]
  ExpandCollapse    = [System.Windows.Automation.ExpandCollapsePattern]
  Scroll            = [System.Windows.Automation.ScrollPattern]
  RangeValue        = [System.Windows.Automation.RangeValuePattern]
  Window            = [System.Windows.Automation.WindowPattern]
  Transform         = [System.Windows.Automation.TransformPattern]
  Text              = [System.Windows.Automation.TextPattern]
  GridItem          = [System.Windows.Automation.GridItemPattern]
  # ScrollItem backs the scroll_to verb; without that verb the entry would be dead.
  ScrollItem        = [System.Windows.Automation.ScrollItemPattern]
}

function GetPattern($el, $name) {
  if (-not $patternTypes.ContainsKey($name)) { return $null }
  try {
    $p = $el.GetCurrentPattern($patternTypes[$name]::Pattern)
    if ($null -eq $p) { return $null }
    return $p
  } catch { return $null }
}

# Same lookup as GetPattern, but the pattern OBJECT is kept on the ref record, so the act sequence
# before → action → after reuses ONE pattern object instead of three GetCurrentPattern
# cross-process round-trips for one set_value. Invalidated by Resolve-Ref on rebind, because the
# cached object is bound to the element it was fetched from.
function Get-RefPattern($re, $name) {
  if ($null -eq $re) { return $null }
  if ($null -eq $re.patCache) { $re.patCache = @{} }
  if ($re.patCache.ContainsKey($name)) { return $re.patCache[$name] }
  $p = GetPattern $re.ae $name
  $re.patCache[$name] = $p
  return $p
}

function Uia3-TargetOf($re) {
  if ($null -eq $re -or $null -eq ('Uia3' -as [type])) { return $null }
  $rid = ''
  try { $rid = [string]$re.runtimeId } catch { $rid = '' }
  if ($rid -eq '' -and $null -ne $re.ae) { $rid = RuntimeIdKey $re.ae }
  if ($rid -eq '') { return $null }
  $winHwnd = [int64]0
  try { $winHwnd = [int64]$re.hwnd } catch { $winHwnd = [int64]0 }
  $elHwnd = [int64]0
  try { if ($null -ne $re.ae) { $elHwnd = [int64]$re.ae.Current.NativeWindowHandle } } catch { $elHwnd = [int64]0 }
  $cx = 0; $cy = 0
  try {
    if ($null -ne $re.rect -and [int]$re.rect.w -gt 0 -and [int]$re.rect.h -gt 0) {
      $cx = [int]($re.rect.x + [Math]::Round($re.rect.w / 2))
      $cy = [int]($re.rect.y + [Math]::Round($re.rect.h / 2))
    }
  } catch { }
  $nm = ''
  try {
    if ($re.ContainsKey('fullName') -and [string]$re.fullName -ne '') { $nm = [string]$re.fullName }
    else { $nm = [string]$re.name }
  } catch { $nm = '' }
  return @{ winHwnd = $winHwnd; elHwnd = $elHwnd; cx = $cx; cy = $cy; name = $nm; rid = $rid }
}

function Set-UiaValue($re, $text) {
  # One guarded write path for set_value, text_append and the ref channel of type_text.
  # Read-only is a refusal, not a caught-and-swallowed exception: Err throws by design.
  # When the managed ValuePattern is absent, fall back to native COM UIA 3.0 LegacyIAccessible.
  $p = Get-RefPattern $re 'Value'
  if ($null -eq $p) {
    $t = Uia3-TargetOf $re
    if ($null -ne $t) {
      $res = [Uia3]::TrySetValue($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid, [string]$text)
      if ($res -eq 1) { return 'uia3-legacy' }
      if ($res -eq -1) { Err 'read_only' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' is read only") }
    }
    Err 'pattern_unsupported' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' does not support Value")
  }
  $ro = $false
  try { $ro = [bool]$p.Current.IsReadOnly } catch { }
  if ($ro) {
    Err 'read_only' ("element " + $re.controlType + " '" + (TruncStr $re.name 40) + "' is read only")
  }
  try { $p.SetValue([string]$text) } catch { Err 'action_failed' ('ValuePattern.SetValue threw: ' + $_.Exception.Message) }
  return $p
}

function RectOf($cp) {
  try {
    $r = $cp.BoundingRectangle
    if ($null -eq $r -or [double]::IsNaN($r.X) -or [double]::IsNaN($r.Width)) { return @{ x = 0; y = 0; w = 0; h = 0 } }
    # an empty WPF-style Rect comes back as X=Infinity / Width=-Infinity; [int] on that throws
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Width) -or [double]::IsInfinity($r.Height) -or [double]::IsInfinity($r.Y)) {
      return @{ x = 0; y = 0; w = 0; h = 0 }
    }
    if ($r.Width -le 0 -or $r.Height -le 0) { return @{ x = [int]$r.X; y = [int]$r.Y; w = 0; h = 0 } }
    return @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
  } catch { return @{ x = 0; y = 0; w = 0; h = 0 } }
}

function RuntimeIdKey($el) {
  # Cached elements (snapshot subtree / find_text scan) read the runtime id from the cache —
  # probe-verified bit-identical to GetRuntimeId() on real trees, live request or GetUpdatedCache.
  # A live element (or a provider that never cached it) keeps the live call below; both shapes land
  # in the same comma-joined string, so the rebind identity check does not change meaning.
  try {
    $rid = $el.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::RuntimeIdProperty)
    if ($null -ne $rid) { return (($rid | ForEach-Object { [string]$_ }) -join ',') }
  } catch { }
  try {
    $rid = $el.GetRuntimeId()
    if ($null -eq $rid) { return '' }
    return (($rid | ForEach-Object { [string]$_ }) -join ',')
  } catch { return '' }
}

function RootWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  return @($root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition))
}

function TruncStr([string]$s, $max) {
  if ($null -eq $s) { return '' }
  if ($s.Length -le $max) { return $s }
  return $s.Substring(0, $max) + '~'
}

function ProcNameOf($procId) {
  $k = [string]$procId
  $now = TickNow
  $atMap = if ($script:W.ContainsKey('procNamesAt') -and $null -ne $script:W.procNamesAt) { $script:W.procNamesAt } else { $null }
  if ($script:W.procNames.ContainsKey($k)) {
    # Honor entries without a timestamp (e.g. unit-test stubs) and live entries within 60 s;
    # expire older entries so Windows PID reuse cannot return a stale process name.
    if ($null -eq $atMap -or -not $atMap.ContainsKey($k) -or (($now - [Int64]$atMap[$k]) -lt 600000000L)) {
      return $script:W.procNames[$k]
    }
  }
  $n = ''
  try { $n = [Native]::ProcName([int]$procId) } catch { }
  if ($n -eq '') {
    try { $p = Get-Process -Id ([int]$procId) -ErrorAction SilentlyContinue; if ($null -ne $p) { $n = [string]$p.ProcessName } } catch { }
  }
  if ($script:W.procNames.Count -ge 256) {
    $script:W.procNames.Clear()
    if ($null -ne $atMap) { $atMap.Clear() }
  }
  $script:W.procNames[$k] = $n
  if ($null -ne $atMap) { $atMap[$k] = $now }
  return $n
}


