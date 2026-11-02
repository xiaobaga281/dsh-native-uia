# scripts/regression-worker.ps1 -- 元素定位阶梯（match ladder）回归测试
#
# 跑法:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\regression-worker.ps1
# 退出码:
#   0 = 全部通过, 1 = 有断言失败, 2 = 环境/源码问题（worker 解析失败、文件缺失）
#
# 为什么不能 dot-source 整个 worker:
#   uia-worker.ps1 末尾是 [Console]::In.ReadLine() 常驻循环, dot-source 会直接把测试挂死。
#   这里只用 Parser::ParseFile 做静态解析, 然后按函数名把「函数定义的源码文本」抽出来,
#   在当前作用域里 Invoke-Expression 重新定义。参数表、注释、闭包都原样保留
#   （注意: FunctionDefinitionAst.Body.GetScriptBlock() 会丢掉 param 块, 不能用）。
#   真正会碰桌面的那一层（窗口句柄 → AutomationElement）用同名 mock 顶替, 其余依赖函数
#   （Dict / ArgOf / Err / TruncStr / TickNow / Test-Deadline / RectOf / ControlTypeName）
#   按真实源码加载, 所以测的是 worker 里的真实现。
#
# 无副作用: 不 SendInput、不点桌面、不写注册表、不启动常驻 worker、不读任何凭据。
#
# 编码须知: 本文件含中文测试数据, 必须保存为 UTF-8 **带 BOM**。
#   Windows PowerShell 5.1 对无 BOM 的 .ps1 按 ANSI 代码页解析, 中文会变乱码且测试会静默错位。
#   下面的 Assert-SourceEncoding 会在启动时自检并明确报错。

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$script:pass = 0
$script:fail = 0
$script:failures = New-Object System.Collections.Generic.List[string]

function Write-Pass([string]$name) {
  $script:pass += 1
  Write-Host ('PASS  ' + $name)
}
function Write-Fail([string]$name, [string]$why) {
  $script:fail += 1
  $script:failures.Add($name + ' :: ' + $why) | Out-Null
  Write-Host ('FAIL  ' + $name + '  -- ' + $why)
}
function Assert-Equal([string]$name, $actual, $expected) {
  $a = [string]$actual
  $e = [string]$expected
  if ([string]::Equals($a, $e, [StringComparison]::Ordinal)) { Write-Pass $name }
  else { Write-Fail $name ('expected <' + $e + '> got <' + $a + '>') }
}
function Assert-Bool([string]$name, $actual, [bool]$expected) {
  if ([bool]$actual -eq $expected) { Write-Pass $name }
  else { Write-Fail $name ('expected ' + $expected + ' got ' + [string]([bool]$actual)) }
}
function Assert-Int([string]$name, $actual, [int]$expected) {
  if ([int]$actual -eq $expected) { Write-Pass $name }
  else { Write-Fail $name ('expected ' + $expected + ' got ' + [string]$actual) }
}
function Assert-Score([string]$name, $actual, [double]$expected) {
  $d = [Math]::Abs([double]$actual - $expected)
  if ($d -lt 0.0005) { Write-Pass $name }
  else { Write-Fail $name ('expected score ' + $expected + ' got ' + [string]$actual) }
}
function Assert-True([string]$name, [bool]$cond, [string]$detail) {
  if ($cond) { Write-Pass $name } else { Write-Fail $name $detail }
}
function Section([string]$title) {
  Write-Host ''
  Write-Host ('--- ' + $title + ' ---')
}

# ---------------------------------------------------------------- 源码自检
function Assert-SourceEncoding {
  # 本文件若被存成 UTF-8 无 BOM，PS 5.1 会按 ANSI 解码，'会话' 就不再等于 U+4F1A U+9BDD。
  $want = -join @([char]0x4F1A, [char]0x8BDD)
  if (-not [string]::Equals($want, '会话', [StringComparison]::Ordinal)) {
    Write-Host 'FAIL  0.0 测试文件编码错误: 必须保存为 UTF-8 且带 BOM'
    Write-Host ('      解析出的 "会话" = ' + ([int][char]'会') + ',' + ([int][char]'话') + ' 期望 ' + [int][char]0x4F1A + ',' + [int][char]0x9BDD)
    exit 2
  }
  Write-Pass '0.0 测试文件按 UTF-8 正确解码'
}

# ---------------------------------------------------------------- worker 加载
$script:workerPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\worker\uia-worker.ps1'))
$script:workerAst = $null
$script:fnAst = @{}

function Initialize-WorkerSource {
  if (-not (Test-Path -LiteralPath $script:workerPath)) { throw ('找不到 worker: ' + $script:workerPath) }
  $tokens = $null
  $errors = $null
  $script:workerAst = [System.Management.Automation.Language.Parser]::ParseFile($script:workerPath, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) {
    foreach ($e in $errors) { Write-Host ('PARSE  L' + $e.Extent.StartLineNumber + ': ' + $e.Message) }
    throw ('worker 解析失败, ' + $errors.Count + ' 个语法错误')
  }
  $all = $script:workerAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
  foreach ($f in $all) { if (-not $script:fnAst.ContainsKey($f.Name)) { $script:fnAst[$f.Name] = $f } }
}

function Get-WorkerFunctionSource([string[]]$names) {
  # 只取 FunctionDefinition 的完整源码文本（含 param 块），不执行 worker 本身。
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($n in $names) {
    if (-not $script:fnAst.ContainsKey($n)) { throw ('worker 里没有函数 ' + $n) }
    $parts.Add($script:fnAst[$n].Extent.Text) | Out-Null
  }
  return ($parts -join "`r`n")
}

