<#
HyllFlix release: builds the page and the signed installer, writes latest.json for the in-app updater, and (only with
-Publish) creates the GitHub release that every installed HyllFlix sees under Settings -> Updates.

    powershell -File dev\release.ps1 -Notes "What changed"            # build only: files in dist\v<version>\
    powershell -File dev\release.ps1 -Notes "What changed" -Publish   # build + GitHub release v<version>

Before a new release: raise "version" in hyllflix-rs\src-tauri\tauri.conf.json (installed copies only update to a
HIGHER version). Needs the signing key at %USERPROFILE%\.tauri\hyllflix-updater.key (keep a backup: without it no
installed HyllFlix can ever be updated again), Rust, the Tauri CLI (cargo install tauri-cli), cargo-audit (cargo install cargo-audit --locked) and, for -Publish, gh.
#>
param(
    [string]$Notes = "",
    [switch]$Publish,
    [string]$Repo = "LK-Kronic991/Hyllflix",
    [string]$Config = ""      # test builds only: a JSON file merged over tauri.conf.json
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$tauri = Join-Path $root "hyllflix-rs\src-tauri"
$conf = Get-Content (Join-Path $tauri "tauri.conf.json") -Raw | ConvertFrom-Json
$version = $conf.version
if ($Config) { $Config = (Resolve-Path $Config).Path; $o = Get-Content $Config -Raw | ConvertFrom-Json; if ($o.version) { $version = $o.version } }
$key = Join-Path $env:USERPROFILE ".tauri\hyllflix-updater.key"
if (-not (Test-Path $key)) { throw "Signing key not found: $key" }
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"

Write-Host "== HyllFlix ${version}: security check of the Rust libraries (cargo audit)"
if (-not (Get-Command cargo-audit -ErrorAction SilentlyContinue)) { throw "cargo-audit is missing: cargo install cargo-audit --locked" }
Push-Location (Join-Path $root "hyllflix-rs\src-tauri")
try { cargo audit; if ($LASTEXITCODE) { throw "cargo audit found a known security flaw in a library: update it (cargo update) before releasing" } } finally { Pop-Location }

Write-Host "== HyllFlix ${version}: page"
Push-Location $root
$py = Join-Path $env:LOCALAPPDATA "Python\bin\python.exe"     # the real Python, not the Microsoft Store stub
if (-not (Test-Path $py)) { $py = "python" }
try { & $py dev\build_single.py; if ($LASTEXITCODE) { throw "page build failed" } } finally { Pop-Location }

Write-Host "== installer (signed for the updater)"
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $key -Raw).Trim()
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
$env:HYLLFLIX_RELEASE_NOTES = $Notes                     # built in: the "What's new" card after updating
Push-Location $tauri
try {
    if ($Config) { cargo tauri build --config $Config } else { cargo tauri build }
    if ($LASTEXITCODE) { throw "cargo tauri build failed" }
} finally {
    Pop-Location
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD, Env:HYLLFLIX_RELEASE_NOTES -ErrorAction SilentlyContinue
}

$name = "HyllFlix_${version}_x64-setup.exe"
$built = Join-Path $tauri "target\release\bundle\nsis\$name"
if (-not (Test-Path "$built.sig")) { throw "No signature next to $built" }
$out = Join-Path $root "dist\v$version"
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item $built, "$built.sig" $out -Force

$latest = [ordered]@{
    version   = $version
    notes     = $Notes
    pub_date  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    platforms = [ordered]@{
        "windows-x86_64" = [ordered]@{
            signature = (Get-Content "$built.sig" -Raw).Trim()
            url       = "https://github.com/$Repo/releases/download/v$version/$name"
        }
    }
}
[IO.File]::WriteAllText((Join-Path $out "latest.json"), ($latest | ConvertTo-Json -Depth 5))
Write-Host "== ready in $out"
Get-ChildItem $out | Format-Table Name, Length -AutoSize

if ($Publish) {
    Write-Host "== GitHub release v$version on $Repo"
    $n = if ($Notes) { $Notes } else { "HyllFlix $version" }
    gh release create "v$version" (Join-Path $out $name) (Join-Path $out "latest.json") --repo $Repo --title "HyllFlix $version" --notes $n
    if ($LASTEXITCODE) { throw "gh release create failed" }
}
