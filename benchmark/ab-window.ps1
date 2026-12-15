Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$trigger = Join-Path $env:TEMP 'yp-ab-trigger.flag'
$form = New-Object System.Windows.Forms.Form
$form.Text = 'YuPing A/B Window'
$form.Width = 560; $form.Height = 300
$form.StartPosition = 'Manual'; $form.Left = 160; $form.Top = 140
$label = New-Object System.Windows.Forms.Label
$label.Text = 'Loading...'
$label.Font = New-Object System.Drawing.Font('Segoe UI', 22)
$label.AutoSize = $true; $label.Left = 40; $label.Top = 70
$form.Controls.Add($label)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 40
$timer.Add_Tick({
  $exists = Test-Path -LiteralPath $trigger
  if ($exists -and $label.Text -ne 'SpeedReady') { $label.Text = 'SpeedReady' }
  elseif (-not $exists -and $label.Text -ne 'Loading...') { $label.Text = 'Loading...' }
})
$timer.Start()
$form.Add_Shown({ [Console]::Out.WriteLine('HWND=' + $form.Handle); [Console]::Out.Flush() })
$kill = New-Object System.Windows.Forms.Timer
$kill.Interval = 1200000
$kill.Add_Tick({ $kill.Stop(); $form.Close() })
$kill.Start()
[void]$form.ShowDialog()