function Get-WorkerAssignmentValue([string]$leftText) {
  $a = $script:workerAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq $leftText }, $true) | Select-Object -First 1
  if ($null -eq $a) { return $null }
  return (Invoke-Expression $a.Right.Extent.Text)
}

# ---------------------------------------------------------------- mock 环境
# 只顶替真正读桌面的 Window-Ae；元素/窗口对象按 UIA 客户端的可观察形状造。
$script:W = @{ dl = [Int64]::MaxValue; lastMatch = $null }
$script:ctCache = @{}
$script:mockAe = $null
function Window-Ae($entry) { return $script:mockAe }

function Test-MockCondition($cp, $cond) {
  # 忠实复现 UIA 条件语义，否则测的就不是阶梯而是 mock 自己的宽严。
  if ($null -eq $cond) { return $true }
  if ([object]::ReferenceEquals($cond, [System.Windows.Automation.Condition]::TrueCondition)) { return $true }
  $tn = $cond.GetType().Name
  if ($tn -eq 'AndCondition') {
    foreach ($c in $cond.GetConditions()) { if (-not (Test-MockCondition $cp $c)) { return $false } }
    return $true
  }
  if ($tn -eq 'PropertyCondition') {
    $p = $cond.Property
    $v = $cond.Value
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::NameProperty)) { return ([string]::Equals([string]$cp.Name, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::AutomationIdProperty)) { return ([string]::Equals([string]$cp.AutomationId, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::ClassNameProperty)) { return ([string]::Equals([string]$cp.ClassName, [string]$v, [StringComparison]::Ordinal)) }
    if ([object]::ReferenceEquals($p, [System.Windows.Automation.AutomationElement]::ControlTypeProperty)) {
      # PropertyCondition 会把 ControlType 归一化成它的 Id(int)，而不是保留 ControlType 对象。
      # 两种形状都要认，否则 mock 永远匹配不上 Button 条件（本轮就是这样翻车的）。
      $a = -1
      try { $a = [int]$cp.ControlType.Id } catch { $a = -1 }
      $b = -2
      if ($v -is [int]) { $b = [int]$v }
      else { try { $b = [int]$v.Id } catch { $b = -2 } }
      return ($a -eq $b)
    }
    throw ('mock 不认识该属性: ' + $p.ProgrammaticName)
  }
  throw ('mock 不认识该条件类型: ' + $tn)
}

function New-MockElement([string]$name, [string]$controlType, [string]$className, [string]$automationId, [double]$x, [double]$y, [double]$w, [double]$h) {
  $ct = $null
  if ($controlType -ne '') {
    $field = [System.Windows.Automation.ControlType].GetField($controlType)
    if ($null -ne $field) { $ct = $field.GetValue($null) }
  }
  # RectOf 只读 X/Y/Width/Height，用同形状的普通对象即可（不引入 WindowsBase 依赖）。
  $rect = [pscustomobject]@{ X = $x; Y = $y; Width = $w; Height = $h }
  $cp = [pscustomobject]@{
    Name              = $name
    ControlType       = $ct
    ClassName         = $className
    AutomationId      = $automationId
    IsEnabled         = $true
    IsOffscreen       = $false
    BoundingRectangle = $rect
    ProcessId         = 4242
  }
  $el = [pscustomobject]@{ Current = $cp }
  $el | Add-Member -MemberType ScriptMethod -Name GetRuntimeId -Value { return @(4242, 1) }
  return $el
}

function New-MockWindow($elements) {
  $ae = [pscustomobject]@{ Items = @($elements) }
  $ae | Add-Member -MemberType ScriptMethod -Name FindAll -Value {
    param($scope, $cond)
    $out = New-Object System.Collections.ArrayList
    foreach ($e in $this.Items) {
      if (Test-MockCondition $e.Current $cond) { [void]$out.Add($e) }
    }
    return $out.ToArray()
  }
  $ae | Add-Member -MemberType ScriptMethod -Name FindFirst -Value {
    param($scope, $cond)
    foreach ($e in $this.Items) {
      if (Test-MockCondition $e.Current $cond) { return $e }
    }
    return $null
  }
  return $ae
}

function Invoke-Match($elements, $by) {
  $script:mockAe = New-MockWindow $elements
  $entry = @{ id = 'w1'; hwnd = 4200; revision = 1 }
  return (Find-ByDescriptor $entry $by)
}
# prepare_batch / commit_batch 会碰到下面这几层；全部 mock 掉，动作一律不落到桌面。
# （它们不在 $workerDeps 里，所以不会被真实源码覆盖。）
function PatternsOf($el) { return @('Invoke') }
function GetPattern($el, $name) { return $null }
function Do-Action($re, $action, $value, $step) { return 'uia' }
function Cursor-Pos { return @{ x = 100; y = 100 } }
function Foreground-Hwnd { return [IntPtr]::Zero }
function Test-Escape { return $false }
function Get-MatchInfo { return $script:W.lastMatch }
function Get-CandidateReason($cand) {
  if ($null -eq $cand) { return '' }
  return [string]$cand['reason']
}
function Get-ItemCount($v) {
  # 不能用 @($v)：PS 5.1 对 New-Object 造出来的 List[object] 会抛 "Argument types do not match"。
  if ($null -eq $v) { return 0 }
  if ($v -is [string]) { return 1 }
  if ($v -is [System.Collections.ICollection]) { return [int]$v.Count }
  if ($v -is [System.Collections.IEnumerable]) {
    $n = 0
    foreach ($x in $v) { $n += 1 }
    return $n
  }
  return 1
}

