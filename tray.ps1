Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $appDir

$icoPath = Join-Path $appDir "gateway.ico"
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) "Claude Local Gateway.lnk"

# Start node server.mjs hidden
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "node"
$psi.Arguments = "server.mjs"
$psi.WorkingDirectory = $appDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$serverProc = [System.Diagnostics.Process]::Start($psi)

$tray = New-Object System.Windows.Forms.NotifyIcon
if (Test-Path $icoPath) {
  $tray.Icon = New-Object System.Drawing.Icon($icoPath)
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
}
$tray.Text = "Claude Local Gateway (127.0.0.1:4000)"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miOpen = $menu.Items.Add("Abrir Painel (127.0.0.1:4000)")
$miOpen.Add_Click({ Start-Process "http://127.0.0.1:4000" })

$miUnload = $menu.Items.Add("Descarregar VRAM")
$miUnload.Add_Click({
  try { Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:4000/api/stop-llama" | Out-Null } catch {}
})

$miStartup = New-Object System.Windows.Forms.ToolStripMenuItem("Iniciar com o Windows")
$miStartup.Checked = Test-Path $startupLnk
$miStartup.Add_Click({
  if (Test-Path $startupLnk) {
    Remove-Item $startupLnk -Force -ErrorAction SilentlyContinue
    $miStartup.Checked = $false
  } else {
    $wsh = New-Object -ComObject WScript.Shell
    $lnk = $wsh.CreateShortcut($startupLnk)
    $lnk.TargetPath = Join-Path $appDir "start-gateway.bat"
    $lnk.WorkingDirectory = $appDir
    $lnk.IconLocation = "$icoPath,0"
    $lnk.Save()
    $miStartup.Checked = $true
  }
})
$menu.Items.Add($miStartup) | Out-Null
$menu.Items.Add("-") | Out-Null

$miExit = $menu.Items.Add("Sair")
$miExit.Add_Click({
  $tray.Visible = $false
  $tray.Dispose()
  try { Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:4000/api/stop-llama" | Out-Null } catch {}
  if ($serverProc -and -not $serverProc.HasExited) {
    try { $serverProc.Kill() } catch {}
  }
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process "http://127.0.0.1:4000" })

[System.Windows.Forms.Application]::Run()
