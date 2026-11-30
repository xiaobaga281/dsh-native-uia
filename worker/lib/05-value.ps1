# 05-value.ps1 -- value/state reads and descriptor projection
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- values
# Reads one value-bearing property from the element's CACHE (GetCachedPattern + pattern.Cached).
# Returns $null when the pattern is not usable (not in the cache, provider refused) so the caller
# falls back to the live pattern lookup. Only Read-Value's SNAPSHOT path calls this: the whole
# subtree's pattern objects were already materialised by the cache request, so the reading costs
# no cross-process round-trip. The act/wait/verify path never calls it — a verify must read the
# value as it is NOW, not as it was when the tree was materialised.
function Cached-ValueOf($el, $name) {
  if ($null -eq $el) { return $null }
  if (-not $patternTypes.ContainsKey($name)) { return $null }
  try {
    $p = $el.GetCachedPattern($patternTypes[$name]::Pattern)
    if ($null -eq $p) { return $null }
    switch ($name) {
      'Value'          { return [string]$p.Cached.Value }
      'RangeValue'     { return [string]$p.Cached.Value }
      'Toggle'         { return [string]$p.Cached.ToggleState }
      'ExpandCollapse' { return [string]$p.Cached.ExpandCollapseState }
    }
  } catch { }
  return $null
}

function Read-Value($el, $patterns, $refRec, $useCached) {
  # $refRec, when given, routes the pattern fetch through the ref's pattern cache (Get-RefPattern):
  # the act before→action→after sequence then fetches each pattern ONCE instead of three times.
  # Callers without a ref record keep the plain lookup. $useCached marks the SNAPSHOT path: the
  # value then comes from the element's cache (Cached-ValueOf) and only a failed cached read falls
  # back to the live pattern for that one node.
  if ($null -ne $patterns -and $patterns -contains 'Value') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'Value' }
    if ($null -ne $v) { return $v }
    $vp = if ($null -ne $refRec) { Get-RefPattern $refRec 'Value' } else { GetPattern $el 'Value' }
    if ($null -ne $vp) { try { return [string]$vp.Current.Value } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'RangeValue') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'RangeValue' }
    if ($null -ne $v) { return $v }
    $rp = if ($null -ne $refRec) { Get-RefPattern $refRec 'RangeValue' } else { GetPattern $el 'RangeValue' }
    if ($null -ne $rp) { try { return [string]$rp.Current.Value } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'Toggle') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'Toggle' }
    if ($null -ne $v) { return $v }
    $tp = if ($null -ne $refRec) { Get-RefPattern $refRec 'Toggle' } else { GetPattern $el 'Toggle' }
    if ($null -ne $tp) { try { return [string]$tp.Current.ToggleState } catch { } }
  }
  if ($null -ne $patterns -and $patterns -contains 'ExpandCollapse') {
    $v = $null
    if ($useCached) { $v = Cached-ValueOf $el 'ExpandCollapse' }
    if ($null -ne $v) { return $v }
    $ep = if ($null -ne $refRec) { Get-RefPattern $refRec 'ExpandCollapse' } else { GetPattern $el 'ExpandCollapse' }
    if ($null -ne $ep) { try { return [string]$ep.Current.ExpandCollapseState } catch { } }
  }
  # No LegacyIAccessible branch here: the managed UIAutomationClient has no
  # System.Windows.Automation.LegacyIAccessiblePattern type, so GetPattern could never return one
  # and this read was unreachable (the pattern name only appears in PatternsOf's report of what the
  # PROVIDER exposes, never in what this client can obtain).
  if ($null -ne $patterns -and $patterns -contains 'Text') {
    $tx = GetPattern $el 'Text'
    if ($null -ne $tx) { try { return [string]$tx.DocumentRange.GetText(200) } catch { } }
  }
  return ''
}

function SupportedActionOf($patterns) {
  if ($null -eq $patterns) { return 'focus' }
  if ($patterns -contains 'Invoke') { return 'invoke' }
  if ($patterns -contains 'Toggle') { return 'toggle' }
  if ($patterns -contains 'SelectionItem') { return 'select' }
  if ($patterns -contains 'ExpandCollapse') { return 'expand' }
  if ($patterns -contains 'Value') { return 'set_value' }
  if ($patterns -contains 'Scroll') { return 'scroll_down' }
  # LegacyIAccessible is NOT actionable from the managed UIA client (there is no
  # System.Windows.Automation.LegacyIAccessiblePattern type in UIAutomationClient), so it is
  # reported but never advertised as an action.
  return 'focus'
}

function DescriptorOf($re, $live) {
  $cp = $null
  $patterns = $re.patterns
  $name = $re.name
  # The UNtruncated name, when the snapshot recorded one: a saved recipe needs it because a
  # 160-cut name with '~' can never satisfy a strict re-match (F: recipe save quality).
  $full = ''
  if ($re.ContainsKey('fullName')) { $full = [string]$re.fullName }
  $enabled = $re.enabled
  $off = $re.isOffscreen
  $rect = $re.rect
  if ($live) {
    try { $cp = $re.ae.Current } catch { $cp = $null }
    if ($null -ne $cp) {
      $name = [string]$cp.Name
      $full = $name
      $enabled = [bool]$cp.IsEnabled
      $off = [bool]$cp.IsOffscreen
      $rect = RectOf $cp
      $p2 = PatternsOf $re.ae
      if ($null -ne $p2 -and $p2.Count -gt 0) { $patterns = $p2 }
    }
  }
  $d = [ordered]@{
    ref               = $re.ref
    windowId          = $re.windowId
    revision          = $re.revision
    name              = (TruncStr ([string]$name) 160)
    controlType       = $re.controlType
    className         = $re.className
    automationId      = $re.automationId
    availablePatterns = @($patterns)
    supportedAction   = (SupportedActionOf $patterns)
    enabled           = $enabled
    isOffscreen       = $off
    rect              = $rect
    depth             = $re.depth
    runtimeId         = $re.runtimeId
  }
  # Attach only when truncation actually happened, so the common short-name descriptor keeps the
  # old wire shape and no caller can mistake fullName for an always-present field.
  if ($full -ne '' -and $full -ne [string]$d['name']) { $d['fullName'] = $full }
  if ($live -and $null -ne $cp) {
    $v = Read-Value $re.ae $patterns
    if ($v -ne '') {
      $d['value'] = (TruncStr $v 200)
      if ($v.Length -gt 200) { $d['valueTruncated'] = $true }
    }
  }
  # Attach the owning window so a saved recipe can rebind to it later. src/tools/defs/act.js reads
  # descriptors[0].ownerWindow to populate recipe.window; without it the recipe falls back to
  # the store's window list, which is empty for a batch taken before any computer_windows call,
  # and the recipe then replays with no windowId.
  $we = $script:W.windows.Item([string]$re.windowId)
  if ($null -ne $we) {
    $d['ownerWindow'] = [ordered]@{ windowId = $re.windowId; hwnd = $we.hwnd; pid = $we.pid; revision = $we.revision }
  }
  return $d
}