# 真实 worker 函数（不含任何桌面调用）
Assert-SourceEncoding
try {
  Initialize-WorkerSource
} catch {
  Write-Host ('FAIL  0.1 ' + $_.Exception.Message)
  exit 2
}
Write-Pass ('0.1 worker 静态解析通过 (' + $script:fnAst.Count + ' 个函数)')

$workerDeps = @(
  'Normalize-NameText', 'Get-NameSimilarity', 'Test-ExplicitFalse', 'Join-UiaCondition', 'Get-MatchScore',
  'Get-LocatorFields', 'New-MatchCandidate', 'New-MatchCandidateList', 'Select-DescriptorHit', 'Find-ByDescriptor',
  'Dict', 'ArgOf', 'Err', 'TruncStr', 'TickNow', 'Test-Deadline', 'RectOf', 'ControlTypeName',
  'Cmd-DescriptorMatch', 'Window-Entry', 'StrArg', 'JsonOf', 'Esc', 'OneLine',
  'Cmd-PrepareBatch', 'Cmd-CommitBatch', 'ListOf', 'IntArg', 'BoolArg', 'Split-Err', 'MsFrom',
  'DescriptorOf', 'Read-Value', 'SupportedActionOf', 'Resolve-Ref', 'New-Ref', 'RuntimeIdKey', 'Apply-ModeArg'
)
try {
  Invoke-Expression (Get-WorkerFunctionSource $workerDeps)
} catch {
  Write-Host ('FAIL  0.2 抽取 worker 函数失败: ' + $_.Exception.Message)
  exit 2
}
Write-Pass ('0.2 从 AST 抽取并加载 ' + $workerDeps.Count + ' 个真实函数（未执行 worker）')

# ================================================================ 用例
Section '1. strict 精确匹配（向后兼容基线）'
$e1 = New-MockElement '会话 A 刚刚' 'Button' 'ChatRow' 'row-1' 10 10 200 24
$by1 = @{ name = '会话 A 刚刚'; controlType = 'Button'; automationId = 'row-1' }
$el = Invoke-Match @($e1) $by1
$lm = Get-MatchInfo
Assert-True '1.1 命中元素（返回元素对象，不是包装体）' ($null -ne $el) 'expected an AutomationElement'
$gotName = ''
if ($null -ne $el) { $gotName = [string]$el.Current.Name }
Assert-Equal '1.2 返回的就是该元素本身（.Current.Name 可读）' $gotName '会话 A 刚刚'
Assert-Equal '1.3 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Equal '1.4 ladder=strict' $lm.ladder 'strict'
Assert-Bool '1.5 degraded=false（未降级）' $lm.degraded $false
Assert-Score '1.6 score=1.0' $lm.score 1.0
Assert-Equal '1.7 scanned=first（strict 无消歧时走 FindFirst 快路径）' $lm.scanned 'first'
Assert-Int '1.8 candidateCount=1' $lm.candidateCount 1
Assert-Bool '1.9 nameExact 记录为 true' $lm.nameExact $true

Section '2. 动态时间戳：strict 失败 → normalizedName 命中并报告降级'
$e2 = New-MockElement '会话 A 3分钟' 'Button' 'ChatRow' '' 10 10 200 24
$by2 = @{ name = '会话 A 刚刚'; controlType = 'Button' }
$el = Invoke-Match @($e2) $by2
$lm = Get-MatchInfo
Assert-True '2.1 归一化后命中' ($null -ne $el) 'expected the row whose name churned'
Assert-Equal '2.2 matchedBy=normalizedName' $lm.matchedBy 'normalizedName'
Assert-Equal '2.3 ladder=normalizedName' $lm.ladder 'normalizedName'
Assert-Bool '2.4 degraded=true（必须报告降级）' $lm.degraded $true
Assert-Score '2.5 score=0.7' $lm.score 0.7
$tried = ($lm.tried -join ',')
Assert-Equal '2.6 先 strict 再 normalizedName' $tried 'strict,normalizedName'
Assert-Int '2.7 candidateCount=1' $lm.candidateCount 1

Section '3. id-anchored：automationId 在、名称已变，仍命中'
$e3 = New-MockElement '会话 B 5分钟' 'Button' 'ChatRow' 'row-42' 10 40 200 24
$by3 = @{ name = '会话 B 刚刚'; controlType = 'Button'; automationId = 'row-42' }
$el = Invoke-Match @($e3) $by3
$lm = Get-MatchInfo
Assert-True '3.1 命中' ($null -ne $el) 'expected the id-anchored row'
Assert-Equal '3.2 matchedBy=id（名称不参与）' $lm.matchedBy 'id'
Assert-Equal '3.3 ladder=id' $lm.ladder 'id'
Assert-Bool '3.4 degraded=true' $lm.degraded $true
Assert-Score '3.5 score=0.8' $lm.score 0.8
$tried = ($lm.tried -join ',')
Assert-Equal '3.6 tried=strict,id（在 id 级停下）' $tried 'strict,id'
Assert-Int '3.7 candidateCount=1' $lm.candidateCount 1

