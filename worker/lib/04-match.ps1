# 04-match.ps1 -- descriptor matching (name ladders, scoring)
#
# Part of worker/uia-worker.ps1, dot-sourced by it in the order scripts/lib/sources.mjs declares.
# It lives in its own file only so a section can be read without scrolling the whole RPC server.
# Dot-sourcing shares the entry's script scope, so a helper here may use $script:W and may call
# any function from any other part: neighbour order is not a dependency.
# ---------------------------------------------------------------- descriptor matching
# Match ladder, strictly ordered and never silently fuzzy:
#   1. strict          the caller's AND of exact UIA conditions (unchanged legacy behaviour)
#   2. id              automationId (+controlType/className) only; the name is allowed to churn
#   3. normalizedName  the name's dynamic tail normalised away, then compared exactly
#   4. prefix          literal substring, ONLY for an explicit nameExact:false
# A level either resolves to exactly ONE element or records why it could not. Lower levels only
# run when every level above produced no decision, and none of them loosens a condition the caller
# did not loosen himself: nameExact:false is the only opt-in, and it selects the prefix level alone.
# The outcome of the last lookup is left in $script:W.lastMatch for the descriptor_match command.

# Normalisation rules. Deliberately narrow: only the TAIL is rewritten, and only shapes that are
# known to churn between two runs of the same recipe.
#   1. trim, then collapse every whitespace run to a single space (\s already covers U+3000 / NBSP)
#   2. drop a trailing relative-time token that is separated from the title by whitespace:
#      刚刚 刚才 今天 昨天 前天 / N秒[前] N分钟[前] N小时[前] N天[前] N周[前] N个月[前] / H:MM[:SS]
#   3. drop a trailing pure-count parenthetical: (3) （12）
#   steps 2-3 repeat at most 3 times so "会话 A 刚刚 (2)" needs one call
#   A tail glued to the title ("倒计时3分钟") is NOT touched: without a separator there is no way to
#   tell a churning suffix from part of the title, and this level must not guess.
#   Idempotent: Normalize(Normalize(x)) -eq Normalize(x).
#
# The tokens below are written as \uXXXX escapes ON PURPOSE. This file is UTF-8 without a BOM and
# Windows PowerShell 5.1 parses source as the ANSI code page (936 here), so a literal 刚刚 in a regex
# would arrive as mojibake and never match. \u521A etc. are interpreted by the regex engine, not by
# the parser, so they survive any code page.
function Normalize-NameText([string]$s) {
  if ($null -eq $s) { return '' }
  $t = [regex]::Replace($s, '\s+', ' ').Trim()
  for ($i = 0; $i -lt 3; $i++) {
    $before = $t
    $t = [regex]::Replace($t, '(?<=\s|^)\d{1,2}:\d{2}(:\d{2})?\s*$', '')
    $t = [regex]::Replace($t, '(?<=\s|^)(\u521A\u521A|\u521A\u624D|\u4ECA\u5929|\u6628\u5929|\u524D\u5929)\s*$', '')
    $t = [regex]::Replace($t, '(?<=\s|^)\d{1,3}\s*(\u79D2\u524D|\u79D2|\u5206\u949F\u524D|\u5206\u949F|\u5206\u524D|\u5206|\u5C0F\u65F6\u524D|\u5C0F\u65F6|\u65F6|\u5929\u524D|\u5929|\u5468\u524D|\u5468|\u4E2A\u6708\u524D|\u4E2A\u6708|\u6708)\s*$', '')
    $t = [regex]::Replace($t, '\s*[\(\uFF08]\s*\d{1,4}\s*[\)\uFF09]\s*$', '')
    $t = $t.Trim()
    if ($t -eq $before) { break }
  }
  return $t
}

# Deterministic 0..1 similarity, used ONLY to order the near-miss diagnostics of a failed lookup.
# It never decides whether something matches: that is always an exact (or explicitly substring)
# test. Length of the common prefix over the longer string, so it is cheap and stable.
function Get-NameSimilarity([string]$a, [string]$b) {
  $x = [string]$a
  $y = [string]$b
  $max = [Math]::Max($x.Length, $y.Length)
  if ($max -eq 0) { return 1.0 }
  $n = [Math]::Min($x.Length, $y.Length)
  $i = 0
  while ($i -lt $n -and $x[$i] -eq $y[$i]) { $i += 1 }
  return [Math]::Round(([double]$i / [double]$max), 3)
}

