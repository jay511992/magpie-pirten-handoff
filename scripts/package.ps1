$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$dist = Join-Path $root 'dist'
$null = New-Item -ItemType Directory -Path $dist -Force
Push-Location -LiteralPath $root
try {
    $result = & npm.cmd pack --offline --ignore-scripts --json --pack-destination $dist
    if ($LASTEXITCODE) { throw 'npm pack failed' }
    $pkg = ($result -join [Environment]::NewLine | ConvertFrom-Json)[0]
    $zipPath = Join-Path $dist "$($pkg.name)-$($pkg.version).zip"
    $file = [IO.File]::Create($zipPath)
    try {
        $zip = [IO.Compression.ZipArchive]::new($file, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($item in $pkg.files) {
                $source = Join-Path $root $item.path
                $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $source, "$($pkg.name)/$($item.path)")
            }
        } finally { $zip.Dispose() }
    } finally { $file.Dispose() }
    Write-Output (Join-Path $dist $pkg.filename)
    Write-Output $zipPath
    $redactDir = Join-Path $root 'compat/pirten-redact'
    $redact = Get-Content -LiteralPath (Join-Path $redactDir 'package.json') -Raw | ConvertFrom-Json
    $redactZip = Join-Path $dist "pirten-redact-$($redact.version).zip"
    Compress-Archive -LiteralPath $redactDir -DestinationPath $redactZip -Force
    Write-Output $redactZip
} finally { Pop-Location }