Section '4. nameExact:false → prefix 字面包含；* ? [ ] 不得当通配符'
$e4 = New-MockElement '导出 [CSV] 报告' 'Button' 'Toolbar' 'btn-export' 10 70 120 24
$by4 = @{ name = '[CSV]'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4) $by4
$lm = Get-MatchInfo
Assert-True '4.1 方括号名称按字面命中' ($null -ne $el) 'expected literal substring match'
Assert-Equal '4.2 matchedBy=prefix' $lm.matchedBy 'prefix'
Assert-Equal '4.3 ladder=prefix' $lm.ladder 'prefix'
Assert-Bool '4.4 degraded=true' $lm.degraded $true
Assert-Score '4.5 score=0.55' $lm.score 0.55
Assert-Bool '4.6 nameExact 记录为 false' $lm.nameExact $false
$e4b = New-MockElement 'axb' 'Button' 'Toolbar' '' 10 100 120 24
$by4b = @{ name = 'a*b'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4b) $by4b
$lm = Get-MatchInfo
Assert-True '4.7 * 不是通配符（a*b 不匹配 axb）' ($null -eq $el) 'matched something, substring must be literal'
Assert-Equal '4.8 未命中原因=no_match' $lm.reason 'no_match'
Assert-True '4.9 仍给出最接近的候选' ($lm.candidates.Count -ge 1) ('candidates=' + $lm.candidates.Count)
$cand0 = $lm.candidates[0]
$candReason = Get-CandidateReason $cand0
Assert-True '4.10 候选标注 name-differs' ($candReason.IndexOf('name-differs') -ge 0) ('reason=' + $candReason)
$e4c = New-MockElement 'C' 'Button' 'Toolbar' '' 10 120 40 24
$by4c = @{ name = '[CSV]'; nameExact = $false; controlType = 'Button' }
$el = Invoke-Match @($e4c) $by4c
Assert-True '4.11 方括号不是字符集（[CSV] 不匹配 C）' ($null -eq $el) 'brackets were treated as a character class'
$e4d = New-MockElement '导出 [CSV] 报告' 'Button' 'Toolbar' 'btn-export' 10 70 120 24
$by4d = @{ name = '[CSV]'; nameExact = 'false'; controlType = 'Button' }
$el = Invoke-Match @($e4d) $by4d
$lm = Get-MatchInfo
Assert-Equal '4.12 字符串 "false" 同样表示显式不精确' $lm.matchedBy 'prefix'

Section '5. 歧义：同 id 同类型、无 nth/nearPoint → 失败并带候选'
$e5a = New-MockElement '行 甲' 'Button' 'Row' 'row-x' 10 10 100 20
$e5b = New-MockElement '行 乙' 'Button' 'Row' 'row-x' 10 40 100 20
$by5 = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x' }
$el = Invoke-Match @($e5a, $e5b) $by5
$lm = Get-MatchInfo
Assert-True '5.1 未命中（不静默取第一个）' ($null -eq $el) 'ambiguous descriptor resolved to an element'
Assert-Equal '5.2 reason=ambiguous' $lm.reason 'ambiguous'
Assert-Equal '5.3 ambiguityAt=id' $lm.ambiguityAt 'id'
Assert-True '5.4 candidates >= 2' ($lm.candidates.Count -ge 2) ('candidates=' + $lm.candidates.Count)
$c0 = $lm.candidates[0]
$c1 = $lm.candidates[1]
Assert-Equal '5.5 候选1 name' ([string]($c0['name'])) '行 甲'
Assert-Equal '5.6 候选1 automationId' ([string]($c0['automationId'])) 'row-x'
Assert-Equal '5.7 候选1 controlType' ([string]($c0['controlType'])) 'Button'
Assert-Int '5.8 候选1 可用 nth=1 复现' ([int]($c0['nth'])) 1
Assert-Int '5.9 候选2 可用 nth=2 复现' ([int]($c1['nth'])) 2
$r0 = Get-CandidateReason $c0
Assert-True '5.10 候选标注 ambiguous' ($r0.IndexOf('ambiguous') -ge 0) ('reason=' + $r0)
Assert-Int '5.11 candidateCount=2' $lm.candidateCount 2

Section '6. nth / nearPoint 在 id 分支下仍然生效（防退化）'
$by6a = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x'; nth = 2 }
$el = Invoke-Match @($e5a, $e5b) $by6a
$lm = Get-MatchInfo
$n6 = ''
if ($null -ne $el) { $n6 = [string]$el.Current.Name }
Assert-Equal '6.1 nth=2 取到第二个' $n6 '行 乙'
Assert-Equal '6.2 matchedBy=nth' $lm.matchedBy 'nth'
Assert-Equal '6.3 ladder=id（仍由 id 级定集）' $lm.ladder 'id'
Assert-Score '6.4 score=0.75（0.8-0.05）' $lm.score 0.75
$by6b = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x'; nearPoint = @{ x = 60; y = 20 } }
$el = Invoke-Match @($e5a, $e5b) $by6b
$lm = Get-MatchInfo
$n6b = ''
if ($null -ne $el) { $n6b = [string]$el.Current.Name }
Assert-Equal '6.5 nearPoint 取到最近的' $n6b '行 甲'
Assert-Equal '6.6 matchedBy=nearPoint' $lm.matchedBy 'nearPoint'
Assert-Equal '6.7 ladder=id' $lm.ladder 'id'
Assert-Score '6.8 score=0.77（0.8-0.03）' $lm.score 0.77