# A caller opts into substring matching with nameExact:false. JSON booleans arrive as [bool]; the
# string/number spellings are accepted too, because a hand-written recipe may quote the value and
# treating "false" as truthy would silently turn the prefix level into an exact one.
function Test-ExplicitFalse($dict, [string]$key) {
  if ($null -eq $dict) { return $false }
  if (-not $dict.Contains($key)) { return $false }
  $v = $dict.Item($key)
  if ($null -eq $v) { return $false }
  if ($v -is [bool]) { return (-not $v) }
  $s = ([string]$v).Trim().ToLowerInvariant()
  return ($s -eq 'false' -or $s -eq '0' -or $s -eq 'no')
}

function Join-UiaCondition($conds) {
  if ($null -eq $conds -or $conds.Count -eq 0) { return [System.Windows.Automation.Condition]::TrueCondition }
  if ($conds.Count -eq 1) { return $conds[0] }
  return New-Object System.Windows.Automation.AndCondition(($conds.ToArray()))
}

# Deterministic score for a successful resolution. The table is the whole rule:
#   strict 1.00 | id 0.80 | normalizedName 0.70 | prefix 0.55
#   chosen by nth -0.05 | chosen by nearPoint -0.03
# so a caller can tell "this is the element I described" from "this is a fallback that happened to
# be unique". Pinned by the regression script.
function Get-MatchScore([string]$ladder, [string]$selectedBy) {
  $base = 0.0
  switch ($ladder) {
    'strict' { $base = 1.00; break }
    'id' { $base = 0.80; break }
    'normalizedName' { $base = 0.70; break }
    'prefix' { $base = 0.55; break }
  }
  if ($selectedBy -eq 'nth') { $base = $base - 0.05 }
  elseif ($selectedBy -eq 'nearPoint') { $base = $base - 0.03 }
  if ($base -lt 0.0) { $base = 0.0 }
  if ($base -gt 1.0) { $base = 1.0 }
  return [Math]::Round($base, 3)
}

# Locator confidence as it goes onto a step descriptor (prepare_batch) and a step result
# (commit_batch). Returns $null when the record carries no decision — a ref step, or a lookup that
# never ran the ladder — so callers add the fields ONLY when they exist. An invented
# degraded=false / score=0 would be a claim about a lookup that never happened.
function Get-LocatorFields($lm) {
  if ($null -eq $lm) { return $null }
  if ([string]$lm.matchedBy -eq '') { return $null }
  return [ordered]@{
    matchedBy = [string]$lm.matchedBy
    ladder    = [string]$lm.ladder
    score     = [double]$lm.score
    degraded  = [bool]$lm.degraded
  }
}

