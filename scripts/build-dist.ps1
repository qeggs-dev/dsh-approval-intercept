# Build dist/: the plugin tgz plus the skill-bundle zip (SKILL.md + tgz).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json
$packed = $pkg.name -replace '^@', '' -replace '/', '-'
$tgz = "$packed-$($pkg.version).tgz"
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
# Keep npm's cache inside dist/: the user-level cache is outside the workspace
# sandbox, where npm fails with EPERM on its temp files.
$env:npm_config_cache = Join-Path $dist '.npm-cache'
Push-Location $root
try {
  npm pack --pack-destination $dist --silent | Out-Null
  if (-not (Test-Path (Join-Path $dist $tgz))) { throw "npm pack did not produce $tgz" }
  $zip = Join-Path $dist 'approval-intercept-skill.zip'
  Compress-Archive -LiteralPath (Join-Path $root 'SKILL.md'), (Join-Path $dist $tgz) -DestinationPath $zip -Force
  Write-Host "built $tgz"
  Write-Host "built $zip"
} finally {
  Pop-Location
}