Section '7. 归一化函数自身的边界（逐条规则）'
$just = -join @([char]0x521A, [char]0x521A)
$min2 = -join @([char]0x5206, [char]0x949F)
$hour = -join @([char]0x5C0F, [char]0x65F6)
$dayw = -join @([char]0x5929)
$lp = [char]0xFF08
$rp = [char]0xFF09
$itemw = -join @([char]0x9879)

$s = '  会话   A   ' + $just + '  '
Assert-Equal ('7.1 空白折叠+去首尾: ' + $s) (Normalize-NameText $s) '会话 A'
$s = '会话 A ' + $just
Assert-Equal '7.2 去尾随相对时间（刚刚）' (Normalize-NameText $s) '会话 A'
$s = '会话 A 3' + $min2
Assert-Equal '7.3 去尾随 N分钟' (Normalize-NameText $s) '会话 A'
$s = '会话 A 2' + $hour
Assert-Equal '7.4 去尾随 N小时' (Normalize-NameText $s) '会话 A'
$s = '会话 A 1' + $dayw
Assert-Equal '7.5 去尾随 N天' (Normalize-NameText $s) '会话 A'
$s = '会话 A 14:03'
Assert-Equal '7.6 去尾随时间戳 H:MM' (Normalize-NameText $s) '会话 A'
$s = '会话 A 14:03:59'
Assert-Equal '7.7 去尾随时间戳 H:MM:SS' (Normalize-NameText $s) '会话 A'
$s = '收件箱 (3)'
Assert-Equal '7.8 去尾随纯计数括号 (3)' (Normalize-NameText $s) '收件箱'
$s = '收件箱 ' + $lp + '12' + $rp
Assert-Equal '7.9 去尾随纯计数括号（全角）' (Normalize-NameText $s) '收件箱'
$s = '设置 (2 ' + $itemw + ')'
Assert-Equal '7.10 非纯计数括号不动：设置 (2 项)' (Normalize-NameText $s) $s
$s = '普通标题'
Assert-Equal '7.11 普通标题不动' (Normalize-NameText $s) $s
$s = '设置'
Assert-Equal '7.12 短标题不动' (Normalize-NameText $s) $s
$s = '倒计时3' + $min2
Assert-Equal '7.13 粘连的时间尾段不猜（无分隔符）' (Normalize-NameText $s) $s
$s = $just + ' 会话 A'
Assert-Equal '7.14 只处理尾段，头部不动' (Normalize-NameText $s) $s
$s = '会话 A ' + $just + ' (2)'
Assert-Equal '7.15 时间+计数组合一次归一' (Normalize-NameText $s) '会话 A'
$s = $null
Assert-Equal '7.16 null 归一为空串' (Normalize-NameText $s) ''
$s = ''
Assert-Equal '7.17 空串保持空串' (Normalize-NameText $s) ''

$idem = @(
  ('会话 A ' + $just), ('会话 A 3' + $min2), ('收件箱 (3)'), ('设置 (2 ' + $itemw + ')'),
  ('倒计时3' + $min2), ('普通标题'), ('  A   B  '), ('会话 A ' + $just + ' (2)')
)
$idemOk = $true
$idemBad = ''
foreach ($v in $idem) {
  $once = Normalize-NameText $v
  $twice = Normalize-NameText $once
  if (-not [string]::Equals($once, $twice, [StringComparison]::Ordinal)) { $idemOk = $false; $idemBad = $v }
}
Assert-True '7.18 幂等性：归一化两次等于一次' $idemOk ('not idempotent for: ' + $idemBad)

Section '8. id 级歧义被更精确的 normalizedName 级化解（并如实报告）'
$e8a = New-MockElement ('群聊 3' + $min2) 'Button' 'Row' 'row-z' 10 10 100 20
$e8b = New-MockElement ('私聊 5' + $min2) 'Button' 'Row' 'row-z' 10 40 100 20
$by8 = @{ name = ('群聊 ' + $just); controlType = 'Button'; automationId = 'row-z' }
$el = Invoke-Match @($e8a, $e8b) $by8
$lm = Get-MatchInfo
$n8 = ''
if ($null -ne $el) { $n8 = [string]$el.Current.Name }
Assert-Equal ('8.1 归一化名称唯一定位到 群聊 3' + $min2) $n8 ('群聊 3' + $min2)
Assert-Equal '8.2 matchedBy=normalizedName' $lm.matchedBy 'normalizedName'
Assert-Equal '8.3 ambiguityAt=id（id 级歧义被记录，未静默吞掉）' $lm.ambiguityAt 'id'
Assert-Bool '8.4 degraded=true' $lm.degraded $true

Section '9. 老配方基线：同名多命中、无消歧 → 仍取树序第一个'
$e9a = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy' 10 10 60 20
$e9b = New-MockElement '复制' 'Button' 'Menu' 'btn-copy2' 10 40 60 20
$by9 = @{ name = '复制'; controlType = 'Button' }
$el = Invoke-Match @($e9a, $e9b) $by9
$lm = Get-MatchInfo
$n9 = ''
$y9 = -1.0
if ($null -ne $el) { $n9 = [string]$el.Current.Name; $y9 = [double]$el.Current.BoundingRectangle.Y }
Assert-Equal '9.1 取到同名元素' $n9 '复制'
Assert-Score '9.2 首元素 Y=10（树序第一个）' $y9 10
Assert-Equal '9.3 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Score '9.4 score=1.0（历史配方仍是最强匹配）' $lm.score 1.0
Assert-Equal '9.5 scanned=first（未枚举，与旧 FindFirst 一致）' $lm.scanned 'first'