# One "closest candidate" record for a failed lookup: what it is, and why it is not the answer.
function New-MatchCandidate($cp, $wantName, $wantNorm, $wantCt, $wantCn, $wantAi, $reason) {
  $candName = ''
  $candCt = ''
  $candCn = ''
  $candAi = ''
  try { $candName = [string]$cp.Name } catch { }
  try { $candCt = ControlTypeName $cp.ControlType } catch { }
  try { $candCn = [string]$cp.ClassName } catch { }
  try { $candAi = [string]$cp.AutomationId } catch { }
  $why = New-Object System.Collections.Generic.List[string]
  if ($reason -ne '') { $why.Add($reason) | Out-Null }
  if ($wantName -ne '' -and $candName -ne $wantName) {
    if ($wantNorm -ne '' -and (Normalize-NameText $candName) -eq $wantNorm) { $why.Add('name-normalized-only') | Out-Null }
    elseif ($candName.IndexOf($wantName, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $why.Add('name-contains-only') | Out-Null }
    else { $why.Add('name-differs') | Out-Null }
  }
  if ($wantCt -ne '' -and $candCt -ne $wantCt) { $why.Add('controlType-differs') | Out-Null }
  if ($wantCn -ne '' -and $candCn -ne $wantCn) { $why.Add('className-differs') | Out-Null }
  if ($wantAi -ne '' -and $candAi -ne $wantAi) { $why.Add('automationId-differs') | Out-Null }
  return [ordered]@{
    name         = (TruncStr $candName 120)
    automationId = $candAi
    controlType  = $candCt
    className    = (TruncStr $candCn 80)
    reason       = ([string]::Join(',', $why))
    score        = (Get-NameSimilarity $wantName $candName)
    rect         = (RectOf $cp)
  }
}

# At most three candidates, in tree order, each tagged with the nth it would take to reach it —
# so a failure tells the model exactly how to fix the descriptor on the next attempt.
function New-MatchCandidateList($hits, $wantName, $wantNorm, $wantCt, $wantCn, $wantAi, $reason) {
  $out = New-Object System.Collections.Generic.List[object]
  $i = 0
  foreach ($h in $hits) {
    if ($i -ge 3) { break }
    $i += 1
    $c = New-MatchCandidate $h.cp $wantName $wantNorm $wantCt $wantCn $wantAi $reason
    $c['nth'] = $i
    $out.Add($c) | Out-Null
  }
  return ,$out
}

# Enumerate the descendants that satisfy $cond, keep the ones $keep accepts, then pick exactly one.
# $keep is $null for a pure condition lookup. $fallbackFirst preserves the historical "first match
# wins" behaviour of the strict and prefix levels; the newer levels pass $false so that a multiple
# hit is reported as ambiguity instead of being resolved by enumeration order.
function Select-DescriptorHit($ae, $cond, $keep, $keepArg, $nth, $near, $fallbackFirst) {
  $hits = New-Object System.Collections.Generic.List[object]
  $all = @()
  try { $all = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) } catch { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'scan_failed' } }
  foreach ($c in $all) {
    if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { break }
    $cp = $null
    try { $cp = $c.Current } catch { continue }
    if ($null -eq $cp) { continue }
    if ($null -ne $keep) {
      $ok = $false
      try { $ok = [bool](& $keep $cp $keepArg) } catch { $ok = $false }
      if (-not $ok) { continue }
    }
    $hits.Add(@{ el = $c; cp = $cp }) | Out-Null
  }
  if ($hits.Count -eq 0) { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'no_match' } }
  # nearPoint wins over nth: a coordinate is the caller's strongest statement of intent.
  if ($null -ne $near) {
    $nx = 0.0; $ny = 0.0
    try { $nx = [double](ArgOf $near 'x'); $ny = [double](ArgOf $near 'y') } catch { }
    $best = $null; $bestD = [double]::MaxValue
    foreach ($h in $hits) {
      $r = RectOf $h.cp
      if ($r.w -le 0 -or $r.h -le 0) { continue }
      $cx = [double]$r.x + [double]$r.w / 2.0; $cy = [double]$r.y + [double]$r.h / 2.0
      $d = [Math]::Sqrt(($cx - $nx) * ($cx - $nx) + ($cy - $ny) * ($cy - $ny))
      if ($d -lt $bestD) { $bestD = $d; $best = $h }
    }
    if ($null -ne $best) { return @{ hits = $hits; chosen = $best.el; selectedBy = 'nearPoint'; error = '' } }
  }
  if ($nth -gt 0) {
    if ($nth -gt $hits.Count) { return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'nth_out_of_range' } }
    return @{ hits = $hits; chosen = $hits[$nth - 1].el; selectedBy = 'nth'; error = '' }
  }
  if ($hits.Count -eq 1) { return @{ hits = $hits; chosen = $hits[0].el; selectedBy = ''; error = '' } }
  if ($fallbackFirst) { return @{ hits = $hits; chosen = $hits[0].el; selectedBy = ''; error = '' } }
  return @{ hits = $hits; chosen = $null; selectedBy = ''; error = 'ambiguous' }
}

