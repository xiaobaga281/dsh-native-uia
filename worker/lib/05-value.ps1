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
  # System.Windows.Automation.LegacyIAccessiblePattern type, so GetPattern cannot return one (the
  # pattern name only appears in PatternsOf's report of what the PROVIDER exposes, never in what
  # this client can obtain).
  if ($null -ne $patterns -and $patterns -contains 'Text') {
    $tx = GetPattern $el 'Text'
    if ($null -ne $tx) { try { return [string]$tx.DocumentRange.GetText(200) } catch { } }
  }
  # Native COM UIA 3.0 LegacyIAccessible.CurrentValue fallback for live reads on legacy Win32/MSAA
  # controls where managed UIAutomationClient exposes no ValuePattern (password-guarded).
  if (-not $useCached -and $null -ne $refRec -and -not (Is-PasswordRef $refRec)) {
    $t = Uia3-TargetOf $refRec
    if ($null -ne $t) {
      $lv = [Uia3]::TryGetValue($t.winHwnd, $t.elHwnd, $t.cx, $t.cy, $t.name, $t.rid)
      if (-not [string]::IsNullOrEmpty($lv)) { return $lv }
    }
  }
  return ''
}

# ---------------------------------------------------------------- node state
# A single `value` string per node cannot describe a state-bearing control: an unchecked and a
# checked checkbox would both read "Toggle", a selected tab or an expanded tree node would read
# nothing, a slider at 40% would say 40 without its range, and a scrolled list would say nothing at
# all — the model can only guess. The structured `state` block below replaces that guesswork.
#
# $useCached reads the state out of the CacheRequest the snapshot already materialised (no
# cross-process round-trip). Some providers — Explorer's shell items, several MSAA-bridged apps —
# answer the pattern lookup and then hand back an EMPTY cached struct; for those the caller may
# retry this function with $useCached=$false ONCE per node, which is a real round-trip and is
# therefore budgeted by the snapshot (see Build-SnapshotNode), not spent freely.
# Did the cached read leave a state we KNOW is readable on the table? Called before spending the
# one budgeted live read per node. Scroll is deliberately absent: a list that cannot scroll reports
# NoScroll on both axes and legitimately produces no `scroll` key, so demanding one would burn the
# whole budget on unscrollable nodes.
function State-Missing($patterns, $st) {
  if ($null -eq $patterns -or $patterns.Count -eq 0) { return $false }
  $want = @(
    @{ pattern = 'Toggle'; key = 'toggle' },
    @{ pattern = 'SelectionItem'; key = 'selected' },
    @{ pattern = 'ExpandCollapse'; key = 'expanded' },
    @{ pattern = 'RangeValue'; key = 'range' }
  )
  foreach ($w in $want) {
    if ($patterns -contains $w.pattern) {
      if ($null -eq $st -or -not $st.Contains($w.key)) { return $true }
    }
  }
  return $false
}

function Get-StatePattern($el, $type, $useCached) {
  if ($null -eq $el) { return $null }
  try {
    if ($useCached) { return $el.GetCachedPattern($type) }
    return $el.GetCurrentPattern($type)
  } catch { return $null }
}

function State-Of($el, $patterns, $useCached) {
  if ($null -eq $el -or $null -eq $patterns -or $patterns.Count -eq 0) { return $null }
  $st = [ordered]@{}
  if ($patterns -contains 'Toggle') {
    $c = $null
    $p = Get-StatePattern $el ([System.Windows.Automation.TogglePattern]::Pattern) $useCached
    if ($null -ne $p) { try { $c = if ($useCached) { $p.Cached } else { $p.Current } } catch { $c = $null } }
    if ($null -ne $c) {
      # A provider can answer the lookup and still refuse the struct: the field then reads as '',
      # and publishing `"expanded": ""` is worse than publishing nothing — it looks like a state
      # called empty.
      $sv = ''
      try { $sv = [string]$c.ToggleState } catch { }
      if ($sv -ne '') { $st['toggle'] = $sv }
    }
  }
  if ($patterns -contains 'SelectionItem') {
    $c = $null
    $p = Get-StatePattern $el ([System.Windows.Automation.SelectionItemPattern]::Pattern) $useCached
    if ($null -ne $p) { try { $c = if ($useCached) { $p.Cached } else { $p.Current } } catch { $c = $null } }
    if ($null -ne $c) { try { $st['selected'] = [bool]$c.IsSelected } catch { } }
  }
  if ($patterns -contains 'ExpandCollapse') {
    $c = $null
    $p = Get-StatePattern $el ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) $useCached
    if ($null -ne $p) { try { $c = if ($useCached) { $p.Cached } else { $p.Current } } catch { $c = $null } }
    if ($null -ne $c) {
      $sv = ''
      try { $sv = [string]$c.ExpandCollapseState } catch { }
      if ($sv -ne '') { $st['expanded'] = $sv }
    }
  }
  if ($patterns -contains 'RangeValue') {
    $c = $null
    $p = Get-StatePattern $el ([System.Windows.Automation.RangeValuePattern]::Pattern) $useCached
    if ($null -ne $p) { try { $c = if ($useCached) { $p.Cached } else { $p.Current } } catch { $c = $null } }
    if ($null -ne $c) {
      # Minimum/Maximum are what turn "40" into "40 of 0..100" — without them the model cannot tell
      # a slider at 40% from one pinned at its floor.
      $rv = [double]$c.Value
      if (-not [double]::IsNaN($rv)) {
        $st['range'] = @{ value = $rv; min = [double]$c.Minimum; max = [double]$c.Maximum }
      }
    }
  }
  if ($patterns -contains 'Scroll') {
    $c = $null
    $p = Get-StatePattern $el ([System.Windows.Automation.ScrollPattern]::Pattern) $useCached
    if ($null -ne $p) { try { $c = if ($useCached) { $p.Cached } else { $p.Current } } catch { $c = $null } }
    if ($null -ne $c) {
      $h = [double]$c.HorizontalScrollPercent
      $v = [double]$c.VerticalScrollPercent
      # -1 is ScrollPattern.NoScroll: an axis that cannot move is a fact worth keeping only when the
      # other axis can.
      if ($h -ge 0 -or $v -ge 0) {
        $st['scroll'] = @{
          h = $(if ($h -ge 0) { [Math]::Round($h, 0) } else { -1 })
          v = $(if ($v -ge 0) { [Math]::Round($v, 0) } else { -1 })
        }
      }
    }
  }
  if ($st.Count -eq 0) { return $null }
  return $st
}