Section '10. nth 越界 = 终止失败，不静默降级到别的元素'
$e10 = New-MockElement ('上行 3' + $min2) 'Button' 'Row' 'row-x' 10 10 100 20
$by10 = @{ name = ('上行 ' + $just); controlType = 'Button'; automationId = 'row-x'; nth = 3 }
$el = Invoke-Match @($e10) $by10
$lm = Get-MatchInfo
Assert-True '10.1 未命中（不拿第一个顶替）' ($null -eq $el) 'nth out of range silently resolved'
Assert-Equal '10.2 reason=nth_out_of_range' $lm.reason 'nth_out_of_range'
Assert-True '10.3 仍给出候选' ($lm.candidates.Count -ge 1) ('candidates=' + $lm.candidates.Count)
$c10 = $lm.candidates[0]
Assert-Int '10.4 候选标出 nth=1' ([int]($c10['nth'])) 1
$r10 = Get-CandidateReason $c10
Assert-True '10.5 候选原因含 nth_out_of_range' ($r10.IndexOf('nth_out_of_range') -ge 0) ('reason=' + $r10)

Section '11. 命令注册与状态槽（静态契约，不执行 worker）'
$handlers = Get-WorkerAssignmentValue '$handlers'
$budgets = Get-WorkerAssignmentValue '$defaultBudget'
$wInit = Get-WorkerAssignmentValue '$script:W'
$hasHandler = ($null -ne $handlers -and $handlers.ContainsKey('descriptor_match'))
Assert-True '11.1 $handlers 注册了 descriptor_match' $hasHandler 'no descriptor_match handler'
$hval = ''
if ($hasHandler) { $hval = [string]$handlers['descriptor_match'] }
Assert-Equal '11.2 descriptor_match → Cmd-DescriptorMatch' $hval 'Cmd-DescriptorMatch'
Assert-True '11.3 Cmd-DescriptorMatch 函数存在' ($script:fnAst.ContainsKey('Cmd-DescriptorMatch')) 'function missing'
$hasBudget = ($null -ne $budgets -and $budgets.ContainsKey('descriptor_match'))
Assert-True '11.4 $defaultBudget 配了 descriptor_match' $hasBudget 'no budget'
$bval = -1
if ($hasBudget) { $bval = [int]$budgets['descriptor_match'] }
Assert-True '11.5 budget 在 (0,12000] 区间' ($bval -gt 0 -and $bval -le 12000) ('budget=' + $bval)
Assert-True '11.6 $script:W 有 lastMatch 槽' ($null -ne $wInit -and $wInit.ContainsKey('lastMatch')) 'lastMatch missing'
$missing = New-Object System.Collections.Generic.List[string]
foreach ($k in @($handlers.Keys)) {
  $fn = [string]$handlers[$k]
  if (-not $script:fnAst.ContainsKey($fn)) { $missing.Add($k + '->' + $fn) | Out-Null }
}
Assert-True '11.7 所有 handler 都指向真实存在的函数' ($missing.Count -eq 0) ('broken: ' + ($missing -join ', '))
$missingTier = New-Object System.Collections.Generic.List[string]
foreach ($f in $workerDeps) { if (-not $script:fnAst.ContainsKey($f)) { $missingTier.Add($f) | Out-Null } }
Assert-True '11.8 阶梯相关函数齐全' ($missingTier.Count -eq 0) ('missing: ' + ($missingTier -join ', '))

Section '12. 只给结构条件的描述符（无 name）保持旧行为'
$e12 = New-MockElement '会话 C 刚刚' 'Button' 'ChatRow' 'row-77' 10 10 200 24
$by12 = @{ controlType = 'Button'; automationId = 'row-77' }
$el = Invoke-Match @($e12) $by12
$lm = Get-MatchInfo
$n12 = ''
if ($null -ne $el) { $n12 = [string]$el.Current.Name }
Assert-Equal '12.1 结构条件命中' $n12 '会话 C 刚刚'
Assert-Equal '12.2 matchedBy=strict' $lm.matchedBy 'strict'
Assert-Bool '12.3 degraded=false' $lm.degraded $false
Assert-Score '12.4 score=1.0' $lm.score 1.0
$tried = ($lm.tried -join ',')
Assert-Equal '12.5 无 name 时不跑多余层级' $tried 'strict'