function Find-ByDescriptor($entry, $by) {
  # Returns the element (unchanged contract: Resolve-Ref / Wait-Condition / prepare+commit all rely
  # on getting the UIA element itself) or $null, and always leaves the explanation in lastMatch.
  $script:W.lastMatch = @{
    found = $false; matchedBy = ''; ladder = ''; score = 0.0; degraded = $false
    candidateCount = 0; scanned = 'all'; nameExact = $true; reason = ''
    tried = @(); candidates = @(); ambiguityAt = ''; diagnosticTruncated = $false
    # candidateCountKnown=false marks the one record that cannot know the real count (the strict
    # FindFirst fast path below); every other record is written from a full enumeration.
    candidateCountKnown = $true
    # The exact condition the fast path ran, kept so the read-only descriptor_match diagnostic can
    # re-enumerate it and recover the true same-name count. Reset on every lookup.
    fastCond = $null
  }
  $lm = $script:W.lastMatch
  $ae = Window-Ae $entry
  if ($null -eq $ae) { $lm.reason = 'window_gone'; return $null }
  $by = Dict $by
  if ($null -eq $by) { $lm.reason = 'empty_descriptor'; return $null }
  $wantName = [string]$by.Item('name')
  $wantCt = [string]$by.Item('controlType')
  $wantCn = [string]$by.Item('className')
  $wantAi = [string]$by.Item('automationId')
  $exact = -not (Test-ExplicitFalse $by 'nameExact')
  $lm.nameExact = $exact
  # Disambiguators for a descriptor that matches several elements. Without them the provider's
  # enumeration order decides, so a window with three "复制" buttons can only ever reach the first
  # one — the model asks for the third, gets the first, and reports "点不准" while every coordinate
  # was correct.
  #   nth       : 1-based index among the matches (in tree order)
  #   nearPoint : pick the match whose centre is closest to this {x,y}
  $nth = 0
  $near = $null
  try {
    $nthRaw = $by.Item('nth')
    if ($null -ne $nthRaw) { $nth = [int]$nthRaw }
    $near = $by.Item('nearPoint')
  } catch { }
  # The structural half of the descriptor. Every level starts from exactly this and may only ADD
  # constraints, never drop one that the caller supplied.
  $baseConds = New-Object System.Collections.Generic.List[object]
  if ($wantCt -ne '') {
    try {
      $field = [System.Windows.Automation.ControlType].GetField($wantCt)
      if ($null -ne $field) {
        $ctObj = $field.GetValue($null)
        $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ctObj))) | Out-Null
      }
    } catch { }
  }
  if ($wantCn -ne '') { $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $wantCn))) | Out-Null }
  if ($wantAi -ne '') { $baseConds.Add((New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $wantAi))) | Out-Null }
  if ($baseConds.Count -eq 0 -and $wantName -eq '') { $lm.reason = 'empty_descriptor'; return $null }

  $wantNorm = Normalize-NameText $wantName
  $tiers = New-Object System.Collections.Generic.List[string]
  if (-not $exact -and $wantName -ne '') {
    # nameExact:false is an explicit request for substring matching. It selects that level alone:
    # running the exact levels first could resolve a *different*, exactly-named element.
    $tiers.Add('prefix') | Out-Null
  } else {
    $tiers.Add('strict') | Out-Null
    # id: only worth trying when the strict level had a name to lose (a name-less strict lookup
    # already used every structural condition, so a second pass could not find anything new).
    if ($wantName -ne '' -and $wantAi -ne '') { $tiers.Add('id') | Out-Null }
    if ($wantName -ne '' -and $wantNorm -ne '') { $tiers.Add('normalizedName') | Out-Null }
  }
  $nameCond = $null
  if ($exact -and $wantName -ne '') {
    $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $wantName)
  }
  $tried = New-Object System.Collections.Generic.List[string]
  $blockers = New-Object System.Collections.Generic.List[object]
  foreach ($tier in $tiers) {
    $tried.Add($tier) | Out-Null
    $conds = New-Object System.Collections.Generic.List[object]
    foreach ($c in $baseConds) { $conds.Add($c) | Out-Null }
    $keep = $null
    $keepArg = $null
    $fallbackFirst = $true
    if ($tier -eq 'strict') {
      if ($null -ne $nameCond) { $conds.Add($nameCond) | Out-Null }
    } elseif ($tier -eq 'id') {
      $fallbackFirst = $false
    } elseif ($tier -eq 'normalizedName') {
      $fallbackFirst = $false
      $keep = { param($cp, $w) return ((Normalize-NameText ([string]$cp.Name)) -eq $w) }
      $keepArg = $wantNorm
    } elseif ($tier -eq 'prefix') {
      $keep = { param($cp, $w) return (([string]$cp.Name).IndexOf($w, [StringComparison]::OrdinalIgnoreCase) -ge 0) }
      $keepArg = $wantName
    }
    $cond = Join-UiaCondition $conds
    # Fast path: the legacy code used FindFirst whenever nothing had to be disambiguated and the
    # name stayed exact. Keeping that identical shape means a recipe that resolved before resolves
    # the same way, and the common case does not pay for a full descendant enumeration.
    if ($tier -eq 'strict' -and $null -eq $keep -and $nth -le 1 -and $null -eq $near) {
      $hit = $null
      try { $hit = $ae.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond) } catch { $hit = $null }
      if ($null -ne $hit) {
        $lm.found = $true
        $lm.ladder = 'strict'; $lm.matchedBy = 'strict'
        $lm.score = (Get-MatchScore 'strict' '')
        $lm.degraded = $false
        # FindFirst stops at the first hit, so the REAL number of same-named candidates is unknown
        # here. Writing 1 used to fake a uniqueness this scan never established (descriptor_match
        # read exactly that lie, and a same-name ambiguity was invisible in every report). Say what
        # is true instead: the count is unknown, and the condition is kept so the read-only
        # descriptor_match diagnostic can re-enumerate it and recover the real number.
        $lm.candidateCountKnown = $false
        $lm.fastCond = $cond
        $lm.scanned = 'first'
        $lm.tried = $tried
        return $hit
      }
      $blockers.Add(@{ ladder = 'strict'; reason = 'no_match'; count = 0; hits = @() }) | Out-Null
      continue
    }
    $r = Select-DescriptorHit $ae $cond $keep $keepArg $nth $near $fallbackFirst
    if ($null -ne $r.chosen) {
      $lm.found = $true
      $lm.ladder = $tier
      $lm.matchedBy = $tier
      if ($r.selectedBy -ne '') { $lm.matchedBy = $r.selectedBy }
      $lm.score = (Get-MatchScore $tier $r.selectedBy)
      $lm.degraded = ($tier -ne 'strict')
      $lm.candidateCount = $r.hits.Count
      $lm.scanned = 'all'
      $lm.tried = $tried
      return $r.chosen
    }
    if ($r.error -eq 'nth_out_of_range' -or $r.error -eq 'scan_failed') {
      # The descriptor DID match elements; the caller's own disambiguator is what failed. Falling
      # through to a looser level here would silently pick a different element than the recipe
      # asked for, so this is terminal.
      $lm.reason = $r.error
      $lm.candidateCount = $r.hits.Count
      $lm.tried = $tried
      $lm.candidates = (New-MatchCandidateList $r.hits $wantName $wantNorm $wantCt $wantCn $wantAi $r.error)
      return $null
    }
    if ($r.error -eq 'ambiguous' -and $lm.ambiguityAt -eq '') { $lm.ambiguityAt = $tier }
    $blockers.Add(@{ ladder = $tier; reason = $r.error; count = $r.hits.Count; hits = $r.hits }) | Out-Null
  }

  $lm.tried = $tried
  $best = $null
  foreach ($b in $blockers) { if ($b.count -ge 1) { $best = $b; break } }
  if ($null -ne $best) {
    $lm.reason = $best.reason
    if ($lm.reason -eq '') { $lm.reason = 'ambiguous' }
    $lm.candidateCount = $best.count
    $lm.candidates = (New-MatchCandidateList $best.hits $wantName $wantNorm $wantCt $wantCn $wantAi $best.reason)
    return $null
  }
  $lm.reason = 'no_match'
  if ($wantName -eq '') { return $null }
  # Not even one level matched structurally: report the closest NAMES instead of only $null. Bounded
  # so a pathological tree cannot turn a miss into a long scan, and only within the request budget.
  if ($script:W.dl -ne [Int64]::MaxValue -and (TickNow) -gt $script:W.dl) { return $null }
  $scan = @()
  try { $scan = @($ae.FindAll([System.Windows.Automation.TreeScope]::Descendants, (Join-UiaCondition $baseConds))) } catch { $scan = @() }
  $ranked = New-Object System.Collections.Generic.List[object]
  $i = 0
  foreach ($c in $scan) {
    $i += 1
    if ($i -gt 400) { $lm.diagnosticTruncated = $true; break }
    $cp = $null
    try { $cp = $c.Current } catch { continue }
    if ($null -eq $cp) { continue }
    $cn = ''
    try { $cn = [string]$cp.Name } catch { $cn = '' }
    if ($cn -eq '') { continue }
    $sim = Get-NameSimilarity $wantName $cn
    if ($sim -le 0) { continue }
    $ranked.Add(@{ cp = $cp; name = $cn; sim = $sim }) | Out-Null
  }
  $sorted = @($ranked | Sort-Object -Property @{ Expression = { $_.sim }; Descending = $true }, @{ Expression = { $_.name }; Descending = $false })
  $cands = New-Object System.Collections.Generic.List[object]
  $k = 0
  foreach ($s in $sorted) {
    if ($k -ge 3) { break }
    $k += 1
    $cands.Add((New-MatchCandidate $s.cp $wantName $wantNorm $wantCt $wantCn $wantAi '')) | Out-Null
  }
  $lm.candidates = $cands
  return $null
}