function SupportedActionOf($patterns) {
  if ($null -eq $patterns) { return 'focus' }
  if ($patterns -contains 'Invoke') { return 'invoke' }
  if ($patterns -contains 'Toggle') { return 'toggle' }
  if ($patterns -contains 'SelectionItem') { return 'select' }
  if ($patterns -contains 'ExpandCollapse') { return 'expand' }
  if ($patterns -contains 'Value') { return 'set_value' }
  # The verbs added with the provider-only action surface: a range control's primary action is
  # set_range, and a list item with ScrollItem can be brought into view directly.
  if ($patterns -contains 'RangeValue') { return 'set_range' }
  if ($patterns -contains 'ScrollItem') { return 'scroll_to' }
  if ($patterns -contains 'Scroll') { return 'scroll_down' }
  # LegacyIAccessible is NOT actionable from the managed UIA client (there is no
  # System.Windows.Automation.LegacyIAccessiblePattern type in UIAutomationClient), so it is
  # reported but never advertised as an action.
  return 'focus'
}

# A password field must never have its ValuePattern read into an observation, a before/after
# effect line or a verify result. The snapshot records the flag; find_text records it too, so the
# common path is a cached boolean. The live fallback is only for refs minted before this field
# existed (and is itself guarded).
function Is-PasswordRef($re) {
  if ($null -eq $re) { return $false }
  # Refs minted by this build always carry the key (true or false). Trust it and avoid an extra
  # cross-process Current read on every before/after probe; only legacy/hand-built refs fall back.
  try { if ($re.ContainsKey('password')) { return [bool]$re['password'] } } catch { }
  try { if ([bool]$re['password']) { return $true } } catch { }
  try {
    $cp = $re.ae.Current
    if ($null -ne $cp -and [bool]$cp.IsPassword) { return $true }
  } catch { }
  return $false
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
  $help = [string]$re['help']
  $accel = [string]$re['accel']
  $accessKey = [string]$re['accessKey']
  $itemStatus = [string]$re['itemStatus']
  $localizedType = [string]$re['localizedType']
  $focus = [bool]$re['focus']
  $password = [bool]$re['password']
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
      try { $help = [string]$cp.HelpText } catch { }
      try { $accel = [string]$cp.AcceleratorKey } catch { }
      try { $accessKey = [string]$cp.AccessKey } catch { }
      try { $itemStatus = [string]$cp.ItemStatus } catch { }
      try { $localizedType = [string]$cp.LocalizedControlType } catch { }
      try { $focus = [bool]$cp.HasKeyboardFocus } catch { }
      try { $password = [bool]$cp.IsPassword } catch { }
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
  # Attach only when truncation actually happened: the common short-name descriptor keeps its
  # plain shape, and no caller can mistake fullName for an always-present field.
  if ($full -ne '' -and $full -ne [string]$d['name']) { $d['fullName'] = $full }
  if ($help -ne '') { $d['help'] = (TruncStr $help 160) }
  if ($accel -ne '') { $d['accel'] = (TruncStr $accel 80) }
  if ($accessKey -ne '') { $d['accessKey'] = (TruncStr $accessKey 40) }
  if ($itemStatus -ne '') { $d['itemStatus'] = (TruncStr $itemStatus 120) }
  if ($localizedType -ne '') { $d['localizedType'] = (TruncStr $localizedType 40) }
  if ($focus) { $d['focus'] = $true }
  if ($password) { $d['password'] = $true }
  if ($live -and $null -ne $cp -and -not $password) {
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
    $owTitle = ''
    try { if ($null -ne ('Native' -as [type]) -and [int]$we.hwnd -ne 0) { $owTitle = TruncStr ([Native]::TitleOf([IntPtr]$we.hwnd)) 160 } } catch { }
    if ($owTitle -eq '' -and $we.ContainsKey('title')) { $owTitle = TruncStr ([string]$we.title) 160 }
    $owApp = ''
    try { if ([int]$we.pid -gt 0) { $owApp = ProcNameOf ([int]$we.pid) } } catch { }
    if ($owApp -eq '' -and $we.ContainsKey('appName')) { $owApp = [string]$we.appName }
    $d['ownerWindow'] = [ordered]@{
      windowId = $re.windowId
      hwnd     = $we.hwnd
      pid      = $we.pid
      appName  = $owApp
      class    = [string]$we.class
      title    = $owTitle
      revision = $we.revision
    }
  }
  return $d
}