Section '13. descriptor_match：旁路信息透出 + JSON 契约 + 只读'
$script:escCache = @{}
$script:W.refs = @{}
$script:W.windows = @{}
$entry13 = @{ id = 'w1'; hwnd = 4200; revision = 1; class = 'ChatWnd'; pid = 4242; snapshots = @() }
$script:W.windows['w1'] = $entry13
$e13 = New-MockElement '会话 D 刚刚' 'Button' 'ChatRow' 'row-9' 10 10 200 24
$script:mockAe = New-MockWindow @($e13)
$args13 = @{ windowId = 'w1'; by = @{ name = '会话 D 刚刚'; controlType = 'Button' } }
$res13 = Cmd-DescriptorMatch $args13
Assert-Bool '13.1 found=true' $res13['found'] $true
Assert-Equal '13.2 matchedBy=strict' ([string]($res13['matchedBy'])) 'strict'
Assert-Score '13.3 score=1.0' ([double]($res13['score'])) 1.0
Assert-Bool '13.4 degraded=false' $res13['degraded'] $false
$elem13 = $res13['element']
Assert-Equal '13.5 element.name' ([string]($elem13['name'])) '会话 D 刚刚'
Assert-Equal '13.6 element.controlType' ([string]($elem13['controlType'])) 'Button'
Assert-Equal '13.7 element.automationId' ([string]($elem13['automationId'])) 'row-9'
Assert-True '13.8 成功时 candidates 为空' ((Get-ItemCount $res13['candidates']) -eq 0) 'candidates not empty'
$json13 = JsonOf $res13
Write-Host ('      JSON: ' + $json13)
$okJson13 = $true
$obj13 = $null
try { $obj13 = ConvertFrom-Json $json13 } catch { $okJson13 = $false }
Assert-True '13.9 JsonOf 产出可解析 JSON' $okJson13 $json13
if ($okJson13) {
  Assert-Bool '13.10 JSON found=true' $obj13.found $true
  Assert-Equal '13.11 JSON matchedBy' ([string]$obj13.matchedBy) 'strict'
  Assert-Equal '13.12 JSON element.name' ([string]$obj13.element.name) '会话 D 刚刚'
}
Assert-Int '13.13 只读：未铸造 ref' ($script:W.refs.Count) 0
Assert-Int '13.14 只读：未改窗口 revision' ([int]$entry13.revision) 1
$e13b = New-MockElement '行 甲' 'Button' 'Row' 'row-x' 10 10 100 20
$e13c = New-MockElement '行 乙' 'Button' 'Row' 'row-x' 10 40 100 20
$script:mockAe = New-MockWindow @($e13b, $e13c)
$args13b = @{ windowId = 'w1'; by = @{ name = '行 丙'; controlType = 'Button'; automationId = 'row-x' } }
$res13b = Cmd-DescriptorMatch $args13b
Assert-Bool '13.15 失败时 found=false' $res13b['found'] $false
Assert-Equal '13.16 失败原因=ambiguous' ([string]($res13b['reason'])) 'ambiguous'
Assert-True '13.17 失败仍带候选' ((Get-ItemCount $res13b['candidates']) -ge 2) ('candidates=' + (Get-ItemCount $res13b['candidates']))
$json13b = JsonOf $res13b
$obj13b = ConvertFrom-Json $json13b
Assert-True '13.18 失败 JSON 省略 matchedBy/ladder' ($null -eq $obj13b.matchedBy -and $null -eq $obj13b.ladder) $json13b

Section '14. strict 级的老消歧（nth/nearPoint）重构后仍按原语义工作'
$e14a = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy' 10 10 60 20
$e14b = New-MockElement '复制' 'Button' 'Toolbar' 'btn-copy2' 10 40 60 20
$by14a = @{ name = '复制'; controlType = 'Button'; nth = 2 }
$el = Invoke-Match @($e14a, $e14b) $by14a
$lm = Get-MatchInfo
$y14 = -1.0
if ($null -ne $el) { $y14 = [double]$el.Current.BoundingRectangle.Y }
Assert-Score '14.1 strict+nth=2 取第二个（Y=40）' $y14 40
Assert-Equal '14.2 matchedBy=nth' $lm.matchedBy 'nth'
Assert-Equal '14.3 ladder=strict（集合仍由精确条件定）' $lm.ladder 'strict'
Assert-Score '14.4 score=0.95（1.0-0.05）' $lm.score 0.95
Assert-Int '14.5 candidateCount=2' $lm.candidateCount 2
$by14b = @{ name = '复制'; controlType = 'Button'; nearPoint = @{ x = 40; y = 15 } }
$el = Invoke-Match @($e14a, $e14b) $by14b
$lm = Get-MatchInfo
$y14b = -1.0
if ($null -ne $el) { $y14b = [double]$el.Current.BoundingRectangle.Y }
Assert-Score '14.6 strict+nearPoint 取最近的（Y=10）' $y14b 10
Assert-Equal '14.7 matchedBy=nearPoint' $lm.matchedBy 'nearPoint'
Assert-Equal '14.8 ladder=strict' $lm.ladder 'strict'
Assert-Score '14.9 score=0.97（1.0-0.03）' $lm.score 0.97