function Resolve-Ref($ref, $opts) {
  if ($null -eq $ref -or [string]$ref -eq '') { Err 'missing_ref' 'a ref is required' }
  $re = $script:W.refs.Item([string]$ref)
  if ($null -eq $re) { Err 'unknown_ref' ("ref " + $ref + " is not in the ref table (evicted, never issued, or its window was closed)") }
  $entry = $script:W.windows.Item($re.windowId)
  if ($null -eq $entry) { Err 'unknown_window' ("window " + $re.windowId + " is gone") }
  if ($re.revision -ne $entry.revision) {
    $script:W.stats.refused += 1
    Err 'stale_revision' ("ref " + $ref + " belongs to revision " + $re.revision + " of " + $re.windowId + " but the current revision is " + $entry.revision + '; take a fresh snapshot')
  }
  if ($null -ne $opts) {
    $o = Dict $opts
    if ($null -ne $o) {
      $want = $o.Item('revision')
      if ($null -ne $want -and [int]$want -ne $entry.revision) {
        $script:W.stats.refused += 1
        Err 'revision_mismatch' ("caller supplied revision " + $want + " but " + $re.windowId + ' is at ' + $entry.revision)
      }
    }
  }
  $live = $null
  try { $null = $re.ae.Current.Name; $live = $re.ae } catch { $live = $null }
  if ($null -eq $live) {
    $reb = Find-ByDescriptor $entry @{ automationId = $re.automationId; className = $re.className; name = $re.name; controlType = $re.controlType }
    if ($null -eq $reb) { Err 'element_gone' ("ref " + $ref + ' no longer resolves in the tree of ' + $entry.id) }
    $cpb = $null
    try { $cpb = $reb.Current } catch { Err 'element_gone' ("ref " + $ref + ' cannot be read anymore') }
    $ridNew = RuntimeIdKey $reb
    if ($re.runtimeId -ne '' -and $ridNew -ne '' -and $ridNew -ne $re.runtimeId) {
      Err 'element_gone' ("ref " + $ref + " would resolve to a different element (runtimeId " + $re.runtimeId + ' -> ' + $ridNew + ')')
    }
    $re.ae = $reb
    $re.rebound = $true
    # Cached pattern objects belong to the OLD element; after a rebind they would read the dead
    # element (or nothing) forever. Drop them so the next read re-fetches on the new element.
    $re.patCache = @{}
  }
  return $re
}


