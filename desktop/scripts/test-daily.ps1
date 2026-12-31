# Test the actual media routing logic against fake sessions without touching playback.
$ErrorActionPreference='Stop'
$path=Join-Path $PSScriptRoot '../src/main/helpers/win-helper.ps1'
$tokens=$null
$errors=$null
$tree=[Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path).Path,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$fn=$tree.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-DailyMedia'},$true)
. ([scriptblock]::Create($fn.Extent.Text))
function Get-DailyPlayback { return $player.PlaybackStatus }
function Wait-DailyOperation($op,$type) { return $op }
function Assert-Equal($actual,$expected) { if($actual -ne $expected){throw "Expected $expected, got $actual"} }
$player=[pscustomobject]@{
    SourceAppUserModelId='ting_en.exe'
    PlaybackStatus='Playing'
    Controls=@{IsPauseEnabled=$true;IsPlayEnabled=$true;IsPlaybackPositionEnabled=$false}
    Calls=0
    Stale=$false
}
$player | Add-Member ScriptMethod GetPlaybackInfo { return $this }
$player | Add-Member ScriptMethod TryPauseAsync { $this.Calls++; if(!$this.Stale){$this.PlaybackStatus='Paused'}; return $true }
$player | Add-Member ScriptMethod TryPlayAsync { $this.Calls++; $this.PlaybackStatus='Playing'; return $true }
$other=[pscustomobject]@{SourceAppUserModelId='browser.exe'}
Assert-Equal (Invoke-DailyMedia play @($other)) noSession
Assert-Equal (Invoke-DailyMedia play @($player,$player)) ambiguous
foreach($action in 'next','previous','reveal','translation','forward','back','faster','slower','invalid'){
    Assert-Equal (Invoke-DailyMedia $action @($player)) unsupported
}
Assert-Equal $player.Calls 0
Assert-Equal (Invoke-DailyMedia play @($other,$player)) sent
Assert-Equal $player.PlaybackStatus Paused
Assert-Equal (Invoke-DailyMedia play @($player,$other)) sent
Assert-Equal $player.PlaybackStatus Playing
$player.PlaybackStatus='Unknown'
Assert-Equal (Invoke-DailyMedia play @($player)) busy
$player.PlaybackStatus='Playing'
$player.Stale=$true
Assert-Equal (Invoke-DailyMedia play @($player)) unconfirmed
Assert-Equal $player.Calls 3
'PASS targeted media playback, ambiguity, unsupported controls and stale status'