Section '15. prepare/commit 逐步结果携带定位置信度（ref 分支不带）'
# 以 worker 真实的 $script:W 初始化做底（actionNames/stats/refs 形状都对），再补窗口与引用表。
$script:W = Get-WorkerAssignmentValue '$script:W'
$script:W.dl = [Int64]::MaxValue
$script:W.lastMatch = $null
$script:W.windows = @{}
$script:W.winByHwnd = @{}
$script:W.refs = @{}
$script:W.refOrder = New-Object System.Collections.Generic.List[string]
$script:W.refSeq = 0
$script:W.totalRefs = 0
$script:escCache = @{}
$entry15 = @{ id = 'w1'; hwnd = 4200; pid = 4242; class = 'ChatWnd'; revision = 3; snapshots = (New-Object System.Collections.Generic.List[object]) }
$script:W.windows['w1'] = $entry15
$e15ok = New-MockElement '确定' 'Button' 'Dialog' 'btn-ok' 10 10 60 20
$e15row = New-MockElement '会话 E 3分钟' 'Button' 'ChatRow' '' 10 40 200 24
$script:mockAe = New-MockWindow @($e15ok, $e15row)
$script:W.refs['e9'] = @{
  ref          = 'e9'
  windowId     = 'w1'
  revision     = 3
  ae           = $e15ok
  runtimeId    = '4242,1'
  controlType  = 'Button'
  name         = '确定'
  className    = 'Dialog'
  automationId = 'btn-ok'
  patterns     = @('Invoke')
  enabled      = $true
  isOffscreen  = $false
  rect         = @{ x = 10; y = 10; w = 60; h = 20 }
  depth        = 2
  rebound      = $false
}
$script:W.refOrder.Add('e9') | Out-Null
$step15a = @{ by = @{ name = '确定'; controlType = 'Button'; automationId = 'btn-ok' }; action = 'invoke' }
$step15b = @{ by = @{ name = '会话 E 刚刚'; controlType = 'Button' }; action = 'invoke' }
$step15c = @{ ref = 'e9'; action = 'invoke' }
$prep15 = Cmd-PrepareBatch @{ windowId = 'w1'; steps = @($step15a, $step15b, $step15c) }
Assert-Bool '15.1 prepare 全部解析成功' $prep15['allResolved'] $true
$d15 = $prep15['descriptors']
Assert-Int '15.2 prepare 返回 3 条描述符' (Get-ItemCount $d15) 3
$d0 = $d15[0]
$d1 = $d15[1]
$d2 = $d15[2]
Assert-Equal '15.3 strict 步 matchedBy=strict' ([string]($d0['matchedBy'])) 'strict'
Assert-Equal '15.4 strict 步 ladder=strict' ([string]($d0['ladder'])) 'strict'
Assert-Score '15.5 strict 步 score=1.0' ([double]($d0['score'])) 1.0
Assert-Bool '15.6 strict 步 degraded=false' $d0['degraded'] $false
Assert-Equal '15.7 归一化步 matchedBy=normalizedName' ([string]($d1['matchedBy'])) 'normalizedName'
Assert-Equal '15.8 归一化步 ladder=normalizedName' ([string]($d1['ladder'])) 'normalizedName'
Assert-Score '15.9 归一化步 score=0.7' ([double]($d1['score'])) 0.7
Assert-Bool '15.10 归一化步 degraded=true' $d1['degraded'] $true
Assert-True '15.11 ref 步没有 matchedBy 字段' (-not $d2.Contains('matchedBy')) 'ref step carries matchedBy'
Assert-True '15.12 ref 步没有 ladder/score/degraded 字段' (-not ($d2.Contains('ladder') -or $d2.Contains('score') -or $d2.Contains('degraded'))) 'ref step carries locator fields'
$o15 = ConvertFrom-Json (JsonOf $prep15)
$j0 = $o15.descriptors[0]
$j1 = $o15.descriptors[1]
$j2 = $o15.descriptors[2]
Assert-Bool '15.13 JSON strict 步 degraded=false' $j0.degraded $false
Assert-Equal '15.14 JSON 归一化步 matchedBy' ([string]$j1.matchedBy) 'normalizedName'
Assert-True '15.15 JSON ref 步无 matchedBy' ($null -eq $j2.matchedBy) 'ref step has matchedBy in JSON'
Write-Host ('      prepare[1] normalizedName: ' + (JsonOf $d1))
Write-Host ('      prepare[2] ref (无置信度): ' + (JsonOf $d2))
$comm15 = Cmd-CommitBatch @{ windowId = 'w1'; revision = 3; steps = @($step15a, $step15b, $step15c) }
$r15 = $comm15['results']
Assert-Int '15.16 commit 执行了 3 步' ([int]$comm15['performedCount']) 3
Assert-Bool '15.17 commit batchOk=true' $comm15['batchOk'] $true
$r0 = $r15[0]
$r1 = $r15[1]
$r2 = $r15[2]
Assert-Equal '15.18 commit strict 步 matchedBy=strict' ([string]($r0['matchedBy'])) 'strict'
Assert-Bool '15.19 commit strict 步 degraded=false' $r0['degraded'] $false
Assert-Equal '15.20 commit 归一化步 matchedBy=normalizedName' ([string]($r1['matchedBy'])) 'normalizedName'
Assert-Bool '15.21 commit 归一化步 degraded=true' $r1['degraded'] $true
Assert-Score '15.22 commit 归一化步 score=0.7' ([double]($r1['score'])) 0.7
Assert-True '15.23 commit ref 步没有 matchedBy 字段' (-not $r2.Contains('matchedBy')) 'ref step carries matchedBy'
$st15 = (@($r15 | ForEach-Object { [string]$_['status'] }) -join ',')
Assert-Equal '15.24 commit 三步都 passed' $st15 'passed,passed,passed'
$o15c = ConvertFrom-Json (JsonOf $comm15)
$jc2 = $o15c.results[2]
Assert-True '15.25 JSON commit ref 步无 matchedBy' ($null -eq $jc2.matchedBy) 'ref step has matchedBy in commit JSON'
Write-Host ('      commit[1] normalizedName : ' + (JsonOf $r1))
Write-Host ('      commit[2] ref (无置信度)  : ' + (JsonOf $r2))

# ================================================================ 汇总
$total = $script:pass + $script:fail
Write-Host ''
Write-Host ('==== ' + $script:pass + '/' + $total + ' passed, ' + $script:fail + ' failed ====')
if ($script:fail -gt 0) {
  Write-Host '失败明细:'
  foreach ($f in $script:failures) { Write-Host ('  - ' + $f) }
  exit 1
}
exit 0
