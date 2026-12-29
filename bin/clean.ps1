# clean.ps1 - normalise a whisper .txt transcript and publish it.
# Invoked by dictate.cmd with the raw whisper output path as the argument.
param([Parameter(Mandatory=$true)][string]$In)

$t = Get-Content -Raw -LiteralPath $In

# Drop non-speech markers whisper emits on silence/music.
$t = $t -replace '\[(BLANK_AUDIO|SILENCE|MUSIC|NOISE|INAUDIBLE)\]', ' '
$t = $t -replace '\*[^*]{1,30}\*', ' '
$t = $t -replace '\((music|laughs|laughter|applause|silence|noise|inaudible|breathing)\)', ' '

# Collapse all whitespace (whisper wraps lines) into single spaces.
$t = ($t -replace '\s+', ' ').Trim()

# Mirror to last.txt: the voice extension reads this when stdout is lost under
# SSH/cmd.exe redirection. Same folder as pi's recorder, so either one's reader finds it.
$dir = Join-Path $env:TEMP 'pi-dictate'
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
[IO.File]::WriteAllText((Join-Path $dir 'last.txt'), $t, (New-Object Text.UTF8Encoding $false))

Write-Output $t
